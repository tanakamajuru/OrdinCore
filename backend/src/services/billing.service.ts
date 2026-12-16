import { query } from '../config/database';
import { getStripe, isStripeConfigured, appBaseUrl } from '../config/stripe';
import { billingEntitlementService } from './billingEntitlement.service';
import { billingPricingService } from './billingPricing.service';
import logger from '../utils/logger';

// Annual prepayment (Proposed Revision §"Terms for both services"): 12 months upfront costs the
// price of 10. Turns a monthly total into the once-a-year charge, reading the month count from
// the active pricing config rather than hard-coding "10".
async function annualChargeFor(monthlyTotal: number): Promise<number> {
  const { config } = await billingPricingService.getActiveConfig();
  const months = config.terms?.annualPrepaymentMonths ?? 12;
  return Math.round(monthlyTotal * months * 100) / 100;
}

export type CareModel = 'RESIDENTIAL' | 'DOMICILIARY';

export class BillingNotConfiguredError extends Error {
  constructor() { super('Billing is not configured yet.'); this.name = 'BillingNotConfiguredError'; }
}

// Statuses that mean the paid period has genuinely ended and access should be withdrawn.
const LAPSED = new Set(['canceled', 'unpaid', 'incomplete_expired']);

export const billingService = {
  /** The billable unit count for a company: active houses (residential) or active clients (domiciliary). */
  async billableUnits(companyId: string, careModel: CareModel): Promise<number> {
    if (careModel === 'DOMICILIARY') {
      const r = await query(
        `SELECT COUNT(DISTINCT su.id)::int AS n
           FROM service_users su
           JOIN houses h ON h.id = su.house_id
          WHERE h.company_id = $1 AND COALESCE(su.status,'active') <> 'archived'`, [companyId]);
      return r.rows[0]?.n || 0;
    }
    const r = await query(
      `SELECT COUNT(*)::int AS n FROM houses WHERE company_id = $1 AND status <> 'closed'`, [companyId]);
    return r.rows[0]?.n || 0;
  },

  /** Choose the tier whose [min,max] range contains the unit count for this care model. */
  async selectTier(careModel: CareModel, units: number, pilot: boolean) {
    const r = await query(
      `SELECT * FROM billing_tiers
        WHERE care_model = $1 AND is_pilot = $2 AND active
          AND min_units <= $3 AND (max_units IS NULL OR max_units >= $3)
        ORDER BY min_units DESC LIMIT 1`, [careModel, pilot, Math.max(units, 1)]);
    return r.rows[0] || null;
  },

  async getCompany(companyId: string) {
    const r = await query(
      `SELECT id, name, email, care_model, is_pilot, stripe_customer_id, stripe_subscription_id,
              subscription_status, subscription_tier_key, subscription_current_period_end,
              subscription_cancel_at_period_end, billing_interval, founding_rate_expires_at
         FROM companies WHERE id = $1`, [companyId]);
    return r.rows[0] || null;
  },

  /** Switch between monthly billing and the annual-prepayment rate (price of 10 months for 12).
   *  Takes effect on the next Checkout/refresh, same as any other quote change. */
  async setBillingInterval(companyId: string, interval: 'month' | 'year') {
    await query(`UPDATE companies SET billing_interval = $1, updated_at = NOW() WHERE id = $2`, [interval, companyId]);
    return { billing_interval: interval };
  },

  /** Public status for the Company Admin billing panel (safe to call even when Stripe is unconfigured).
   *  Pricing correction, 23 Oct 2026: reports the server-calculated quote under the approved
   *  per-site/marginal pricing schedule (billingEntitlementService) instead of the old flat
   *  billing_tiers lookup, which cannot represent per-site discounts or homecare's marginal rate.
   *  `care_model`/`is_pilot`/`billable_units` are kept in the response for any caller still reading
   *  them, but no longer drive the price shown or the Checkout line items below. */
  async status(companyId: string) {
    const c = await this.getCompany(companyId);
    if (!c) throw new Error('Company not found');
    const quote = await billingEntitlementService.getOrganisationQuote(companyId);
    return {
      configured: isStripeConfigured(),
      care_model: (c.care_model as CareModel) || null,
      is_pilot: !!c.is_pilot,
      quote,
      billing_interval: c.billing_interval || 'month',
      founding_rate_expires_at: c.founding_rate_expires_at || null,
      subscription_status: c.subscription_status || null,
      current_period_end: c.subscription_current_period_end,
      cancel_at_period_end: !!c.subscription_cancel_at_period_end,
      active: billingService.isAccessActive(c),
    };
  },

  /** Whether a company's billing entitles its staff to access. NULL/pilot/active => yes. */
  isAccessActive(company: any): boolean {
    const s = company.subscription_status as string | null;
    if (!s) return true;                       // never subscribed (pilot / pre-billing) — not gated
    if (!LAPSED.has(s)) return true;           // trialing/active/past_due/pilot still have access
    // Lapsed: allow until the paid period actually ends.
    const end = company.subscription_current_period_end ? new Date(company.subscription_current_period_end).getTime() : 0;
    return end > Date.now();
  },

  async ensureCustomer(companyId: string): Promise<string> {
    const stripe = getStripe();
    if (!stripe) throw new BillingNotConfiguredError();
    const c = await this.getCompany(companyId);
    if (!c) throw new Error('Company not found');
    if (c.stripe_customer_id) return c.stripe_customer_id;
    const customer = await stripe.customers.create({
      name: c.name, email: c.email || undefined, metadata: { company_id: companyId },
    });
    await query('UPDATE companies SET stripe_customer_id = $1, updated_at = NOW() WHERE id = $2', [customer.id, companyId]);
    return customer.id;
  },

  /** Create a Checkout session priced from the server-calculated quote (approved pricing schedule,
   *  22 Oct 2026). Pricing correction, 23 Oct 2026: per-site discounts and homecare's marginal rate
   *  don't map onto a single pre-created Stripe Price the way a flat billing_tiers band did, so each
   *  chargeable line (supported living / homecare) is an inline `price_data` item built from the
   *  live quote total -- the server still owns the price (report doctrine: "never accept a
   *  browser-supplied price"), Stripe just hosts the computed amount as this month's Price object.
   *  A quantity/site change later requires `refreshSubscriptionPricing` (below), never a silent
   *  Stripe-side change. */
  async createCheckoutSession(companyId: string) {
    const stripe = getStripe();
    if (!stripe) throw new BillingNotConfiguredError();
    const c = await this.getCompany(companyId);
    if (!c) throw new Error('Company not found');
    const quote = await billingEntitlementService.getOrganisationQuote(companyId);
    if (quote.hasQuote) throw new Error('One or more services need an individual quotation (16+ client capacity, or 11+ supported-living sites). Contact Ordin Core before subscribing.');
    if (quote.total <= 0) throw new Error('No chargeable supported-living sites or homecare clients are configured yet.');

    const annual = c.billing_interval === 'year';
    const amountFor = async (monthly: number) => Math.round((annual ? await annualChargeFor(monthly) : monthly) * 100);
    const lineItems: any[] = [];
    if (quote.supportedLiving.total > 0) {
      lineItems.push({
        price_data: {
          currency: 'gbp',
          product_data: { name: `Supported living — ${quote.supportedLiving.lines.length} site${quote.supportedLiving.lines.length === 1 ? '' : 's'}${annual ? ' (annual prepayment)' : ''}` },
          unit_amount: await amountFor(quote.supportedLiving.total),
          recurring: { interval: annual ? 'year' : 'month' },
        },
        quantity: 1,
      });
    }
    if (quote.homecare && !quote.homecare.quote && quote.homecare.total) {
      lineItems.push({
        price_data: {
          currency: 'gbp',
          product_data: { name: `Homecare — ${quote.homecare.clientCount} clients, ${quote.homecare.branchCount} branch${quote.homecare.branchCount === 1 ? '' : 'es'}${annual ? ' (annual prepayment)' : ''}` },
          unit_amount: await amountFor(quote.homecare.total),
          recurring: { interval: annual ? 'year' : 'month' },
        },
        quantity: 1,
      });
    }

    // TEMPORARY, 9 Nov 2026: stub the charge down to a nominal amount while live mode is being
    // verified end-to-end, so the real card flow can be exercised without billing the real quote.
    // Gated on an env var so turning it off needs no code change/redeploy -- just unset
    // BILLING_STUB_PRICE_PENCE on the server. The real quote total is preserved in metadata so
    // nothing about the subscription's true pricing is lost once this is removed.
    const stubPence = Number(process.env.BILLING_STUB_PRICE_PENCE || 0);
    let effectiveLineItems = lineItems;
    if (stubPence > 0 && lineItems.length > 0) {
      effectiveLineItems = [{
        price_data: {
          currency: 'gbp',
          product_data: { name: `OrdinCore subscription (TEST PRICING — real quote £${quote.total.toFixed(2)}/mo)` },
          unit_amount: stubPence,
          recurring: { interval: 'month' },
        },
        quantity: 1,
      }];
    }

    const customerId = await this.ensureCustomer(companyId);
    const base = appBaseUrl();
    const sessionParams: any = {
      mode: 'subscription',
      customer: customerId,
      line_items: effectiveLineItems,
      // "/company-admin" is not a real route (it falls through to the catch-all redirect, which
      // drops the query string) -- the actual Organisation Admin workspace is mounted at "/admin"
      // (user-reported, 9 Nov 2026: landed on Overview with no success confirmation).
      success_url: `${base}/admin?billing=success`,
      cancel_url: `${base}/admin?billing=cancelled`,
      subscription_data: { metadata: { company_id: companyId, price_version: String(quote.priceVersion), ...(stubPence > 0 ? { stub_pricing: 'true', real_quote_total: String(quote.total) } : {}) } },
      metadata: { company_id: companyId, price_version: String(quote.priceVersion), ...(stubPence > 0 ? { stub_pricing: 'true', real_quote_total: String(quote.total) } : {}) },
      allow_promotion_codes: true,
      // Managed Payments is on by default for new Stripe accounts and makes Stripe merchant of
      // record (it then requires a tax code on every line item). OrdinCore remains the seller and
      // handles its own UK VAT, so Managed Payments is switched off for this Checkout Session
      // rather than tagging every inline price_data item with a tax code (business decision,
      // confirmed 9 Nov 2026). Untyped in this pinned stripe SDK version — passed via an `any`
      // params object rather than widening the whole call.
      managed_payments: { enabled: false },
    };
    const session = await stripe.checkout.sessions.create(sessionParams);
    return { url: session.url };
  },

  /** Plan/quantity change (billing rules doc section 9/11): recalculates the quote and, once an
   *  authorised admin confirms, replaces the live subscription's line items with the new amounts
   *  effective from the next billing period -- never silently. Returns the would-be quote without
   *  `confirm`; only applies it to Stripe when `confirm` is true. */
  async refreshSubscriptionPricing(companyId: string, confirm: boolean, userId?: string) {
    const c = await this.getCompany(companyId);
    if (!c?.stripe_subscription_id) throw new Error('No active subscription to update — subscribe first.');
    const quote = await billingEntitlementService.getOrganisationQuote(companyId);
    if (!confirm) return { quote, applied: false };

    const stripe = getStripe();
    if (!stripe) throw new BillingNotConfiguredError();
    const annual = c.billing_interval === 'year';
    const amountFor = async (monthly: number) => Math.round((annual ? await annualChargeFor(monthly) : monthly) * 100);
    const existing = await stripe.subscriptions.retrieve(c.stripe_subscription_id);
    const newItems: any[] = existing.items.data.map((it: any) => ({ id: it.id, deleted: true }));
    // Bug fix (16 Dec 2026, user-reported: "Confirm new price" failed on live with "Received
    // unknown parameter: items[1][price_data][product_data]. Did you mean product?"). The
    // Checkout Session API (line_items above, in createCheckoutSession) accepts an inline
    // price_data.product_data object, but the Subscription Items API used here (subscriptions
    // .update) does not -- it requires price_data.product to be an EXISTING Product id. Each
    // refresh describes a new, specific line (site/client counts baked into the name), so a
    // fresh Product is created per refresh rather than trying to find-or-create a reusable one.
    if (quote.supportedLiving.total > 0) {
      const product = await stripe.products.create({ name: `Supported living — ${quote.supportedLiving.lines.length} site${quote.supportedLiving.lines.length === 1 ? '' : 's'}${annual ? ' (annual prepayment)' : ''}` });
      newItems.push({ price_data: { currency: 'gbp', product: product.id, unit_amount: await amountFor(quote.supportedLiving.total), recurring: { interval: annual ? 'year' : 'month' } }, quantity: 1 });
    }
    if (quote.homecare && !quote.homecare.quote && quote.homecare.total) {
      const product = await stripe.products.create({ name: `Homecare — ${quote.homecare.clientCount} clients, ${quote.homecare.branchCount} branch${quote.homecare.branchCount === 1 ? '' : 'es'}${annual ? ' (annual prepayment)' : ''}` });
      newItems.push({ price_data: { currency: 'gbp', product: product.id, unit_amount: await amountFor(quote.homecare.total), recurring: { interval: annual ? 'year' : 'month' } }, quantity: 1 });
    }
    const updated = await stripe.subscriptions.update(c.stripe_subscription_id, {
      items: newItems,
      proration_behavior: 'none', // effective date is the next billing period, not retroactive
      metadata: { ...(existing.metadata || {}), company_id: companyId, price_version: String(quote.priceVersion) },
    });
    await this.syncSubscription(updated);
    await query(
      `INSERT INTO audit_logs (id, company_id, user_id, action, resource, resource_id, new_values)
       VALUES (gen_random_uuid(), $1, $2, 'BILLING_PRICING_REFRESHED', 'billing_subscriptions', $3, $4)`,
      [companyId, userId || null, c.id, JSON.stringify({ total: quote.total, priceVersion: quote.priceVersion })]
    );
    return { quote, applied: true };
  },

  /** Self-serve Billing Portal (update card, view invoices, cancel — cancel_at_period_end). */
  async createPortalSession(companyId: string) {
    const stripe = getStripe();
    if (!stripe) throw new BillingNotConfiguredError();
    const c = await this.getCompany(companyId);
    if (!c?.stripe_customer_id) throw new Error('No billing account exists yet — subscribe first.');
    const session = await stripe.billingPortal.sessions.create({
      customer: c.stripe_customer_id,
      return_url: `${appBaseUrl()}/admin?billing=portal`,
    });
    return { url: session.url };
  },

  /** Apply a Stripe subscription object to our companies row (single place that mirrors state). */
  async syncSubscription(sub: any) {
    const companyId = sub?.metadata?.company_id;
    if (!companyId) { logger.warn(`Billing: subscription ${sub?.id} has no company_id metadata`); return; }
    const periodEnd = sub.current_period_end ? new Date(sub.current_period_end * 1000) : null;
    await query(
      `UPDATE companies
          SET stripe_subscription_id = $1,
              subscription_status = $2,
              subscription_tier_key = COALESCE($3, subscription_tier_key),
              subscription_current_period_end = $4,
              subscription_cancel_at_period_end = $5,
              updated_at = NOW()
        WHERE id = $6`,
      [sub.id, sub.status, sub.metadata?.tier_key || null, periodEnd, !!sub.cancel_at_period_end, companyId]);
    logger.info(`Billing: company ${companyId} subscription ${sub.id} -> ${sub.status}`);
  },
};

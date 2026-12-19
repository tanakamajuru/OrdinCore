import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import { requireTenant } from '../middleware/tenant.middleware';
import { requireRole } from '../middleware/role.middleware';
import { billingService, BillingNotConfiguredError } from '../services/billing.service';
import { billingEntitlementService } from '../services/billingEntitlement.service';
import { getStripe, getWebhookSecret } from '../config/stripe';
import { query } from '../config/database';
import logger from '../utils/logger';

const router = Router();
const admin = [requireAuth, requireTenant, requireRole('ADMIN', 'SUPER_ADMIN')];

const fail = (res: Response, e: any) => {
  const code = e instanceof BillingNotConfiguredError ? 503 : 400;
  return res.status(code).json({ success: false, message: e?.message || 'Billing request failed' });
};

// Billing correction, 23 Oct 2026: server-calculated quote under the approved Ordin Core
// pricing schedule (supported-living capacity bands + multi-site discount, homecare marginal
// rate + branch fee) -- replaces the earlier illustrative/fixed-band figures. Also what
// `/status` and Checkout below now price from.
router.get('/quote', ...admin, async (req: Request, res: Response) => {
  try { return res.json({ success: true, data: await billingEntitlementService.getOrganisationQuote(req.user!.company_id!) }); }
  catch (e: any) { return res.status(400).json({ success: false, message: e?.message || 'Failed to calculate quote' }); }
});

// Billing developer handoff v1, 16 Dec 2026, §5: full breakdown (bands, discounts, VAT, next
// invoice date) for the Plan and billing screen -- same calculation as /quote, richer shape.
router.get('/estimate', ...admin, async (req: Request, res: Response) => {
  try { return res.json({ success: true, data: await billingEntitlementService.getOrganisationQuote(req.user!.company_id!) }); }
  catch (e: any) { return res.status(400).json({ success: false, message: e?.message || 'Failed to calculate estimate' }); }
});

// Price notice for the add/edit-address form -- saves nothing, just the monthly difference the
// proposed capacity would make (§5).
router.post('/preview-change', ...admin, async (req: Request, res: Response) => {
  try {
    const capacity = Number(req.body?.capacity);
    if (!Number.isFinite(capacity) || capacity < 1) return res.status(400).json({ success: false, message: 'capacity must be a whole number of 1 or more' });
    const excludeHouseId = req.body?.house_id ? String(req.body.house_id) : undefined;
    return res.json({ success: true, data: await billingEntitlementService.previewSupportedLivingChange(req.user!.company_id!, Math.floor(capacity), excludeHouseId) });
  } catch (e: any) { return res.status(400).json({ success: false, message: e?.message || 'Failed to preview change' }); }
});

// "Changes that affected your price" table (§5/§6) -- newest first.
router.get('/changes', ...admin, async (req: Request, res: Response) => {
  try {
    const rows = (await query(
      `SELECT id, entity_type, field, old_value, new_value, old_band, new_band,
              monthly_effect_pence, status, requested_at, effective_from
         FROM billing_change_log WHERE company_id = $1 ORDER BY requested_at DESC LIMIT 50`,
      [req.user!.company_id!]
    )).rows;
    return res.json({ success: true, data: rows });
  } catch (e: any) { return res.status(400).json({ success: false, message: e?.message || 'Failed to load changes' }); }
});

// Current billing status for the Company Admin panel (safe when Stripe is unconfigured).
router.get('/status', ...admin, async (req: Request, res: Response) => {
  try { return res.json({ success: true, data: await billingService.status(req.user!.company_id!) }); }
  catch (e) { return fail(res, e); }
});

// Start a subscription Checkout priced from the live quote (approved schedule).
router.post('/checkout', ...admin, async (req: Request, res: Response) => {
  try { return res.json({ success: true, data: await billingService.createCheckoutSession(req.user!.company_id!) }); }
  catch (e) { return fail(res, e); }
});

// Plan/quantity change (billing rules doc section 9/11): preview the revised quote without
// `confirm`, apply it to the live Stripe subscription only when `confirm: true` is sent --
// never a silent change when sites/clients move.
router.post('/refresh-pricing', ...admin, async (req: Request, res: Response) => {
  try { return res.json({ success: true, data: await billingService.refreshSubscriptionPricing(req.user!.company_id!, !!req.body?.confirm, req.user!.user_id) }); }
  catch (e) { return fail(res, e); }
});

// Switch between monthly billing and the annual-prepayment rate (price of 10 months for 12).
// Takes effect next time Checkout runs or pricing is refreshed/confirmed -- never silently.
router.post('/interval', ...admin, async (req: Request, res: Response) => {
  try {
    const interval = req.body?.interval === 'year' ? 'year' : 'month';
    return res.json({ success: true, data: await billingService.setBillingInterval(req.user!.company_id!, interval) });
  } catch (e) { return fail(res, e); }
});

// Self-serve Billing Portal (update card, invoices, cancel at period end).
router.post('/portal', ...admin, async (req: Request, res: Response) => {
  try { return res.json({ success: true, data: await billingService.createPortalSession(req.user!.company_id!) }); }
  catch (e) { return fail(res, e); }
});

export default router;

// -----------------------------------------------------------------------------------------------
// Stripe webhook. Mounted separately in app.ts with express.raw BEFORE express.json so the raw body
// is available for signature verification. Idempotent via billing_events.stripe_event_id.
// -----------------------------------------------------------------------------------------------
export async function stripeWebhookHandler(req: Request, res: Response) {
  const stripe = getStripe();
  const secret = getWebhookSecret();
  if (!stripe || !secret) return res.status(503).json({ received: false, message: 'Billing not configured' });

  let event: any;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'] as string, secret);
  } catch (e: any) {
    logger.warn(`Billing webhook signature check failed: ${e?.message}`);
    return res.status(400).send(`Webhook Error: ${e?.message}`);
  }

  // Idempotency: record the event id first; a duplicate delivery is ignored.
  try {
    const ins = await query(
      `INSERT INTO billing_events (stripe_event_id, type, payload) VALUES ($1,$2,$3)
       ON CONFLICT (stripe_event_id) DO NOTHING RETURNING id`,
      [event.id, event.type, event.data?.object ? JSON.stringify(event.data.object) : null]);
    if (ins.rows.length === 0) return res.json({ received: true, duplicate: true });
  } catch (e: any) {
    logger.error(`Billing webhook ledger write failed: ${e?.message}`);
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const s = event.data.object;
        if (s.subscription && s.metadata?.company_id) {
          const sub = await stripe.subscriptions.retrieve(s.subscription as string);
          (sub as any).metadata = { ...(sub as any).metadata, ...s.metadata };
          await billingService.syncSubscription(sub);
        }
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        // The webhook endpoint is pinned to the Stripe account's own default API version
        // (set when the endpoint was created in the Dashboard), which can differ from the
        // version our own client is pinned to in config/stripe.ts -- Stripe has restructured
        // subscription fields (e.g. current_period_end) across versions. Re-fetching through
        // our own pinned client, as the other two cases already do, guarantees syncSubscription
        // always sees the field shape it was written against, regardless of webhook-endpoint
        // version drift. (A deleted subscription is still retrievable, with status=canceled.)
        const raw = event.data.object as any;
        const sub = await stripe.subscriptions.retrieve(raw.id);
        (sub as any).metadata = { ...(sub as any).metadata, ...raw.metadata };
        await billingService.syncSubscription(sub);
        break;
      }
      case 'invoice.paid':
      case 'invoice.payment_failed': {
        const inv = event.data.object;
        if (inv.subscription) {
          const sub = await stripe.subscriptions.retrieve(inv.subscription as string);
          await billingService.syncSubscription(sub);
        }
        break;
      }
      default:
        break;
    }
  } catch (e: any) {
    logger.error(`Billing webhook handling error (${event.type}): ${e?.message}`);
    // Return 200 so Stripe does not retry a handler bug indefinitely; the event is in the ledger.
  }
  return res.json({ received: true });
}

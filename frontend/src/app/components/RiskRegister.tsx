import { useState, useEffect, useRef } from "react";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { useNavigate, useSearchParams } from "react-router";
import { AlertTriangle, TrendingUp, TrendingDown, Minus, ArrowUpRight, ShieldAlert, Layers } from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { useAuth } from "@/hooks/useAuth";
import { useGovernanceRefresh } from "@/hooks/useGovernanceRefresh";
import { useCanonicalEvidenceSummary } from "@/hooks/useCanonicalEvidenceSummary";
import { CanonicalEvidenceStrip } from "./canonical/CanonicalEvidenceStrip";

// Governance Oversight Register (doctrine): shows what leadership is actively
// overseeing — emerging concerns, active oversight, strategic oversight, closed —
// not likelihood/impact risk scoring.
type Tab = "active" | "strategic" | "emerging" | "closed";

const POSITION_TONE: Record<string, string> = {
  Improving: "bg-success-soft text-success-ink",
  Stable: "bg-info-soft text-info",
  "Emerging Concern": "bg-warning-soft text-warning-ink",
  Escalating: "bg-warning-soft text-warning-ink",
  Critical: "bg-danger-soft text-danger",
};

function TrajIcon({ t }: { t: string }) {
  const v = (t || "").toLowerCase();
  if (v.includes("improv")) return <TrendingDown className="w-4 h-4 text-success-ink" />;
  if (v.includes("deteriorat") || v.includes("escalat") || v.includes("critical") || v.includes("worsen")) return <TrendingUp className="w-4 h-4 text-danger" />;
  return <Minus className="w-4 h-4 text-muted-foreground" />;
}

export function RiskRegister() {
  const navigate = useNavigate();
  const {data:evidenceSummary}=useCanonicalEvidenceSummary();
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const initialTab = (["active", "strategic", "emerging", "closed"].includes(searchParams.get("tab") || "") ? searchParams.get("tab") : "active") as Tab;
  const [tab, setTab] = useState<Tab>(initialTab);
  const [data, setData] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(true);

  // Patterns is the single canonical cluster/promotion surface. RM & DIR both have a
  // Patterns nav entry, so their "Emerging Concerns" tab redirects there — one home for
  // the promotion meter, no divergence. The RI has no Patterns nav route, so redirecting
  // them would strand them on a screen with no way back; they keep the inline list.
  const userRole = ((user?.role || localStorage.getItem("userRole") || "").toUpperCase().replace(/-/g, "_"));
  const emergingRedirectsToPatterns = userRole === "REGISTERED_MANAGER" || userRole === "DIRECTOR";

  // The full oversight register is a leadership surface. A Team Leader only ever sees the single
  // risk that relates to one of their actions (via RiskDetail) — never the whole list; send them
  // back to their actions if they land here.
  useEffect(() => {
    if (userRole === "TEAM_LEADER") navigate("/my-actions", { replace: true });
  }, [userRole, navigate]);

  useEffect(() => { load(); }, []);

  // Keep the active tab in sync with the URL. Strategic Oversight and Risk Register share
  // the /risk-register path (only ?tab differs), so navigating between them from the navbar
  // changes the query string without remounting — without this, clicking Strategic Oversight
  // while already on the Risk Register would not switch tabs.
  useEffect(() => {
    const t = searchParams.get("tab");
    if (t && ["active", "strategic", "emerging", "closed"].includes(t)) setTab(t as Tab);
  }, [searchParams]);

  // If a redirecting role lands on the Emerging tab via a ?tab=emerging link, send them
  // straight to the canonical surface instead of rendering the (now-removed) inline list.
  useEffect(() => {
    if (emergingRedirectsToPatterns && tab === "emerging") navigate("/rm5", { replace: true });
  }, [emergingRedirectsToPatterns, tab, navigate]);

  // Spinner only on first load; background refreshes (poll/focus/socket) update silently.
  const didInitialLoadRef = useRef(false);
  const load = async () => {
    const first = !didInitialLoadRef.current;
    try {
      if (first) setIsLoading(true);
      const res = await apiClient.get("/risks/oversight-summary");
      setData((res as any).data || null);
    } catch {
      if (first) toast.error("Failed to load oversight register");
    } finally {
      if (first) setIsLoading(false);
      didInitialLoadRef.current = true;
    }
  };
  useGovernanceRefresh(load);

  const banner = data?.banner || { activeOversight: 0, escalating: 0, stable: 0, improving: 0, critical: 0, controlFailures: 0, lastReviewAt: null };
  // 26 Oct developer requirements, "Services Overview": ?house=<id> previously had nothing to
  // filter against (the register never exposed house_id) and silently showed the whole
  // unfiltered list — every "open this count" link from the dashboard/overview was effectively
  // dead. Now actually scopes the tab's rows to the requested service when the param is present.
  const houseFilter = searchParams.get("house");
  // 27 Oct developer review ("Align counted IDs and destination filters"): a plain house_id
  // match misses a cross-service risk Services Overview counted via its linked signals (no
  // house_id of its own). `ids` carries the EXACT risk IDs that were counted, so the
  // destination can filter on precisely that set instead of re-deriving a weaker house match.
  const idsFilter = searchParams.get("ids");
  const idsSet = idsFilter ? new Set(idsFilter.split(",").filter(Boolean)) : null;
  const trendFilter = searchParams.get("trend");
  const isDeteriorating = (t: string) => { const v = (t || "").toLowerCase(); return v.includes("deteriorat") || v.includes("escalat") || v.includes("critical") || v.includes("worsen"); };
  let allRows: any[] = data?.[tab] || [];
  if (trendFilter === "Deteriorating") allRows = allRows.filter((r: any) => isDeteriorating(r.trajectory));
  const rows: any[] = idsSet ? allRows.filter((r: any) => idsSet.has(r.id))
    : houseFilter ? allRows.filter((r: any) => r.house_id === houseFilter)
    : allRows;

  const [page, setPage] = useState(1);
  const PAGE_SIZE = 5;
  useEffect(() => { setPage(1); }, [tab]);
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedRows = rows.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const tabs: { key: Tab; label: string; count: number; icon: any }[] = [
    { key: "emerging", label: "Emerging Concerns", count: data?.emerging?.length || 0, icon: Layers },
    { key: "active", label: "Active Oversight", count: data?.active?.length || 0, icon: AlertTriangle },
    { key: "strategic", label: "Strategic Oversight", count: data?.strategic?.length || 0, icon: ArrowUpRight },
    { key: "closed", label: "Closed Oversight", count: data?.closed?.length || 0, icon: ShieldAlert },
  ];

  const openRow = (r: any) => {
    if (tab === "emerging") {
      navigate(`/risks/promote`, { state: r.source === "cluster" ? { cluster_id: r.id } : { candidate_id: r.id } });
    } else {
      navigate(`/risk-register/${r.id}`);
    }
  };

  // Position breakdown derived from the rows ACTUALLY shown in the table below, so the cards
  // always match the table (the banner previously summed active+strategic across tabs, which
  // is why it disagreed with the single-tab table).
  const shown = {
    escalating: rows.filter((r: any) => r.position === "Escalating").length,
    critical: rows.filter((r: any) => r.position === "Critical").length,
    stable: rows.filter((r: any) => r.position === "Stable").length,
    improving: rows.filter((r: any) => r.position === "Improving").length,
  };

  // Bordered KPI cards matching the Daily Oversight board (coloured top border + number).
  const Stat = ({ label, value, tone }: { label: string; value: any; tone?: string }) => {
    const tones: Record<string, { top: string; text: string }> = {
      orange: { top: "border-t-orange-500", text: "text-warning-ink" },
      red: { top: "border-t-red-500", text: "text-danger" },
      sky: { top: "border-t-sky-500", text: "text-info" },
      emerald: { top: "border-t-emerald-500", text: "text-success-ink" },
      slate: { top: "border-t-slate-400", text: "text-foreground" },
    };
    const t = tones[tone || "slate"] || tones.slate;
    return (
      <div className={`bg-card border border-border border-t-4 ${t.top} rounded-lg p-3 text-center`}>
        <div className={`text-2xl font-semibold ${t.text}`}>{value}</div>
        <div className="text-xs text-muted-foreground uppercase tracking-wide">{label}</div>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="p-6 w-full pt-20">
        <div className="mb-5">
          <h1 className="text-3xl text-foreground font-semibold">Oversight Register</h1>{/* Fix list #13: match the menu name (doctrine: Governance Oversight Register). */}
          <p className="text-muted-foreground mt-1">What leadership is actively overseeing — emerging concerns, active and strategic risks, and closed items. Promote an emerging concern to a risk to act on it.</p>
        </div>

        <div className="mb-5"><CanonicalEvidenceStrip summary={evidenceSummary} types={['RISK_REVIEW']} /></div>

        {/* Summary banner */}
        <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 mb-5">
          <Stat label="In View" value={rows.length} tone="slate" />
          <Stat label="Escalating" value={shown.escalating} tone="orange" />
          <Stat label="Critical" value={shown.critical} tone="red" />
          <Stat label="Stable" value={shown.stable} tone="sky" />
          <Stat label="Improving" value={shown.improving} tone="emerald" />
          <Stat label="Control Failures" value={banner.controlFailures} tone="red" />
        </div>

        {/* Tabs */}
        <div className="flex flex-wrap gap-2 mb-4 border-b border-border">
          {tabs.map((t) => (
            <button key={t.key} onClick={() => (t.key === "emerging" && emergingRedirectsToPatterns ? navigate("/rm5") : setTab(t.key))}
              className={`px-4 py-2 text-sm flex items-center gap-2 border-b-2 -mb-px transition-colors ${tab === t.key ? "border-primary text-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
              <t.icon className="w-4 h-4" /> {t.label}
              {t.key === "emerging" && emergingRedirectsToPatterns
                ? <ArrowUpRight className="w-3.5 h-3.5 opacity-60" />
                : <span className="text-xs bg-muted rounded-full px-2 py-0.5">{t.count}</span>}
            </button>
          ))}
        </div>

        {/* 27 Oct developer review: filters applied via drill-down links were silent — make them
            visible so the reduced count on screen is never mistaken for the full register. */}
        {(houseFilter || idsFilter || trendFilter) && (
          <div className="mb-3 flex items-center justify-between rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
            <span>Filtered{idsFilter ? " to the exact records counted" : houseFilter ? " to this service" : ""}{trendFilter ? ` · ${trendFilter} risks only` : ""} — {rows.length} of {data?.[tab]?.length ?? 0} on this tab.</span>
            <button onClick={() => navigate("/risk-register?tab=" + tab)} className="font-semibold text-primary hover:underline shrink-0 ml-3">Clear filters</button>
          </div>
        )}

        {/* Register table */}
        <div className="bg-card border border-border rounded-lg overflow-hidden shadow-sm">
          {isLoading ? (
            <div className="p-10 text-center text-muted-foreground">Loading oversight register…</div>
          ) : rows.length === 0 ? (
            <div className="p-10 text-center text-muted-foreground">{tab === "emerging" ? "No emerging concerns." : tab === "closed" ? "Nothing closed yet." : "Nothing under oversight here."}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground border-b border-border bg-muted/30">
                    <th className="py-2.5 px-3">Concern</th>
                    <th className="px-2">Impact</th>
                    <th className="px-2">Risk</th>
                    <th className="px-2">Trajectory</th>
                    {tab !== "emerging" && <th className="px-2">Review</th>}
                    {tab !== "emerging" && <th className="px-2">Controls</th>}
                    {tab !== "emerging" && <th className="px-2">Effectiveness</th>}
                    {tab !== "emerging" && <th className="px-2">Owner</th>}
                    {tab !== "emerging" && tab !== "closed" && <th className="px-2">Last Updated</th>}
                    {tab !== "emerging" && <th className="px-2">{tab === "closed" ? "Closed" : "Next Review"}</th>}
                  </tr>
                </thead>
                <tbody>
                  {pagedRows.map((r) => (
                    <tr key={r.id} onClick={() => openRow(r)} className="border-b border-border/50 hover:bg-muted/30 cursor-pointer">
                      <td className="py-2.5 px-3 font-medium max-w-[260px] truncate">{r.concern}</td>
                      <td className="px-2">
                        {r.impact
                          ? <span className={`text-xs font-medium rounded px-2 py-0.5 ${r.impact === "High" ? "bg-danger-soft text-danger" : r.impact === "Medium" ? "bg-warning-soft text-warning-ink" : "bg-success-soft text-success-ink"}`}>{r.impact}</span>
                          : <span className="text-xs font-medium rounded px-2 py-0.5 bg-warning-soft text-warning-ink" title="Impact not yet set — open the risk to rate it">Set</span>}
                      </td>
                      <td className="px-2">
                        <span className={`text-xs rounded px-2 py-0.5 ${POSITION_TONE[r.position] || "bg-muted"}`}>{r.riskIndex != null ? `${r.riskIndex} · ` : ""}{r.position}</span>
                      </td>
                      <td className="px-2"><div className="flex items-center gap-1"><TrajIcon t={r.trajectory} /><span className="text-xs text-muted-foreground">{r.trajectory}</span></div></td>
                      {tab !== "emerging" && (
                        <td className="px-2">
                          {r.awaitingReview
                            ? <span className={`text-xs font-semibold uppercase rounded px-2 py-0.5 ${r.reviewState === "OVERDUE" ? "bg-danger-soft text-danger" : r.reviewState === "UNDER_REVIEW" ? "bg-info-soft text-info" : "bg-warning-soft text-warning-ink"}`} title="Canonical scheduled risk-review state">
                                {r.reviewState === "OVERDUE" ? "Overdue" : r.reviewState === "UNDER_REVIEW" ? "Under review" : "Due"}
                              </span>
                            : <span className="text-xs text-muted-foreground">—</span>}
                        </td>
                      )}
                      {tab !== "emerging" && <td className="px-2 text-muted-foreground">{r.controls}</td>}
                      {tab !== "emerging" && <td className="px-2 text-xs text-muted-foreground">{r.effectiveness}</td>}
                      {tab !== "emerging" && <td className="px-2 text-xs text-muted-foreground">{r.owner}</td>}
                      {tab !== "emerging" && tab !== "closed" && <td className="px-2 text-xs text-muted-foreground">{r.lastUpdated ? new Date(r.lastUpdated).toLocaleDateString("en-GB", { day: "2-digit", month: "short" }) : "—"}</td>}
                      {tab !== "emerging" && (
                        <td className="px-2 text-xs text-muted-foreground">
                          {tab === "closed" ? (
                            (() => { const cd = r.closedAt || r.closed_at; const cb = r.closedBy || r.closed_by;
                              return cd ? `${new Date(cd).toLocaleDateString("en-GB", { day: "2-digit", month: "short" })}${cb ? ` · ${cb}` : ''}` : (cb || "—"); })()
                          ) : (
                            r.nextReview ? (() => {
                              const due = new Date(r.nextReview);
                              const label = due.toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
                              const days = Math.floor((Date.now() - due.getTime()) / 86400000);
                              return (
                                <span className="inline-flex items-center gap-1.5">
                                  {label}
                                  {days > 0 && <span className="text-xs font-medium rounded px-1.5 py-0.5 bg-danger-soft text-danger">{days}d overdue</span>}
                                </span>
                              );
                            })() : "—"
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {rows.length > 0 && (
            <div className="flex items-center justify-between gap-4 px-3 py-3 border-t border-border">
              <span className="text-xs text-muted-foreground">Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, rows.length)} of {rows.length}</span>
              <div className="flex items-center gap-2">
                <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={safePage <= 1} className="px-3 py-1.5 text-sm border border-input rounded hover:bg-muted disabled:opacity-40">Previous</button>
                <span className="text-sm text-muted-foreground">Page {safePage} of {totalPages}</span>
                <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={safePage >= totalPages} className="px-3 py-1.5 text-sm border border-input rounded hover:bg-muted disabled:opacity-40">Next</button>
              </div>
            </div>
          )}
        </div>
        {tab === "emerging" && rows.length > 0 && (
          <p className="text-xs text-muted-foreground mt-2">Emerging concerns are signal clusters and candidates not yet promoted to formal oversight. Click to review and promote.</p>
        )}
      </div>
    </div>
  );
}

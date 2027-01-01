import { useEffect, useState } from "react";
import { useSearchParams, useNavigate } from "react-router";
import { apiClient } from "@/services/api";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { toast } from "sonner";

// Weekly assurance history brief (29 Dec 2026): a direct entry point to every signed provider
// position, newest-first, no fixed navigation limit -- distinct from Outstanding Assurance
// Matters' own "Include history" link, and from Service Review Roll-up's week dropdown.
const CONCLUSIONS = ["Assured", "Assured with actions", "Further evidence required", "Not assured"];
const unwrap = (res: any): any => res?.data?.data ?? res?.data ?? null;

export function WeeklyAssuranceHistory() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const focusId = params.get("signoff");
  const [history, setHistory] = useState<any>(null);
  const [conclusion, setConclusion] = useState(params.get("conclusion") || "");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(0);
  const [detail, setDetail] = useState<any>(null);
  const [exportWeeks, setExportWeeks] = useState(1);
  const [exportEnding, setExportEnding] = useState("");
  const [preview, setPreview] = useState<any>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const limit = 20;

  useEffect(() => {
    apiClient
      .get(`/weekly-reviews/signoff-history`, {
        params: {
          limit: String(limit), offset: String(page * limit),
          ...(conclusion ? { conclusion } : {}),
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
        },
      })
      .then((r) => setHistory(unwrap(r)))
      .catch(() => setHistory({ failed: true }));
  }, [page, conclusion, from, to]);

  async function previewPeriod() {
    if (!exportEnding) return toast.error("Choose an end week first.");
    setPreviewLoading(true);
    try {
      const r = await apiClient.get(`/weekly-reviews/signoff-history/preview`, { params: { week_ending: exportEnding, weeks: String(exportWeeks) } });
      setPreview(unwrap(r));
    } catch {
      toast.error("Unable to preview this period.");
      setPreview(null);
    } finally {
      setPreviewLoading(false);
    }
  }
  // Re-preview automatically whenever the export selection changes, so the preview can never
  // silently go stale against what Download will actually produce.
  useEffect(() => { setPreview(null); }, [exportEnding, exportWeeks]);

  useEffect(() => {
    if (!focusId) { setDetail(null); return; }
    apiClient
      .get(`/weekly-reviews/signoff/${focusId}`)
      .then((r) => setDetail(unwrap(r)))
      .catch(() => toast.error("Unable to load that signed record."));
  }, [focusId]);

  // H01 (31 Dec 2026 outstanding corrections): a bare <a href> to an authenticated API route sends
  // no auth header on a plain browser navigation, so the backend's requireAuth 401s and the SPA's
  // own auth redirect sends the user back to the dashboard instead of downloading anything. Same
  // authenticated-binary-download pattern as downloadConsolidated() below.
  async function downloadIndividual(id: string) {
    try {
      const { blob, filename } = await apiClient.getBlob(`/weekly-reviews/signoff/${id}/pdf`);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename || `weekly-assurance-${id}.pdf`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch (e: any) {
      toast.error(e?.message || "Unable to download this signed record.");
    }
  }

  async function downloadConsolidated() {
    if (!exportEnding) return toast.error("Choose an end week.");
    try {
      // Binary download via getBlob — the generic get() runs response.json(), which corrupts
      // a PDF body (see Reports.tsx/EscalationLog.tsx for the same pattern).
      const qs = new URLSearchParams({ week_ending: exportEnding, weeks: String(exportWeeks) }).toString();
      const { blob, filename } = await apiClient.getBlob(`/weekly-reviews/signoff-history/pdf?${qs}`);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename || `consolidated-weekly-assurance-${exportEnding}-${exportWeeks}w.pdf`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch (e: any) {
      toast.error(e?.message || "Unable to download the consolidated export.");
    }
  }

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <main className="max-w-4xl mx-auto p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Weekly Assurance History</h1>
          <p className="text-sm text-muted-foreground">Every signed Provider Weekly Assurance position for this provider.</p>
        </div>

        {detail && (
          <section className="bg-card border rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">Week ending {detail.week_ending} — {detail.position}</h2>
              <div className="flex gap-3">
                <button className="text-primary text-sm hover:underline" onClick={() => downloadIndividual(detail.id)}>Download Signed Assurance PDF</button>
                <button className="text-sm underline" onClick={() => { setParams({}); }}>Close</button>
              </div>
            </div>
            <p className="text-sm text-muted-foreground">Signed {new Date(detail.acknowledged_at).toLocaleString("en-GB")} by {detail.acknowledged_by_name}</p>
            <p className="text-sm">{detail.rationale || detail.statement}</p>
            {/* H04: the signoff's evidence is frozen, but the provider's service roster can change
                after the fact (a service added or closed) -- show exactly which services were in
                scope AT SIGN-OFF, not today's roster, so a reader isn't misled either way. */}
            {!!(detail.included_services || []).length && (
              <p className="text-xs text-muted-foreground">
                Services in scope at sign-off ({detail.included_services.length}): {detail.included_services.map((s: any) => s.name).join(", ")}
              </p>
            )}
            {detail.evidence_is_historical ? (
              <>
                <p className="text-xs text-muted-foreground">
                  Frozen evidence: {detail.evidence_totals?.signals ?? 0} signals · {detail.evidence_totals?.open_risks ?? 0} risks ·{" "}
                  {detail.evidence_totals?.open_escalations ?? 0} escalations · {detail.evidence_totals?.overdue_actions ?? 0} overdue actions
                </p>
                {/* G15: Governance Rhythm's completion figures for this week, frozen at sign-off
                    alongside the other evidence above -- not recalculated from today's data. */}
                {detail.evidence_totals?.governance_rhythm && (
                  <p className="text-xs text-muted-foreground">
                    Governance Rhythm: {detail.evidence_totals.governance_rhythm.completed_due_occurrences}/
                    {detail.evidence_totals.governance_rhythm.eligible_due_occurrences} recurring activities completed
                    {detail.evidence_totals.governance_rhythm.completion_rate != null
                      ? ` (${Math.round(detail.evidence_totals.governance_rhythm.completion_rate * 100)}%)`
                      : ""}
                    {detail.evidence_totals.governance_rhythm.recurring_themes?.length > 0 &&
                      ` · ${detail.evidence_totals.governance_rhythm.recurring_themes.length} recurring theme(s) raised`}
                  </p>
                )}
              </>
            ) : (
              <p className="text-xs text-warning-ink">Historical evidence unavailable for this record (signed before snapshots were captured).</p>
            )}
            {!!(detail.related_matters || []).length && (
              <div className="text-sm space-y-2">
                {/* H06: these matters' stage is read live, not frozen at sign-off -- label that
                    explicitly so it's never mistaken for part of the signed evidence above. */}
                <p className="font-medium">Related assurance matters (current status, not frozen at sign-off)</p>
                {detail.related_matters.map((m: any) => (
                  <details key={m.reference || m.id} className="text-muted-foreground border rounded-lg p-2">
                    <summary className="cursor-pointer">
                      {m.house || "Provider-wide"} · {m.kind} · {m.stage}{m.due ? ` · due ${m.due}` : ""}
                      {m.source_week && m.source_week !== detail.week_ending ? ` · originated week ending ${m.source_week}` : ""}
                    </summary>
                    <div className="mt-2 space-y-1 text-xs">
                      <p><span className="font-medium text-foreground">Reference:</span> {m.reference || m.id}</p>
                      {m.concern && <p><span className="font-medium text-foreground">Concern:</span> {m.concern}</p>}
                      {m.expected_response && <p><span className="font-medium text-foreground">Expected response:</span> {m.expected_response}</p>}
                      {m.owner && <p><span className="font-medium text-foreground">Ownership:</span> {m.owner}</p>}
                      {m.published_text && <p><span className="font-medium text-foreground">Published outcome:</span> {m.published_text}</p>}
                      {!!(m.history || []).length && (
                        <div className="pt-1">
                          <p className="font-medium text-foreground">Event trail:</p>
                          {m.history.map((ev: any, i: number) => {
                            const afterPeriod = detail.week_ending && new Date(ev.at) > new Date(`${detail.week_ending}T23:59:59`);
                            return (
                              <p key={i}>
                                • {new Date(ev.at).toLocaleString("en-GB")} — {ev.actor} ({ev.role}): {ev.decision}
                                {ev.note ? ` — "${ev.note}"` : ""} → {ev.stage}
                                {afterPeriod && <span className="text-warning-ink font-medium"> (subsequent update, after this period)</span>}
                              </p>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </details>
                ))}
              </div>
            )}
          </section>
        )}

        <section className="bg-card border rounded-xl p-4 space-y-3">
          <h2 className="font-semibold">Download consolidated assurance (1-4 weeks)</h2>
          <div className="flex flex-wrap gap-3 items-end">
            <label className="text-xs font-medium">
              Week ending
              <input type="date" className="block border rounded-lg p-2 text-sm" value={exportEnding} onChange={(e) => setExportEnding(e.target.value)} />
            </label>
            <label className="text-xs font-medium">
              Weeks
              <select className="block border rounded-lg p-2 text-sm" value={exportWeeks} onChange={(e) => setExportWeeks(Number(e.target.value))}>
                {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <button type="button" className="rounded-lg border px-3 py-2 text-sm" onClick={previewPeriod} disabled={previewLoading}>
              {previewLoading ? "Checking…" : "Preview period"}
            </button>
            <button className="rounded-lg bg-primary text-primary-foreground px-3 py-2 text-sm" onClick={downloadConsolidated}>
              Download Consolidated Assurance PDF
            </button>
          </div>
          {preview && (
            <div className="text-sm border-t pt-3 mt-1">
              <p className="font-medium mb-1">This export will include:</p>
              {preview.weeks.map((w: any) => (
                <p key={w.week_ending} className={w.signed ? "text-success-ink" : "text-warning-ink"}>
                  Week ending {w.week_ending} — {w.signed ? `Signed (${w.position})` : "Missing / unsigned"}
                </p>
              ))}
              <p className="text-muted-foreground mt-1">
                {preview.carried_forward_count > 0
                  ? `Plus ${preview.carried_forward_count} matter${preview.carried_forward_count === 1 ? "" : "s"} carried forward from before this period, as of ${new Date(preview.carried_forward_as_of).toLocaleDateString("en-GB")}.`
                  : "No matters carried forward from before this period."}
              </p>
            </div>
          )}
        </section>

        <section className="bg-card border rounded-xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h2 className="font-semibold">Signed history {history?.total ? `(${history.total})` : ""}</h2>
            <div className="flex flex-wrap gap-2 items-end">
              <label className="text-xs font-medium">
                From
                <input type="date" className="block border rounded-lg p-2 text-sm" value={from} onChange={(e) => { setFrom(e.target.value); setPage(0); }} />
              </label>
              <label className="text-xs font-medium">
                To
                <input type="date" className="block border rounded-lg p-2 text-sm" value={to} onChange={(e) => { setTo(e.target.value); setPage(0); }} />
              </label>
              {(from || to) && (
                <button type="button" className="text-xs underline mb-2" onClick={() => { setFrom(""); setTo(""); }}>Clear dates</button>
              )}
              <select className="border rounded-lg p-2 text-sm" value={conclusion} onChange={(e) => { setConclusion(e.target.value); setPage(0); }}>
                <option value="">All conclusions</option>
                {CONCLUSIONS.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
          </div>
          {!history ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : history.failed ? (
            <p className="text-sm text-destructive">Unable to load history.</p>
          ) : !history.rows?.length ? (
            <p className="text-sm text-muted-foreground">No retained signed records match this filter.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="py-1">Week ending</th>
                  <th>Recorded conclusion</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {history.rows.map((r: any) => (
                  <tr key={r.id} className="border-t">
                    <td className="py-2">{r.week_ending}</td>
                    <td className={/^assured\b/i.test(r.position) ? "text-success-ink" : "text-warning-ink"}>{r.position}</td>
                    <td className="text-right">
                      <button className="text-primary hover:underline" onClick={() => setParams({ signoff: r.id })}>View record</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {history?.total > limit && (
            <div className="flex gap-3 mt-3 text-sm">
              <button disabled={page === 0} className="underline disabled:opacity-40" onClick={() => setPage((p) => p - 1)}>Newer</button>
              <button disabled={(page + 1) * limit >= history.total} className="underline disabled:opacity-40" onClick={() => setPage((p) => p + 1)}>Older</button>
            </div>
          )}
        </section>

        <button className="text-sm underline" onClick={() => navigate(-1)}>← Back</button>
      </main>
    </div>
  );
}

import { Fragment, useEffect, useState } from "react";
import { useCanonicalEvidenceSummary } from '@/hooks/useCanonicalEvidenceSummary';
import { CanonicalEvidenceStrip } from './canonical/CanonicalEvidenceStrip';
import { useNavigate, useSearchParams } from "react-router";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { Ambulance, ChevronRight, ChevronLeft, ChevronDown, Zap, Layers, ShieldAlert, ClipboardList, TrendingUp, Network, ArrowUpRight, ArrowDownRight, Minus } from "lucide-react";
import { apiClient } from "@/services/api";
import { OutstandingActionsBanner } from "./OutstandingActionsBanner";
import { DecisionsDueBanner } from "./DecisionsDueBanner";
import { toast } from "sonner";
import { useConfirmDialog } from "@/hooks/useConfirmDialog";
import { PilotFeedbackCard } from "./PilotFeedbackCard";

/* Stage 4: the RM 5-screen interface (pipeline spine), wired to the live /api/rm BFF and
   the existing detail/promote/weekly/reports screens for actions. Parallel route (/rm5) —
   not the default RM interface until QA'd per role. */

const TRAJ: Record<string, { c: string; I: any }> = {
  Deteriorating: { c: "#dc2626", I: ArrowUpRight },
  Stable: { c: "#64748b", I: Minus },
  Improving: { c: "#059669", I: ArrowDownRight },
};
const SEV: Record<string, string> = {
  Critical: "bg-red-50 text-red-700", High: "bg-orange-50 text-orange-700",
  Medium: "bg-amber-50 text-amber-700", Moderate: "bg-amber-50 text-amber-700", Low: "bg-emerald-50 text-emerald-700",
};
const unwrap = (r: any) => r?.data?.data ?? r?.data ?? r;
const PAGE = 5; // rows/cards per page across every RM5 list

// Per-stage colours for the pipeline ribbon so each step reads as its own stage at a glance
// (signals → patterns → risks → actions → effectiveness → escalations).
const STAGE_TONE: Record<string, { text: string; badge: string }> = {
  signals: { text: "text-rose-600", badge: "bg-rose-100 text-rose-600" },
  patterns: { text: "text-indigo-600", badge: "bg-indigo-100 text-indigo-600" },
  risks: { text: "text-amber-600", badge: "bg-amber-100 text-amber-600" },
  actions: { text: "text-blue-600", badge: "bg-blue-100 text-blue-600" },
  effectiveness: { text: "text-emerald-600", badge: "bg-emerald-100 text-emerald-600" },
  escalations: { text: "text-purple-600", badge: "bg-purple-100 text-purple-600" },
};

// Shared Prev/Next footer — hidden when everything fits on one page.
function Pager({ page, pages, total, onPage }: { page: number; pages: number; total: number; onPage: (p: number) => void }) {
  if (pages <= 1) return null;
  return (
    <div className="flex items-center justify-between mt-3">
      <button onClick={() => onPage(Math.max(1, page - 1))} disabled={page <= 1} className="inline-flex items-center gap-1 text-sm text-primary disabled:opacity-40 disabled:cursor-not-allowed"><ChevronLeft className="w-4 h-4" />Prev</button>
      <span className="text-xs text-muted-foreground">Page {page} of {pages} · {total} items</span>
      <button onClick={() => onPage(Math.min(pages, page + 1))} disabled={page >= pages} className="inline-flex items-center gap-1 text-sm text-primary disabled:opacity-40 disabled:cursor-not-allowed">Next<ChevronRight className="w-4 h-4" /></button>
    </div>
  );
}

function Traj({ t }: { t: any }) {
  const x = TRAJ[t?.dir] || TRAJ.Stable; const I = x.I;
  const label = t?.dir === "Improving" ? "Recorded evidence indicates improvement" : t?.dir === "Deteriorating" ? "Recorded evidence indicates deterioration" : "No material change detected";
  return <span className="inline-flex items-center gap-1 text-xs font-semibold" style={{ color: x.c }} title={t?.basis || ""}><I className="w-3.5 h-3.5" />{label}</span>;
}
const Sev = ({ s }: { s: string }) => <span className={`text-[11px] rounded px-1.5 py-0.5 ${SEV[s] || SEV.Low}`}>{s}</span>;

function GovHead({ q, sub }: { q: string; sub?: string }) {
  return <div className="mb-5"><p className="text-[11px] font-semibold uppercase tracking-widest text-primary mb-1">Governance question</p><h1 className="text-xl font-semibold text-foreground">{q}</h1>{sub && <p className="text-sm text-muted-foreground mt-1">{sub}</p>}</div>;
}

export function Rm5Interface({ initialScreen = "today" }: { initialScreen?: "today" | "pipeline" }) {
  const navigate = useNavigate();
  const { confirm, ConfirmModal } = useConfirmDialog();
  const {data:evidenceSummary}=useCanonicalEvidenceSummary();
  // Deep-link support: /rm5?stage=signals opens the pipeline on the signals tab so
  // "signals awaiting review" links land on signals, not patterns.
  const stageParam = (() => { try { return new URLSearchParams(window.location.search).get("stage"); } catch { return null; } })();
  // 26 Oct developer requirements, "Services Overview" drill-down: ?house=<id> scopes the
  // patterns lists to the service the RM opened this from, instead of showing the whole
  // company-wide decision board with no indication which items belong to that service.
  const [searchParams] = useSearchParams();
  const houseFilterParam = searchParams.get("house");
  // Signals live on the "today" screen (there is no pipeline signals tab), so a
  // ?stage=signals deep-link must open "today" — not an empty pipeline pane.
  const [screen, setScreen] = useState<string>(stageParam ? (stageParam === "signals" ? "today" : "pipeline") : initialScreen);
  const [stage, setStage] = useState(stageParam && ["signals", "patterns", "register", "actions", "effectiveness", "escalations"].includes(stageParam) ? stageParam : "patterns");
  const [counts, setCounts] = useState<any>({});
  const [today, setToday] = useState<any>({ todaySignals: [], actionsDue: [] });
  const [patterns, setPatterns] = useState<any>({ within: [], across: [] });
  const [dismissed, setDismissed] = useState<any[]>([]);
  // 27 Oct developer review finding: risk_candidates (status='New') were counted into Services
  // Overview's "Promotions pending" but had no screen anywhere that listed them for an RM to
  // open -- confirmed 41 such records existed company-wide with no queue. Surfaced here, on the
  // same decision board as patterns, reusing the existing promote/dismiss screens.
  const [candidates, setCandidates] = useState<any[]>([]);
  const [showDismissed, setShowDismissed] = useState(false);
  const [dismissedSearch, setDismissedSearch] = useState("");
  const [dismissedFrom, setDismissedFrom] = useState("");
  const [dismissedTo, setDismissedTo] = useState("");
  const [dismissedPage, setDismissedPage] = useState(1);
  // Expanded "View history" rows: cluster id → { loading, detail } (linked signals + prior context).
  const [dismissedDetail, setDismissedDetail] = useState<Record<string, { loading: boolean; detail?: any; error?: string }>>({});
  const toggleDismissedHistory = async (id: string, sourceType?: string) => {
    if (dismissedDetail[id]) { setDismissedDetail((m) => { const n = { ...m }; delete n[id]; return n; }); return; }
    // Candidate-risk dismissals (as opposed to pattern/cluster dismissals) have no separate
    // history endpoint yet — the row itself already carries domain/person/reason/signal count,
    // so show that inline rather than calling an endpoint that only exists for patterns.
    if (sourceType === "candidate") {
      setDismissedDetail((m) => ({ ...m, [id]: { loading: false, detail: { candidateOnly: true } } }));
      return;
    }
    setDismissedDetail((m) => ({ ...m, [id]: { loading: true } }));
    try {
      const r: any = await apiClient.get(`/clusters/${id}`);
      const detail = r?.data?.data ?? r?.data ?? null;
      setDismissedDetail((m) => ({ ...m, [id]: { loading: false, detail } }));
    } catch (e: any) {
      setDismissedDetail((m) => ({ ...m, [id]: { loading: false, error: e?.response?.data?.message || "Could not load this concern's history." } }));
    }
  };
  const DISMISSED_PAGE_SIZE = 10;
  const [registerRows, setRegisterRows] = useState<any[]>([]);
  const [regType, setRegType] = useState<"active" | "strategic" | "closed">("active");
  const [lens, setLens] = useState<any[]>([]);
  const [lensPage, setLensPage] = useState(1);
  const [sigPage, setSigPage] = useState(1);
  const [backlog, setBacklog] = useState<any[] | null>(null);
  const [backlogBusy, setBacklogBusy] = useState(false);
  const [duePage, setDuePage] = useState(1);
  const [patWPage, setPatWPage] = useState(1);
  const [patAPage, setPatAPage] = useState(1);
  const [regPage, setRegPage] = useState(1);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiClient.get("/rm/counts").then((r) => setCounts(unwrap(r) || {})).catch(() => {});
  }, []);

  useEffect(() => {
    setLoading(true);
    const load = async () => {
      try {
        if (screen === "today") setToday(unwrap(await apiClient.get("/rm/today")) || { todaySignals: [], actionsDue: [] });
        else if (screen === "pipeline" && stage === "patterns") {
          setPatterns(unwrap(await apiClient.get("/rm/patterns")) || { within: [], across: [] });
          apiClient.get("/rm/dismissed").then((r) => setDismissed(unwrap(r) || [])).catch(() => setDismissed([]));
          apiClient.get("/governance/risk-candidates?status=New&limit=50").then((r) => setCandidates(unwrap(r) || [])).catch(() => setCandidates([]));
        }
        else if (screen === "pipeline" && stage === "register") setRegisterRows(unwrap(await apiClient.get(`/rm/register?type=${regType}`)) || []);
        else if (screen === "pipeline" && stage === "actions") setLens(unwrap(await apiClient.get("/rm/actions")) || []);
        else if (screen === "pipeline" && stage === "effectiveness") setLens(unwrap(await apiClient.get("/rm/effectiveness")) || []);
        else if (screen === "pipeline" && stage === "escalations") setLens(unwrap(await apiClient.get("/rm/escalations")) || []);
      } catch { toast.error("Failed to load"); }
      finally { setLoading(false); }
    };
    load();
  }, [screen, stage, regType]);

  // Reset the paginators whenever we switch into a different list.
  useEffect(() => { setLensPage(1); setPatWPage(1); setPatAPage(1); }, [screen, stage]);
  useEffect(() => { setSigPage(1); setDuePage(1); }, [screen]);
  useEffect(() => { setRegPage(1); }, [regType, screen, stage]);

  const activeStage = screen === "today" ? "signals" : stage;
  const ribbon: [string, string, number, any][] = [
    ["signals", "Signals", counts.signals || 0, Zap], ["patterns", "Patterns", counts.patterns || 0, Layers],
    ["risks", "Active risks", counts.risks || 0, ShieldAlert], ["actions", "Actions", counts.actions || 0, ClipboardList],
    ["effectiveness", "Effectiveness due", counts.effectiveness || 0, TrendingUp],
    ["escalations", "Escalations", counts.escalations || 0, Ambulance],
  ];
  const ribbonGo = (k: string) => {
    if (k === "signals") { setScreen("today"); return; }
    setScreen("pipeline"); setStage(k === "risks" ? "register" : k);
  };
  const openRisk = (id: string) => id && navigate(`/risk-register/${id}`);
  const openSignal = (id: string) => id && navigate(`/signals/${id}`);
  const promote = (p: any) => p.promotedRiskId ? openRisk(p.promotedRiskId) : navigate(`/risks/promote?cluster_id=${p.id}`, { state: { cluster_id: p.id } });

  // Dismiss an EMERGING candidate (below threshold — "not yet a pattern") in place. These
  // within-service candidates do not appear on the Cross-Service Patterns workspace, so routing
  // Dismiss there was a dead end (the reported mix-up). An established/cross-service pattern is
  // reviewed in that workspace, not dismissed — this handler is only wired to emerging candidates.
  const dismissPattern = async (p: any) => {
    const reason = await confirm({ message: "Why are you setting this emerging concern aside? A brief reason is recorded on the audit trail.", requireReason: true, confirmLabel: "Dismiss" });
    if (reason === null) return; // cancelled
    if (!reason.trim()) { toast.error("A dismissal reason is required."); return; }
    try {
      await apiClient.post(`/clusters/${p.id}/dismiss`, { reason: reason.trim() });
      toast.success("Emerging concern dismissed and recorded on the audit trail.");
      setPatterns((prev: any) => ({
        within: (prev?.within || []).filter((x: any) => x.id !== p.id),
        across: (prev?.across || []).filter((x: any) => x.id !== p.id),
      }));
      apiClient.get("/rm/dismissed").then((r) => setDismissed(unwrap(r) || [])).catch(() => {});
      apiClient.get("/rm/counts").then((r) => setCounts(unwrap(r) || {})).catch(() => {});
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Could not dismiss this concern.");
    }
  };

  // Chapter 7 — Pattern Review is owned by the canonical Systemic Patterns workspace.
  const [reviewTarget, setReviewTarget] = useState<any>(null);
  const [reviewOutcome, setReviewOutcome] = useState("Continue Monitoring");
  const [reviewRationale, setReviewRationale] = useState("");
  const [reviewNextDate, setReviewNextDate] = useState("");
  const [reviewBusy, setReviewBusy] = useState(false);
  // 10 Dec 2026 field report: a single-house Confirmed/Escalated pattern had no working
  // closure path. "Review" here opened /risks/promote (Register/Dismiss only), and its
  // backend refuses Dismiss on an established pattern ("follows its own closure
  // process") -- but the actual closure process (Monitor/Close/Escalate via
  // governance-workflow's pattern review) was only reachable from the cross-service
  // screen, via a ?focus= deep link that this component never reads, so the modal below
  // never opened for a within-service click either. Open it directly instead.
  const openReview = (p: any) => { setReviewOutcome("Continue Monitoring"); setReviewRationale(""); setReviewNextDate(""); setReviewTarget(p); };
  const submitReview = async () => {
    if (!reviewRationale.trim()) { toast.error("A review rationale is required."); return; }
    if (reviewOutcome === "Continue Monitoring" && (!reviewNextDate || new Date(`${reviewNextDate}T00:00:00`).getTime() <= Date.now())) { toast.error("Choose a future review date to keep monitoring this pattern."); return; }
    setReviewBusy(true);
    try {
      const res: any = await apiClient.post(`/governance-workflow/patterns/${reviewTarget.id}/review`, { outcome: reviewOutcome, rationale: reviewRationale.trim(), next_review_date: reviewOutcome === "Continue Monitoring" ? reviewNextDate : undefined });
      const data = res?.data?.data ?? res?.data ?? {};
      const na = data.next_action;
      setReviewTarget(null);
      if (na?.type === "promoted" && na?.risk_id) {
        toast.success("Review recorded — risk created");
        navigate(`/risk-register/${na.risk_id}`);
        return;
      }
      if (na?.type === "escalated" && na?.escalation_id) { toast.success("Review recorded — escalation opened for this pattern"); navigate(`/escalation-log?focus=${na.escalation_id}`); return; }
      toast.success(na?.type === "escalated" ? "Review recorded — escalation opened for this pattern" : "Pattern review recorded");
      setPatterns(unwrap(await apiClient.get("/rm/patterns")) || { within: [], across: [] });
    } catch (e: any) { toast.error(e?.response?.data?.message || e?.message || "Failed to record review"); }
    finally { setReviewBusy(false); }
  };

  const lensTotalPages = Math.max(1, Math.ceil(lens.length / PAGE));
  const lensPageSafe = Math.min(lensPage, lensTotalPages);
  const pagedLens = lens.slice((lensPageSafe - 1) * PAGE, lensPageSafe * PAGE);

  const sigList: any[] = today.todaySignals || [];
  const sigPages = Math.max(1, Math.ceil(sigList.length / PAGE));
  const sigSafe = Math.min(sigPage, sigPages);
  const pagedSignals = sigList.slice((sigSafe - 1) * PAGE, sigSafe * PAGE);

  const dueList: any[] = today.actionsDue || [];
  const duePages = Math.max(1, Math.ceil(dueList.length / PAGE));
  const dueSafe = Math.min(duePage, duePages);
  const pagedDue = dueList.slice((dueSafe - 1) * PAGE, dueSafe * PAGE);

  const matchesHouseFilter = (p: any) => !houseFilterParam || p.house_id === houseFilterParam || (p.affected_house_ids || []).includes(houseFilterParam);
  const withinList: any[] = (patterns.within || []).filter(matchesHouseFilter);
  const withinPages = Math.max(1, Math.ceil(withinList.length / PAGE));
  const withinSafe = Math.min(patWPage, withinPages);
  const pagedWithin = withinList.slice((withinSafe - 1) * PAGE, withinSafe * PAGE);

  const acrossListAll: any[] = patterns.across || [];
  const acrossList: any[] = acrossListAll.filter(matchesHouseFilter);
  const acrossPages = Math.max(1, Math.ceil(acrossList.length / PAGE));
  const acrossSafe = Math.min(patAPage, acrossPages);
  const pagedAcross = acrossList.slice((acrossSafe - 1) * PAGE, acrossSafe * PAGE);

  const regPages = Math.max(1, Math.ceil(registerRows.length / PAGE));
  const regSafe = Math.min(regPage, regPages);
  const pagedReg = registerRows.slice((regSafe - 1) * PAGE, regSafe * PAGE);

  return (
    <div className="min-h-screen bg-background">
      {ConfirmModal}
      <RoleBasedNavigation />
      <div className="px-6 pt-20"><CanonicalEvidenceStrip summary={evidenceSummary} compact /></div>
      <div className="p-6 pt-20 w-full">
        {/* ribbon (the pipeline spine) */}
        <div className="bg-card border border-border rounded-xl px-2 py-3 flex items-stretch mb-6 overflow-x-auto">
          {ribbon.map(([k, l, n, I], i) => {
            const on = activeStage === k;
            const tone = STAGE_TONE[k as string] || { text: "text-foreground", badge: "bg-muted" };
            return <div key={k} className="flex items-center">
              <button onClick={() => ribbonGo(k)} className={`flex items-center gap-3 rounded-lg px-3 py-2 ${on ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
                <span className={`p-1.5 rounded-lg ${on ? "bg-white/20" : tone.badge}`}><I className="w-4 h-4" style={{ color: on ? "#fff" : undefined }} /></span>
                <span className="text-left"><span className={`block text-lg font-semibold leading-none ${on ? "" : tone.text}`}>{n}</span><span className={`block text-[11px] ${on ? "text-primary-foreground/80" : "text-muted-foreground"}`}>{l}</span></span>
              </button>
              {i < ribbon.length - 1 && <ChevronRight className="w-4 h-4 text-muted-foreground/40 mx-0.5 shrink-0" />}
            </div>;
          })}
        </div>

        {loading && <div className="flex justify-center py-16"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" /></div>}

        {/* Pilot weekly feedback (renders nothing unless a survey is due for this user). */}
        <PilotFeedbackCard />

        {!loading && screen === "today" && (
          <div>
            <OutstandingActionsBanner />
            <GovHead q="What needs me now?" sub="The week's signals (highest severity first) and everything open against me — open a signal to read it, or an action to jump to its risk. Signals build into patterns; nothing promotes itself." />
            <div className="space-y-6">
              <div>
                <h2 className="text-sm font-semibold text-foreground mb-2 flex items-center gap-2"><Zap className="w-4 h-4 text-red-600" />Recent signals <span className="text-xs font-normal text-muted-foreground">(last 7 days · severest first)</span></h2>
                <div className="bg-card border border-border rounded-xl divide-y divide-border">
                  {sigList.length === 0 && <div className="p-6 text-center text-sm text-muted-foreground">No signals recorded in the last 7 days.</div>}
                  {pagedSignals.map((s: any) => (
                    <button key={s.id} onClick={() => openSignal(s.id)} className="w-full text-left px-4 py-3 flex items-center justify-between gap-3 hover:bg-muted/40">
                      <div className="min-w-0"><div className="text-sm text-foreground truncate">{s.house} · {s.person}</div><div className="text-xs text-muted-foreground truncate">{s.note}</div></div>
                      <div className="flex items-center gap-2 shrink-0"><Sev s={s.sev} /><span className="text-xs text-muted-foreground">{s.d}</span><ChevronRight className="w-4 h-4 text-muted-foreground/40" /></div>
                    </button>
                  ))}
                </div>
                <Pager page={sigSafe} pages={sigPages} total={sigList.length} onPage={setSigPage} />
                {/* Backlog — signals still awaiting review that have aged past the 7-day window.
                    A signal is permanent evidence and must be reviewed, so they stay reachable. */}
                <div className="mt-2">
                  <button
                    onClick={async () => {
                      if (backlog !== null) { setBacklog(null); return; }
                      setBacklogBusy(true);
                      try { setBacklog(unwrap(await apiClient.get("/rm/signals-backlog")) || []); }
                      catch { toast.error("Failed to load backlog"); setBacklog([]); }
                      finally { setBacklogBusy(false); }
                    }}
                    className="text-xs text-primary hover:underline">
                    {backlogBusy ? "Loading…" : backlog !== null ? "Hide older signals" : "View older signals awaiting review (backlog)"}
                  </button>
                  {backlog !== null && (
                    <div className="mt-2 bg-card border border-amber-300/60 rounded-xl divide-y divide-border">
                      <div className="px-4 py-2 text-[11px] uppercase tracking-wide text-amber-700 bg-amber-50">Awaiting review · older than 7 days ({backlog.length})</div>
                      {backlog.length === 0 && <div className="p-6 text-center text-sm text-muted-foreground">No older signals awaiting review — the backlog is clear.</div>}
                      {backlog.map((s: any) => (
                        <button key={s.id} onClick={() => openSignal(s.id)} className="w-full text-left px-4 py-3 flex items-center justify-between gap-3 hover:bg-muted/40">
                          <div className="min-w-0"><div className="text-sm text-foreground truncate">{s.house} · {s.person}</div><div className="text-xs text-muted-foreground truncate">{s.note}</div></div>
                          <div className="flex items-center gap-2 shrink-0"><Sev s={s.sev} /><span className="text-xs text-muted-foreground">{s.d}</span><ChevronRight className="w-4 h-4 text-muted-foreground/40" /></div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              <div>
                <h2 className="text-sm font-semibold text-foreground mb-2 flex items-center gap-2"><ClipboardList className="w-4 h-4 text-primary" />Actions due <span className="text-xs font-normal text-muted-foreground">(all assignees)</span></h2>
                <div className="bg-card border border-border rounded-xl divide-y divide-border">
                  {dueList.length === 0 && <div className="p-6 text-center text-sm text-muted-foreground">No open actions.</div>}
                  {pagedDue.map((a: any) => (
                    <button key={a.id} onClick={() => openRisk(a.riskId)} className="w-full text-left px-4 py-3 flex items-center justify-between gap-3 hover:bg-muted/40">
                      <div className="min-w-0"><div className="text-sm text-foreground truncate">{a.title}</div><div className="text-xs text-muted-foreground">{a.assignee} · due {a.due}</div></div>
                      <span className={`text-[10px] uppercase px-2 py-1 rounded ${a.status === "Overdue" ? "bg-red-600 text-white" : "bg-amber-100 text-amber-700"}`}>{a.status}</span>
                    </button>
                  ))}
                </div>
                <Pager page={dueSafe} pages={duePages} total={dueList.length} onPage={setDuePage} />
              </div>
            </div>
          </div>
        )}

        {!loading && screen === "pipeline" && stage === "patterns" && (
          <div>
            <DecisionsDueBanner />
            <GovHead q="Which concerns need my decision?" sub="System proposes, you decide — nothing is promoted automatically." />
            <p className="text-xs text-muted-foreground mb-3">These are recorded recurring concerns the system has grouped — candidates, not conclusions. A concern becomes an <span className="font-semibold">established pattern</span> only once it meets the qualifying threshold, and <span className="font-semibold">systemic</span> only when the same theme recurs across more than one service. The "Patterns" ribbon counts genuine patterns — unpromoted concerns that meet the qualifying threshold, plus established (Confirmed) patterns which remain until leadership closes them — not all unresolved patterns and not single-signal watches. The "forming" concerns below have not yet met the threshold.</p>
            {houseFilterParam && (
              <div className="mb-3 flex items-center justify-between rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
                <span>Showing only concerns for the service you opened this from ({withinList.length + acrossList.length} match{withinList.length + acrossList.length === 1 ? "" : "es"}).</span>
                <button onClick={() => navigate("/rm5")} className="font-semibold text-primary hover:underline shrink-0 ml-3">Show all services</button>
              </div>
            )}
            <h2 className="text-lg font-semibold text-foreground mb-0.5 flex items-center gap-2 text-indigo-700"><Layers className="w-4 h-4 text-primary" />Within a service — forming concerns</h2>
            <p className="text-xs text-muted-foreground mb-2">Recurring signals in a single service that are forming but are <span className="font-semibold">not yet an established pattern</span>. Keep watching, or dismiss with a reason.</p>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {withinList.length === 0 && <p className="text-sm text-muted-foreground">No forming concerns.</p>}
              {/* "Review for promotion" still opens the single-house promote/dismiss screen.
                  "Review" opens the Monitor/Close/Escalate modal below (openReview) — an
                  established single-house pattern's dismiss is refused by the backend
                  ("follows its own closure process"), so without this a Confirmed pattern
                  had no way to be reviewed/closed at all once it met the threshold. */}
              {pagedWithin.map((p: any) => <PatternCard key={p.id} p={p} onPromote={promote} onDismiss={dismissPattern} onReview={openReview} />)}
            </div>
            <Pager page={withinSafe} pages={withinPages} total={withinList.length} onPage={setPatWPage} />
            <h2 className="text-lg font-semibold text-foreground mb-1 mt-6 flex items-center gap-2 text-indigo-700"><Network className="w-4 h-4 text-indigo-600" />Across services — systemic</h2>
            <p className="text-xs text-muted-foreground mb-2">The same theme in more than one service — what an inspector means by systemic.</p>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {acrossList.length === 0 && <p className="text-sm text-muted-foreground">No cross-service patterns detected.</p>}
              {pagedAcross.map((p: any) => <PatternCard key={p.id} p={p} onPromote={promote} onDismiss={dismissPattern} onReview={openReview} />)}
            </div>
            <Pager page={acrossSafe} pages={acrossPages} total={acrossList.length} onPage={setPatAPage} />

            {/* 27 Oct developer review finding: these risk_candidates were counted into
                Services Overview's "Promotions pending" with no screen anywhere that listed
                them. Reuses the existing /risks/promote?candidate_id= screen (Register/Dismiss
                already work there) -- only the missing list is new. */}
            {(() => {
              const candList = houseFilterParam ? candidates.filter((c: any) => c.house_id === houseFilterParam) : candidates;
              if (candidates.length === 0) return null;
              return (
                <>
                  <h2 className="text-lg font-semibold text-foreground mb-1 mt-6 flex items-center gap-2 text-rose-700"><ShieldAlert className="w-4 h-4 text-rose-600" />Candidate risks awaiting review ({candList.length})</h2>
                  <p className="text-xs text-muted-foreground mb-2">Single-signal or critical-exception candidates not yet part of a recurring pattern — each needs its own promote/dismiss decision.</p>
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                    {candList.length === 0 && <p className="text-sm text-muted-foreground">No candidate risks for this filter.</p>}
                    {candList.map((c: any) => (
                      <div key={c.id} className="rounded-xl border-2 border-border p-4">
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground truncate">{c.risk_domain}{c.house_name ? ` · ${c.house_name}` : ""}</p>
                        <p className="text-sm font-medium text-foreground mt-1 truncate">{c.linked_person || "Service-wide"}</p>
                        <p className="text-xs text-muted-foreground mt-1">{c.reason}</p>
                        <button onClick={() => navigate(`/risks/promote?candidate_id=${c.id}`)} className="mt-3 w-full text-xs font-medium text-primary-foreground bg-primary rounded px-2.5 py-1.5 hover:bg-primary/90">Review</button>
                      </div>
                    ))}
                  </div>
                </>
              );
            })()}

            {/* Chapter 7 — Pattern Review modal (records trajectory/closure of the pattern). */}
            {reviewTarget && (
              <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setReviewTarget(null)}>
                <div className="bg-card w-full max-w-md rounded-xl shadow-xl border border-border p-6" onClick={(e) => e.stopPropagation()}>
                  <h3 className="text-lg font-semibold text-foreground mb-1">Pattern Review</h3>
                  <p className="text-xs text-muted-foreground mb-3">{reviewTarget.domain}{reviewTarget.person && reviewTarget.person !== "—" ? ` · ${reviewTarget.person}` : ""} — review the recurrence and evidence, then choose the governance decision.</p>
                  {/* Trajectory is EVIDENCE, shown read-only — it is never a review decision. */}
                  {reviewTarget.trajectory && (
                    <div className="mb-3 flex items-center gap-2 text-xs rounded-lg border border-border bg-muted/40 px-3 py-2">
                      <span className="text-muted-foreground">Recorded evidence trajectory:</span>
                      {(() => { const d = typeof reviewTarget.trajectory === "string" ? reviewTarget.trajectory : (reviewTarget.trajectory?.dir || reviewTarget.trajectory?.direction || "Stable"); const label = d === "Improving" ? "Recorded evidence indicates improvement" : d === "Deteriorating" ? "Recorded evidence indicates deterioration" : "No material change detected"; return <span className="font-semibold" style={{ color: (TRAJ as any)[d]?.c || "#64748b" }}>{label}</span>; })()}
                    </div>
                  )}
                  <label className="block text-sm font-medium mb-1">Governance decision</label>
                  <select value={reviewOutcome} onChange={(e) => setReviewOutcome(e.target.value)} className="w-full mb-3 p-2.5 border-2 border-border rounded-lg bg-background text-sm">
                    {["Continue Monitoring", "Promote to Risk", "Escalate", "Close"].map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                  {reviewOutcome === "Continue Monitoring" && (
                    <div className="mb-3">
                      <label className="block text-sm font-medium mb-1">Next review date</label>
                      <input type="date" min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)} value={reviewNextDate} onChange={(e) => setReviewNextDate(e.target.value)} className="w-full p-2.5 border-2 border-border rounded-lg bg-background text-sm" />
                    </div>
                  )}
                  {reviewOutcome === "Close" && <p className="text-[11px] text-amber-600 mb-2">A pattern can only close once its linked risk and escalations are resolved — it is the last thing to close.</p>}
                  <label className="block text-sm font-medium mb-1">Rationale</label>
                  <textarea value={reviewRationale} onChange={(e) => setReviewRationale(e.target.value)} rows={3} className="w-full p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" placeholder="What does the evidence show since the last review?" />
                  <div className="flex justify-end gap-3 mt-4">
                    <button onClick={() => setReviewTarget(null)} className="px-4 py-2 rounded-lg border border-border text-sm hover:bg-muted">Cancel</button>
                    <button onClick={submitReview} disabled={reviewBusy || !reviewRationale.trim()} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50">{reviewBusy ? "Saving…" : "Record review"}</button>
                  </div>
                </div>
              </div>
            )}

            {/* Dismissed concerns — the audit trail: what was set aside (or lapsed by the system),
                by whom, when, why and through which process; each row opens its full history. */}
            {(() => {
              const q = dismissedSearch.trim().toLowerCase();
              const filtered = dismissed.filter((d: any) => {
                if (q) {
                  const hay = `${d.domain || ""} ${d.person || ""} ${d.reason || ""} ${d.house || ""} ${d.dismissedBy || ""} ${d.eventType || ""}`.toLowerCase();
                  if (!hay.includes(q)) return false;
                }
                if (dismissedFrom && (!d.dismissedAt || new Date(d.dismissedAt) < new Date(`${dismissedFrom}T00:00:00`))) return false;
                if (dismissedTo && (!d.dismissedAt || new Date(d.dismissedAt) > new Date(`${dismissedTo}T23:59:59`))) return false;
                return true;
              });
              const totalPages = Math.max(1, Math.ceil(filtered.length / DISMISSED_PAGE_SIZE));
              const page = Math.min(dismissedPage, totalPages);
              const paged = filtered.slice((page - 1) * DISMISSED_PAGE_SIZE, page * DISMISSED_PAGE_SIZE);
              return (
              <div className="mt-8 border-t border-border pt-4">
                <button onClick={() => setShowDismissed((v) => !v)} className="text-lg text-indigo-700 font-semibold flex items-center gap-2 hover:text-primary">
                  {showDismissed ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                  Dismissed concerns <span className="text-lg text-indigo-700 font-normal">({dismissed.length})</span>
                </button>
                {showDismissed && (
                  dismissed.length === 0 ? (
                    <p className="text-sm text-muted-foreground mt-3">No concern has been dismissed.</p>
                  ) : (
                    <div className="mt-3">
                      <div className="flex flex-wrap items-end gap-2 mb-3">
                        <div className="flex-1 min-w-[180px]">
                          <label className="text-[11px] text-muted-foreground block">Search</label>
                          <input value={dismissedSearch} onChange={(e) => { setDismissedSearch(e.target.value); setDismissedPage(1); }} placeholder="Theme, person, reason, service…" className="w-full p-2 border-2 border-border rounded-lg bg-background text-sm" />
                        </div>
                        <div>
                          <label className="text-[11px] text-muted-foreground block">From</label>
                          <input type="date" value={dismissedFrom} onChange={(e) => { setDismissedFrom(e.target.value); setDismissedPage(1); }} className="p-2 border-2 border-border rounded-lg bg-background text-sm" />
                        </div>
                        <div>
                          <label className="text-[11px] text-muted-foreground block">To</label>
                          <input type="date" value={dismissedTo} onChange={(e) => { setDismissedTo(e.target.value); setDismissedPage(1); }} className="p-2 border-2 border-border rounded-lg bg-background text-sm" />
                        </div>
                        {(dismissedSearch || dismissedFrom || dismissedTo) && <button onClick={() => { setDismissedSearch(""); setDismissedFrom(""); setDismissedTo(""); setDismissedPage(1); }} className="px-3 py-2 text-sm text-primary hover:underline">Clear</button>}
                        <span className="text-xs text-muted-foreground ml-auto self-center">{filtered.length} result{filtered.length === 1 ? "" : "s"}</span>
                      </div>
                      <div className="bg-card border border-border rounded-xl overflow-x-auto">
                        <table className="w-full text-sm">
                          <thead><tr className="text-left text-xs text-muted-foreground border-b border-border bg-muted/30">
                            <th className="py-2.5 px-3">Concern</th><th className="px-2">Type</th><th className="px-2">Service</th><th className="px-2">Reason</th><th className="px-2">By / process</th><th className="px-2 whitespace-nowrap">Date &amp; time</th><th className="px-2"></th>
                          </tr></thead>
                          <tbody>
                            {paged.length === 0 ? (
                              <tr><td colSpan={7} className="py-4 px-3 text-muted-foreground">No dismissed concern matches these filters.</td></tr>
                            ) : paged.map((d: any) => {
                              const rowKey = `${d.sourceType || "pattern"}:${d.id}`;
                              const expanded = dismissedDetail[rowKey];
                              return (
                              <Fragment key={rowKey}>
                              <tr className="border-b border-border/50">
                                <td className="py-2.5 px-3 font-medium">{d.domain}{d.person && d.person !== "—" ? ` · ${d.person}` : ""}</td>
                                <td className="px-2 text-muted-foreground whitespace-nowrap">{d.sourceType === "candidate" ? "Candidate risk" : "Forming concern"}</td>
                                <td className="px-2 text-muted-foreground">{d.house || (d.scope === "cross_service" ? "Cross-service" : "—")}</td>
                                <td className="px-2 text-muted-foreground max-w-[260px]">{d.reason || "—"}</td>
                                <td className="px-2 text-muted-foreground whitespace-nowrap">{d.dismissedBy}{d.eventType ? <span className={`ml-1 text-[10px] px-1.5 py-0.5 rounded ${d.eventType === "System lapse" ? "bg-slate-100 text-slate-600" : "bg-indigo-50 text-indigo-700"}`}>{d.eventType}</span> : null}</td>
                                <td className="px-2 text-muted-foreground whitespace-nowrap">{d.dismissedAt ? `${new Date(d.dismissedAt).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}${d.timestampReliable === false ? " (legacy)" : ""}` : "Not recorded"}</td>
                                <td className="px-2 whitespace-nowrap"><button onClick={() => toggleDismissedHistory(rowKey, d.sourceType)} className="text-xs text-primary hover:underline">{expanded ? "Hide" : "View history"}</button></td>
                              </tr>
                              {expanded && <tr className="border-b border-border/50 bg-muted/20"><td colSpan={7} className="px-3 py-3">
                                {expanded.loading ? <p className="text-xs text-muted-foreground">Loading history…</p>
                                 : expanded.error ? <p className="text-xs text-destructive">{expanded.error}</p>
                                 : expanded.detail?.candidateOnly ? (
                                     <div className="text-xs space-y-1">
                                       <div className="text-muted-foreground"><span className="font-semibold text-foreground">Reason for dismissal:</span> {d.reason || "Not recorded"} · <span className="font-semibold text-foreground">By:</span> {d.dismissedBy}</div>
                                       <div className="text-muted-foreground">{d.signalCount || 0} signal(s) contributed to this candidate before it was dismissed. Detailed signal-level history for candidate dismissals is not yet available in this archive.</div>
                                     </div>
                                   )
                                 : (() => {
                                     const sigs = expanded.detail?.signals || [];
                                     return <div className="text-xs space-y-2">
                                       <div className="text-muted-foreground"><span className="font-semibold text-foreground">Reason for dismissal:</span> {d.reason || "Not recorded"} · <span className="font-semibold text-foreground">Process:</span> {d.eventType || "—"} · <span className="font-semibold text-foreground">By:</span> {d.dismissedBy}</div>
                                       <div className="font-semibold text-foreground">Linked signals ({sigs.length})</div>
                                       {sigs.length === 0 ? <p className="text-muted-foreground">No linked signals are recorded for this concern.</p> : (
                                         <ul className="space-y-1">
                                           {sigs.map((s: any) => <li key={s.id} className="text-muted-foreground">{s.entry_date ? `${new Date(s.entry_date).toLocaleDateString("en-GB")} · ` : ""}{s.house ? `${s.house} · ` : ""}{s.related_person ? `${s.related_person} · ` : ""}{s.description || "—"}</li>)}
                                         </ul>
                                       )}
                                     </div>;
                                   })()}
                              </td></tr>}
                              </Fragment>
                            ); })}
                          </tbody>
                        </table>
                      </div>
                      {filtered.length > DISMISSED_PAGE_SIZE && (
                        <div className="flex items-center justify-between gap-4 pt-2">
                          <span className="text-xs text-muted-foreground">Showing {(page - 1) * DISMISSED_PAGE_SIZE + 1}–{Math.min(page * DISMISSED_PAGE_SIZE, filtered.length)} of {filtered.length}</span>
                          <div className="flex items-center gap-2">
                            <button onClick={() => setDismissedPage((p) => Math.max(1, p - 1))} disabled={page <= 1} className="px-3 py-1.5 text-sm border-2 border-border rounded hover:bg-muted disabled:opacity-40">Previous</button>
                            <span className="text-sm text-muted-foreground">Page {page} of {totalPages}</span>
                            <button onClick={() => setDismissedPage((p) => Math.min(totalPages, p + 1))} disabled={page >= totalPages} className="px-3 py-1.5 text-sm border-2 border-border rounded hover:bg-muted disabled:opacity-40">Next</button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                )}
              </div>
              );
            })()}
          </div>
        )}

        {!loading && screen === "pipeline" && stage === "register" && (
          <div>
            <GovHead q="What am I actively overseeing?" sub="Open a risk to see everything about it in one place." />
            <div className="flex gap-1 border-b border-border mb-4">
              {(["active", "strategic", "closed"] as const).map((t) => (
                <button key={t} onClick={() => setRegType(t)} className={`px-4 py-2 text-sm -mb-px border-b-2 capitalize ${regType === t ? "border-primary text-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground"}`}>{t}</button>
              ))}
            </div>
            <div className="space-y-2">
              {registerRows.length === 0 && <div className="bg-card border border-border rounded-xl p-8 text-center text-sm text-muted-foreground">Nothing here.</div>}
              {pagedReg.map((r: any) => (
                <button key={r.id} onClick={() => openRisk(r.id)} className="w-full text-left bg-card border border-border rounded-xl p-4 flex items-center justify-between gap-4 hover:border-primary/40">
                  <div className="min-w-0"><div className="text-sm font-medium text-foreground truncate">{r.theme}{r.person !== "—" ? ` · ${r.person}` : ""}</div><div className="text-xs text-muted-foreground">{r.houses.join(", ") || "—"} · {r.openActions} open action(s)</div></div>
                  <div className="flex items-center gap-3 shrink-0"><Traj t={r.trajectory} /><ChevronRight className="w-4 h-4 text-muted-foreground/40" /></div>
                </button>
              ))}
            </div>
            <Pager page={regSafe} pages={regPages} total={registerRows.length} onPage={setRegPage} />
          </div>
        )}

        {!loading && screen === "pipeline" && (stage === "actions" || stage === "effectiveness" || stage === "escalations") && (
          <div>
            <GovHead
              q={stage === "actions" ? "Is delegated work getting done across my services?"
                : stage === "effectiveness" ? "Which controls are due a verdict — and are they working?"
                : "What has been escalated and still needs resolving?"}
              sub={stage === "escalations"
                ? "Open one to see its risk — logs, controls and effectiveness are all on the risk record."
                : "A view, not a second copy — each item belongs to a risk. Open it there."} />
            <div className="bg-card border border-border rounded-xl divide-y divide-border">
              {lens.length === 0 && <div className="p-8 text-center text-sm text-muted-foreground">Nothing here.</div>}
              {pagedLens.map((row: any) => {
                // Each lens item opens where its work is done. Effectiveness/actions items belong to
                // a risk — open the risk record. Service-level items with no linked risk have no risk
                // page, so send them to their proper home (Action Effectiveness / My Actions), NOT
                // the escalation log (which was the previous, incorrect fallback).
                const rid = row.riskId || row.risk_id;
                const open = () => {
                  if (stage === "escalations") return navigate(`/escalation-log?focus=${row.key}`);
                  if (rid) return openRisk(rid);
                  // Deep-link to the EXACT action even when there is no linked risk (doctrine §22.3),
                  // instead of dropping the user on the unfiltered list.
                  return navigate(stage === "effectiveness" ? `/effectiveness?focus=${row.key}` : `/my-actions?focus=${row.key}`);
                };
                return (
                <button key={row.key} onClick={open} className="w-full text-left px-4 py-3 flex items-center justify-between gap-3 hover:bg-muted/40">
                  <div className="min-w-0"><div className="text-sm text-foreground truncate">{row.title}</div><div className="text-xs text-muted-foreground truncate">{row.meta}</div></div>
                  {stage === "actions" ? <span className={`text-[10px] uppercase px-2 py-1 rounded ${row.status === "Overdue" ? "bg-red-600 text-white" : "bg-amber-100 text-amber-700"}`}>{row.status}</span>
                    : stage === "escalations" ? <span className={`text-[10px] uppercase px-2 py-1 rounded ${row.overdue ? "bg-red-600 text-white" : "bg-amber-100 text-amber-700"}`}>{row.overdue ? "Overdue" : row.status}</span>
                    : <span className="text-xs text-primary">Rate →</span>}
                </button>
                );
              })}
            </div>
            <Pager page={lensPageSafe} pages={lensTotalPages} total={lens.length} onPage={setLensPage} />
          </div>
        )}

      </div>
    </div>
  );
}

function PatternCard({ p, onPromote, onDismiss, onReview }: { p: any; onPromote: (p: any) => void; onDismiss?: (p: any) => void; onReview?: (p: any) => void }) {
  const currentCount = Number(p.signalCount) || 0;
  const historicalCount = Number(p.historicalSignalCount) || 0;
  const threshold = Number(p.threshold) || 0;
  const windowDays = Number(p.windowDays) || 7;
  const ready = currentCount >= threshold || p.hasCritical;
  const formationLabel = p.promotedRiskId
    ? "Promoted to risk ✓"
    : p.hasCritical && currentCount < threshold
      ? "Critical signal — RM review required despite numerical threshold"
      : currentCount >= threshold
        ? "Threshold met — RM review required"
        : currentCount === 0 && historicalCount > 0
          ? `No qualifying signals in the current ${windowDays}-day window · ${historicalCount} historical`
          : currentCount === 0
            ? `No qualifying signals in the current ${windowDays}-day window`
            : `Watch — ${currentCount} of ${threshold} related signals`;
  // Open a pattern to read the signals that formed it, before deciding. Fetched lazily on first
  // expand so the board stays light.
  const [open, setOpen] = useState(false);
  const [signals, setSignals] = useState<any[] | null>(null);
  const [loadingSignals, setLoadingSignals] = useState(false);
  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && signals === null) {
      setLoadingSignals(true);
      try {
        const r = await apiClient.get(`/clusters/${p.id}`);
        setSignals(unwrap(r)?.signals || []);
      } catch { setSignals([]); }
      finally { setLoadingSignals(false); }
    }
  };
  return (
    <div className="bg-card border-2 rounded-xl p-4" style={{ borderColor: p.scope === "cross_service" ? "#c7d2fe" : ready ? "#6ee7b7" : "var(--border, #e2e8f0)" }}>
      <button onClick={toggle} className="w-full text-left">
        <div className="flex items-start justify-between gap-2">
          <span className="text-[10px] uppercase tracking-widest text-muted-foreground truncate">
            {p.domain}
            <span className="ml-1.5 text-muted-foreground/70">· {({ person: "Individual", house: "House", service: "Service", cross_service: "Cross-Service" } as any)[p.scope] || "Individual"}</span>
          </span>
          {/* Trajectory is a movement read on RECENT evidence. With no qualifying signals in the
              window there is no basis for "improving/deteriorating", so the chip is suppressed rather
              than defaulting to a colour — that mixed colours across cards for no real reason. */}
          {(currentCount > 0 || p.trajectory?.basis) && <Traj t={p.trajectory} />}
        </div>
        <div className="text-sm font-medium text-foreground mt-0.5 flex items-center gap-1">
          <ChevronRight className={`w-3.5 h-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
          {p.person !== "—" ? `${p.person} · ` : ""}{p.scope === "cross_service" ? `${p.houses.length} services` : (p.houses[0] || "—")}
        </div>
      </button>
      {p.scope === "cross_service" && <div className="text-[11px] text-indigo-600 mt-0.5 flex items-center gap-1"><Network className="w-3 h-3" />{p.houses.join(" · ")}</div>}
      <div className="flex gap-1 mt-2 mb-1">{Array.from({ length: threshold }).map((_, i) => <div key={i} className="h-1.5 flex-1 rounded-full" style={{ background: i < Math.min(currentCount, threshold) ? (ready ? "#059669" : "#0e7490") : "#e5e7eb" }} />)}</div>
      <p className="text-[11px] text-muted-foreground mb-2">{formationLabel}</p>
      {open && (
        <div className="mb-2 border-t border-border pt-2 space-y-1.5">
          {loadingSignals ? <p className="text-[11px] text-muted-foreground">Loading signals…</p>
            : !signals || signals.length === 0 ? <p className="text-[11px] text-muted-foreground">No individual signals on record for this pattern.</p>
            : signals.map((s: any) => (
              <div key={s.id} className="text-[11px] text-foreground/80 flex gap-2">
                <span className={`px-1.5 rounded ${SEV[s.severity] || "bg-muted"}`}>{s.severity || "—"}</span>
                <span className="text-muted-foreground shrink-0">{s.entry_date ? new Date(s.entry_date).toLocaleDateString("en-GB") : ""}</span>
                <span className="truncate">{s.related_person ? `${s.related_person}: ` : ""}{s.description}</span>
              </div>
            ))}
        </div>
      )}
      {p.last_reviewed_at && (
        <p className="text-[11px] text-muted-foreground mb-1">Last reviewed {new Date(p.last_reviewed_at).toLocaleDateString("en-GB")}{p.review_outcome ? ` · ${p.review_outcome}` : ""}</p>
      )}
      {p.promotedRiskId ? (
        <div className="flex gap-2">
          <button onClick={() => onPromote(p)} className="flex-1 text-xs font-medium text-primary bg-primary/10 rounded px-2.5 py-1.5 hover:bg-primary/20">View risk</button>
          {onReview && <button onClick={() => onReview(p)} className="text-xs font-medium text-muted-foreground border border-border rounded px-2.5 py-1.5 hover:bg-muted">Review</button>}
        </div>
      ) : ready ? (
        // Established pattern (threshold met / critical): it is REVIEWED, not dismissed. Promote is
        // a shortcut for the Promote-to-Risk decision; dismissal is only for emerging candidates.
        <div className="flex gap-2">
          <button onClick={() => onPromote(p)} className="flex-1 text-xs font-medium text-primary-foreground bg-primary rounded px-2.5 py-1.5 hover:bg-primary/90">Review for promotion</button>
          {onReview && <button onClick={() => onReview(p)} className="text-xs font-medium text-muted-foreground border border-border rounded px-2.5 py-1.5 hover:bg-muted">Review</button>}
        </div>
      ) : (
        // Emerging candidate (below threshold — "not yet a pattern"): keep watching or dismiss with a
        // reason. No full Pattern Review here — that belongs to an established pattern.
        <div className="flex gap-2">
          <button disabled className="flex-1 text-xs font-medium text-muted-foreground bg-muted rounded px-2.5 py-1.5 cursor-not-allowed">{currentCount === 0 ? "No current qualifying signals" : `${currentCount} of ${threshold} signals`}</button>
          {onDismiss && <button onClick={() => onDismiss(p)} className="text-xs font-medium text-muted-foreground border border-border rounded px-2.5 py-1.5 hover:bg-muted">Dismiss</button>}
        </div>
      )}
    </div>
  );
}

export default Rm5Interface;

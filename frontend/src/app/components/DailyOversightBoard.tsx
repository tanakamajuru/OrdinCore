import { useState, useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { AlertCircle, ChevronRight, RefreshCw, Search, Users, CheckCircle2, Info, Plus } from "lucide-react";
import { toast } from "sonner";
import apiClient from "@/services/apiClient";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { GovernanceDecisions } from "./GovernanceDecisions";
import { useGovernanceRefresh } from "@/hooks/useGovernanceRefresh";
import { useConfirmDialog } from "@/hooks/useConfirmDialog";

interface DashboardData {
  highPriority: any[]; pattern_signals: any[]; risk_candidates: any[]; actions: any[];
  promotion_threshold?: number; open_escalations?: number;
}
const today = () => new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
const isoToday = () => new Date().toISOString().slice(0, 10);
const isoDay = (d: any) => { try { return d ? new Date(d).toISOString().slice(0, 10) : ""; } catch { return ""; } };
const prettyDay = (isoStr: string) => { try { return new Date(isoStr).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }); } catch { return isoStr; } };

export function DailyOversightBoard() {
  const navigate = useNavigate();
  const { confirm, ConfirmModal } = useConfirmDialog();
  const location = useLocation();
  const guidedParams = new URLSearchParams(location.search);
  const guidedPulseId = guidedParams.get("pulseId");
  const guidedHouseId = guidedParams.get("houseId");
  const [data, setData] = useState<DashboardData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [houses, setHouses] = useState<any[]>([]);
  const [selectedHouseId, setSelectedHouseId] = useState<string>("");
  // The day the narrative/team brief is drafted for — defaults to today, but the RM can
  // review or regenerate for an earlier date. Signals are scoped to this date and the
  // selected house, so the narrative stays about that site on that day.
  const [reviewDate, setReviewDate] = useState<string>(isoToday());
  const [dailyNote, setDailyNote] = useState("");
  const [isSigningOff, setIsSigningOff] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [signedOff, setSignedOff] = useState<{ by: string; at: string } | null>(null);
  const [signedLogId, setSignedLogId] = useState<string | null>(null);
  const [addendumOpen, setAddendumOpen] = useState(false);
  // Post-sign-off signal review (PDF 1 §1): signing locks the Team Brief, NOT the RM's ability to
  // respond to signals that arrive or fall due later the same day. When on, the decision panel is
  // re-enabled for today's signed service so outstanding signals can be decided; the signed record is
  // never reopened — decisions are dated updates attested by a signed addendum.
  const [postSignoffReview, setPostSignoffReview] = useState(false);
  const [addendumReason, setAddendumReason] = useState("");
  const [addendumSaving, setAddendumSaving] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  // Option B: reflect open-escalation activity on the daily board (latest note, owner, next
  // review, status) with a deep-link into the escalation. The escalation record stays the SSOT;
  // this is a read-only projection of the same canonical rows.
  const [escActivity, setEscActivity] = useState<any[]>([]);
  // RM Daily Oversight redesign, 8 Dec 2026 (layout reference only — no new endpoints/data):
  // the stepper below is display-only; the server readiness check in handleSignOff remains the
  // real gate for publishing. pendingSignalCount is lifted from GovernanceDecisions (its own
  // "awaiting / due for review" count) purely so the stepper can show it without duplicating
  // the signal fetch here.
  const [pendingSignalCount, setPendingSignalCount] = useState(0);
  const [contextOpen, setContextOpen] = useState(false);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const decisionsRef = useRef<HTMLDivElement>(null);
  const briefRef = useRef<HTMLDivElement>(null);
  // Bug fix (26 Oct, "screen shifting position on its own after ~30s"): the background refresh
  // (60s poll, or ANY governance.case.updated socket event company-wide) resets `data` to a new
  // object every time, which re-runs the daily-log effect below, which calls setSignedOff with a
  // brand-new object even when its content is unchanged — re-triggering this scroll-into-view on
  // every single refresh while the RM was mid-review, not just once on arrival.
  const guidedScrolledRef = useRef(false);

  const currentUser = (() => { try { return JSON.parse(localStorage.getItem("user") || "{}"); } catch { return {}; } })();
  const currentUserId = currentUser.id || currentUser.user_id;
  const userName = `${currentUser.first_name || ""} ${currentUser.last_name || ""}`.trim() || "Registered Manager";
  const house = houses.find((h) => h.id === selectedHouseId) || houses[0] || null;
  const isDeputyCover = !!house && house.deputy_rm_id === currentUserId;
  const isHistoricalDate = reviewDate !== isoToday();

  // Discover the RM's services first and pick the default; the [selectedHouseId] effect then loads
  // the board exactly once, already scoped. Fetching the board here as well briefly showed
  // all-service figures before snapping to the selected service (the "9 then 3" flash).
  useEffect(() => { initHouses(); }, []);
  useEffect(() => { if (selectedHouseId) loadDashboard(selectedHouseId); }, [selectedHouseId]);

  // Arriving from My Work / Guided Work to review a specific signal or monitored concern on a day that
  // is already signed off: open post-sign-off review automatically so the concern is actionable and
  // visible, instead of a locked, empty-looking panel (PDF 1 §1 + "Review monitored concern" deep-link).
  // 30 Nov 2026 field report: "its only appearing on my work and not on daily oversight and it
  // is not coming with all the related and correct info" -- this effect only scrolled the RM to
  // the decision panel when the day was ALREADY signed off; on an ordinary unsigned day (the
  // common case) arriving via a guided "Review Monitoring" deep-link silently landed at the top
  // of the page with no visual sign that the monitored signal had in fact been pre-selected into
  // the decision form below (GovernanceDecisions.tsx's own focusPulseId effect still ran either
  // way) -- it looked exactly like the deep-link had done nothing.
  useEffect(() => {
    if (guidedScrolledRef.current || !guidedPulseId || !data || isHistoricalDate) return;
    guidedScrolledRef.current = true;
    if (signedOff) setPostSignoffReview(true);
    setTimeout(() => decisionsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
  }, [guidedPulseId, signedOff, isHistoricalDate, data]);

  const initHouses = async () => {
    try {
      let list: any[] = [];
      if (currentUserId) {
        const housesRes = await apiClient.get(`/users/${currentUserId}/houses`).catch(() => ({ data: {} }));
        list = (housesRes as any).data?.data || (housesRes as any).data || [];
      }
      if (!Array.isArray(list) || list.length === 0) {
        try { const allRes = await apiClient.get("/houses"); list = allRes.data?.data || allRes.data || []; } catch { list = []; }
      }
      const arr = Array.isArray(list) ? list : [];
      setHouses(arr);
      setSelectedHouseId((current) => guidedHouseId && arr.some((h:any)=>h.id===guidedHouseId) ? guidedHouseId : (current && arr.some((h: any) => h.id === current) ? current : (arr[0]?.id || "")));
      // No service to scope to → load the organisation-wide board once so the page still renders.
      if (arr.length === 0) await loadDashboard();
    } catch { setIsLoading(false); }
  };

  const loadDashboard = async (scopeHouseId?: string, silent = false) => {
    try {
      // Canonical read projection: /pulses/dashboard now derives open actions and escalations
      // from the shared canonical read-side views. The Daily Oversight decision functions remain
      // unchanged; only the source of the displayed current state is canonicalised.
      const dashRes = await apiClient.get(`/pulses/dashboard${scopeHouseId ? `?house_id=${encodeURIComponent(scopeHouseId)}` : ""}`);
      setData(dashRes.data.data);
    } catch {
      if (!silent) toast.error("Failed to load oversight board");
    } finally {
      if (!silent) setIsLoading(false);
    }
  };

  // Keep Daily Oversight in sync with every canonical governance mutation. Action completion,
  // effectiveness, escalation transitions and risk/pattern reviews emit governance.case.updated.
  // Focus + 60s safety polling are provided by the shared hook. This changes refresh behaviour
  // only; Monitor/Create Action/Escalate/Close remain the same functions and handlers.
  useGovernanceRefresh(() => {
    if (selectedHouseId) { void loadDashboard(selectedHouseId, true); void loadEscActivity(selectedHouseId); }
  });

  // Open escalations for the selected house, with their latest progress/evidence note so the
  // daily board reflects what has actually moved. Scoped strictly by house_id (same discipline
  // as signals/actions) so one service's board never shows another's escalations.
  const loadEscActivity = async (scopeHouseId?: string) => {
    try {
      const res = await apiClient.get('/escalations?limit=100');
      const raw = (res.data as any)?.data ?? (res.data as any) ?? [];
      const rows = (Array.isArray(raw) ? raw : (raw.items || raw.escalations || []))
        .filter((e: any) => !e.is_closed && String(e.canonical_status || e.status || '').toUpperCase() !== 'CLOSED')
        .filter((e: any) => !scopeHouseId || String(e.house_id) === String(scopeHouseId));
      setEscActivity(rows);
    } catch { setEscActivity([]); }
  };
  useEffect(() => { if (selectedHouseId) loadEscActivity(selectedHouseId); }, [selectedHouseId]);

  // ---- derived daily posture (signals, escalations, actions — NOT patterns) ----
  const openEsc = data?.open_escalations ?? 0;
  const highPriority = data?.highPriority ?? [];
  const actions = data?.actions ?? [];
  const openActions = actions.length;
  const isDue = (a: any) => a.due_date && new Date(a.due_date).setHours(0, 0, 0, 0) <= new Date().setHours(0, 0, 0, 0);
  const actionsDueOrOverdue = actions.filter(isDue).length;

  // Materiality decides whether Team Leaders must acknowledge the brief, or simply see
  // "no new governance priorities today" (Chapter 2 — proportionate acknowledgement).
  const materialChange = highPriority.length > 0 || openEsc > 0 || actionsDueOrOverdue > 0;

  // Per-house narration: the RM signs off ONE house at a time. The Team Brief is assembled
  // DETERMINISTICALLY from this house's real signals, decisions, escalations and actions on
  // the selected date — no language model — so it follows the RM's paper "Daily Governance
  // Review" format exactly and can never hallucinate content that wasn't recorded.
  const generateNarrative = async () => {
    if (isHistoricalDate) { toast.error("Historical daily governance records are read-only. Select today to record or publish a review."); return; }
    if (!selectedHouseId) return;
    setAiBusy(true);
    try {
      const houseName = house?.name || "this service";
      const periodLabel = prettyDay(reviewDate);
      const reviewedBy = userName;
      const reviewTime = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

      // 1. This house's signals for THIS date only (exact scoping — if the day is silent, that
      //    silence is the evidence; never substitute older signals).
      let houseSignals: any[] = [];
      try {
        const sres = await apiClient.get(`/pulses?house_id=${selectedHouseId}&limit=100`);
        const raw = sres.data?.data || sres.data || [];
        houseSignals = Array.isArray(raw) ? raw : (raw.items || raw.pulses || []);
      } catch { /* no signals */ }
      const daySignals = houseSignals.filter((s: any) => isoDay(s.entry_date || s.created_at) === reviewDate);

      // 2. Governance decisions recorded for this house/date.
      let decisions: any[] = [];
      try {
        const dres = await apiClient.get(`/governance-decisions?date=${reviewDate}&house_id=${selectedHouseId}`);
        decisions = dres.data?.data?.decisions || [];
      } catch { /* decisions optional */ }
      const escDecisions = decisions.filter((d: any) => /escalat/i.test(String(d.decision || "")));
      const isDone = (d: any) => /complete|closed|done|effected/i.test(String(d.rollup_status || d.decision_status || ""));
      // Signals reviewed from the backlog today — a decision was recorded against a signal that
      // was captured on an earlier date. Surfacing these (tagged to their decision) so backlog
      // review no longer reads as "no signals", without substituting unrelated older signals.
      const dayIds = new Set(daySignals.map((s: any) => String(s.id)));
      // A single backlog signal can be decided on more than once in a day (e.g. Close Signal,
      // then Reopen, then Monitor) — each is a real governance_reviews row, but listing every one
      // repeated the same signal text back-to-back in the brief (user-reported, 7 Nov 2026). Keep
      // only the latest decision per signal so it appears once, reflecting where it now stands.
      const reviewedCandidates = decisions.filter((d: any) => d.pulse_entry_id && !dayIds.has(String(d.pulse_entry_id)) && (d.signal_description || d.signal_person || d.signal_domain));
      const latestByPulse = new Map<string, any>();
      reviewedCandidates.forEach((d: any) => {
        const key = String(d.pulse_entry_id);
        const existing = latestByPulse.get(key);
        const ts = new Date(d.review_date || d.created_at || 0).getTime();
        const existingTs = existing ? new Date(existing.review_date || existing.created_at || 0).getTime() : -Infinity;
        if (!existing || ts >= existingTs) latestByPulse.set(key, d);
      });
      const reviewedSignals = Array.from(latestByPulse.values());

      // 3. Outstanding actions to remember — fetched scoped to THIS house, the same way signals and
      // decisions above are (by house_id). The dashboard's data.actions is a company-wide roll-up
      // whose rows don't reliably carry a house, which is what leaked other services' actions into
      // one house's brief. The oversight rows carry an authoritative house_id, so we filter strictly
      // on it — a brief for 1 Grafton Rd now lists only 1 Grafton Rd's actions.
      let houseActions: any[] = [];
      try {
        const ares = await apiClient.get(`/actions/oversight`);
        const rawActs = (ares.data as any)?.data ?? (ares.data as any) ?? [];
        houseActions = (Array.isArray(rawActs) ? rawActs : []).filter((a: any) => String(a.house_id) === String(selectedHouseId));
      } catch { /* no actions for this service */ }
      const openActs = houseActions.filter((a: any) => !["Complete", "Completed", "Cancelled"].includes(a.status));

      const clean = (t: any) => String(t || "").replace(/\s+/g, " ").trim();
      const L: string[] = [];
      L.push("Daily Governance Review");
      L.push(`Service: ${houseName}`);
      L.push(`Date: ${periodLabel}`);
      L.push(`Reviewed by: ${reviewedBy}`);
      L.push(`Review time: ${reviewTime}`);
      L.push("");

      // What happened — grouped by the person involved.
      L.push("What happened");
      if (daySignals.length === 0 && reviewedSignals.length === 0) {
        L.push("- No signals were recorded or reviewed for this service on this date.");
      } else {
        if (daySignals.length > 0) {
          const byPerson = new Map<string, any[]>();
          daySignals.forEach((s: any) => {
            const who = clean(s.related_person) || "Service (general)";
            if (!byPerson.has(who)) byPerson.set(who, []);
            byPerson.get(who)!.push(s);
          });
          byPerson.forEach((sigs, who) => {
            L.push(`${who}:`);
            // Correction (16 Nov 2026, live report: "its not pulling the immediate action
            // section from when team leader records signal"): the brief dropped
            // immediate_action entirely, even though the Team Leader is required to record it
            // on every signal (Record a Signal form, step 7) — the day's actual first response
            // was invisible in the one record meant to carry it forward.
            sigs.forEach((s: any) => {
              L.push(`- ${s.severity || "—"} · ${clean(s.governance_domain || s.signal_type || "Signal")}: ${clean(s.description) || "—"}`);
              if (clean(s.immediate_action)) L.push(`  Immediate action taken: ${clean(s.immediate_action)}`);
            });
          });
        }
        if (reviewedSignals.length > 0) {
          L.push(daySignals.length > 0 ? "Signals reviewed from the backlog:" : "Signals reviewed (recorded on an earlier date):");
          reviewedSignals.forEach((d: any) => L.push(`- ${d.signal_severity || "—"} · ${clean(d.signal_domain || "Signal")}${d.signal_person ? ` · ${clean(d.signal_person)}` : ""}: ${clean(d.signal_description) || clean(d.what_is_happening) || "—"}${d.signal_date ? ` (recorded ${new Date(d.signal_date).toLocaleDateString("en-GB")})` : ""}`));
        }
      }
      L.push("");

      // Management decisions — every governance decision taken for the day, including tasks
      // allocated to a named owner (Allocate-a-task → "Create Action"), with pending status.
      // This single section carries the staff instructions; a separate "what staff need to do"
      // list duplicated it, so it was removed.
      L.push("Management decisions");
      if (decisions.length === 0) L.push("- No governance decisions were recorded for this date.");
      else decisions.forEach((d: any) => {
        const sigTag = (d.signal_person || d.signal_domain) ? ` · re: ${clean(d.signal_person || d.signal_domain)}${d.signal_date ? ` (signal ${new Date(d.signal_date).toLocaleDateString("en-GB")})` : ""}` : "";
        // Close has no "what should happen" field of its own, so what_is_happening is just a copy
        // of the signal's own description (GovernanceDecisions.tsx's branchWhat) -- showing that
        // here made a "management decision" read back as nothing but the signal restated. The RM's
        // actual judgement is decision_rationale (required, min 10 chars, on every decision
        // branch) -- show that first and only fall back to what_is_happening when no rationale was
        // captured (user-reported, 9 Nov 2026: "the management decision is the same as the signal").
        const narrative = clean(d.decision_rationale) || clean(d.what_is_happening) || "—";
        L.push(`- ${clean(d.decision || "Decision")}: ${narrative}${sigTag}${d.owner_name ? ` · owner ${d.owner_name}` : ""} · ${isDone(d) ? "effected" : "pending"}`);
        // Correction (16 Nov 2026, live report: "its not pulling all corrective action
        // sections documented by RM during daily oversight review"): the /governance-decisions
        // list already returns intended_outcome, immediate_action, monitoring_trigger and the
        // monitoring findings (evidence, aliased "findings") — this builder only ever read
        // decision_rationale/what_is_happening and silently dropped the rest, so the RM's actual
        // corrective instruction (what to do, what to watch for, what was found on a returning
        // Monitor review) never reached the brief.
        if (clean(d.intended_outcome)) L.push(`  Intended outcome: ${clean(d.intended_outcome)}`);
        if (clean(d.immediate_action)) L.push(`  Immediate action: ${clean(d.immediate_action)}`);
        if (clean(d.monitoring_trigger)) L.push(`  Act sooner if: ${clean(d.monitoring_trigger)}`);
        if (clean(d.findings)) L.push(`  Findings: ${clean(d.findings)}`);
      });
      L.push("");

      // Escalations — from escalation decisions and any open escalations on the service.
      // Correction (16 Nov 2026, live report: "any open escalation on the escalation actions
      // for that period be brought forward to the collective daily team briefing"): this used
      // to print a bare count ("N open escalations still require follow-up"), naming neither
      // which escalations nor what was actually done on them. Now lists each open escalation
      // for this house with its reason/owner/due date, plus any escalation_actions entries
      // (the diary of what was actually done) logged on THIS date.
      let openEscalations: any[] = [];
      try {
        const eres = await apiClient.get(`/escalations?house_id=${selectedHouseId}&status=open&limit=50`);
        const rawEsc = eres.data?.data?.escalations || eres.data?.data || [];
        openEscalations = Array.isArray(rawEsc) ? rawEsc : [];
      } catch { /* no open escalations for this house */ }
      let todaysEscActions: Map<string, any[]> = new Map();
      if (openEscalations.length) {
        await Promise.all(openEscalations.map(async (esc: any) => {
          try {
            const dres = await apiClient.get(`/escalations/${esc.id}`);
            const acts = (dres.data?.data?.actions || []).filter((a: any) => isoDay(a.created_at) === reviewDate);
            if (acts.length) todaysEscActions.set(String(esc.id), acts);
          } catch { /* best-effort */ }
        }));
      }
      L.push("Escalations");
      if (escDecisions.length === 0 && openEscalations.length === 0) {
        L.push("- None today.");
      } else {
        escDecisions.forEach((d: any) => L.push(`- ${clean(d.what_is_happening) || "Escalation raised"}${d.owner_name ? ` · to ${d.owner_name}` : ""}`));
        openEscalations.forEach((esc: any) => {
          const due = esc.due_by ? ` · due ${new Date(esc.due_by).toLocaleDateString("en-GB")}` : "";
          L.push(`- Open: ${clean(esc.reason) || "Escalation"}${esc.escalated_to_name ? ` · to ${clean(esc.escalated_to_name)}` : ""}${due}`);
          (todaysEscActions.get(String(esc.id)) || []).forEach((a: any) =>
            L.push(`  Action taken today: ${clean(a.description) || clean(a.action_type) || "—"}${a.taken_by_name ? ` · ${clean(a.taken_by_name)}` : ""}`));
        });
      }
      L.push("");

      // Existing actions to remember — outstanding work staff must keep progressing.
      L.push("Existing actions to remember");
      if (openActs.length === 0) L.push("- No outstanding actions.");
      else openActs.slice(0, 15).forEach((a: any) => L.push(`- ${clean(a.title || a.action || "Action")}${a.assigned_to_name ? ` · ${a.assigned_to_name}` : ""}${a.due_date ? ` · due ${new Date(a.due_date).toLocaleDateString("en-GB")}` : ""}`));

      setDailyNote(L.join("\n"));
    } catch { toast.error("Couldn't assemble the team brief — you can write it below."); }
    finally { setAiBusy(false); }
  };

  // When the house/date changes: if a signed-off log already exists for that service and day,
  // show it read-only (historical playback). Otherwise clear the draft — the Team Brief is
  // NOT auto-generated; the RM generates it deliberately AFTER recording the governance
  // decisions and allocating tasks (doctrine: the brief is the output of that review, not a
  // pre-emptive draft), using the "Generate team brief" button below.
  useEffect(() => {
    if (isLoading || !data || !selectedHouseId) return;
    let cancelled = false;
    (async () => {
      try {
        const r: any = await apiClient.get(`/governance/daily-log/by-date?house_id=${selectedHouseId}&date=${reviewDate}`);
        const log = r.data?.data;
        if (!cancelled && log && log.completed) {
          setDailyNote(log.team_brief || log.leadership_narrative || log.daily_note || "");
          const at = log.published_at || log.completed_at;
          setSignedOff({ by: log.published_by_name || log.reviewed_by_name || "—", at: at ? new Date(at).toLocaleString("en-GB", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "long", year: "numeric" }) : prettyDay(reviewDate) });
          setSignedLogId(log.id || null);
          // Bug fix (confirmed live, 23 Oct 2026, user-reported): a Decisions Due card deep-links
          // here with a specific pulseId to review (e.g. an overdue monitoring review). If today's
          // oversight was already signed off, GovernanceDecisions renders fully read-only with no
          // way to act -- looking like the screen "isn't responding" to a click that in fact landed
          // correctly. A guided deep-link always needs something actioned, so switch straight into
          // the existing post-signoff review mode instead of showing a dead read-only screen.
          if (guidedPulseId) setPostSignoffReview(true);
          return;
        }
      } catch { /* no stored log — leave the draft empty until the RM generates it */ }
      if (cancelled) return;
      setSignedOff(null);
      setSignedLogId(null);
      setDailyNote("");
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, data, selectedHouseId, reviewDate]);

  const handleSignOff = async () => {
    if (isHistoricalDate) { toast.error("Historical daily governance records cannot be backdated or overwritten."); return; }
    if (!dailyNote.trim()) { toast.error("A Team Brief is required before publishing."); return; }
    if (!selectedHouseId) { toast.error("Choose which service you are signing off."); return; }
    setIsSigningOff(true);
    try {
      const openRes = await apiClient.post("/governance/daily-log/open", { house_id: selectedHouseId });
      const logId = openRes.data?.id || openRes.data?.data?.id;
      // The Team Brief is the daily operational output; persisted to both columns for
      // backward-compatible storage/readers (no separate leadership narrative in the daily flow).
      const complete = (exceptionsAcknowledged: boolean) => apiClient.post(`/governance/daily-log/${logId}/complete`, {
        note: dailyNote,
        team_brief: dailyNote,
        leadership_narrative: dailyNote,
        material_change: materialChange,
        is_deputy_review: isDeputyCover,
        exceptions_acknowledged: exceptionsAcknowledged,
      });
      // Preflight the canonical readiness state before attempting publication. This avoids a
      // failed first transaction and records carry-forward acknowledgement deliberately.
      const readinessRes = await apiClient.get('/governance/daily-log/readiness', { params:{ house_id:selectedHouseId } });
      const readiness = readinessRes.data?.data || {};
      if (Number(readiness.unreviewed_signals || 0) > 0) {
        throw new Error(`Daily governance cannot be published: ${readiness.unreviewed_signals} signal(s) still require an RM decision.`);
      }
      let acknowledgeExceptions = false;
      if (readiness.requires_exception_acknowledgement) {
        const ok = await confirm({
          message: `${Number(readiness.open_escalations||0)} open escalation(s) and ${Number(readiness.effectiveness_due||0)} effectiveness review(s) remain open.\n\n` +
            'These matters will remain open and be carried forward under governance oversight. Acknowledge and publish the daily brief?',
          confirmLabel: "Acknowledge & publish",
        });
        acknowledgeExceptions = ok !== null;
        if (!acknowledgeExceptions) throw new Error('Daily governance sign-off cancelled: outstanding matters were not acknowledged for carry-forward.');
      }
      await complete(acknowledgeExceptions);
      setSignedOff({ by: userName, at: new Date().toLocaleString("en-GB", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "long", year: "numeric" }) });
      toast.success("Team Brief published");
    } catch (e: any) {
      // Surface the real governance reason (e.g. "N signal(s) still require an RM decision") instead
      // of a mystifying "Sign-off failed", so the manager knows exactly what to clear.
      toast.error(e?.response?.data?.message || e?.message || "Sign-off failed");
    }
    finally { setIsSigningOff(false); }
  };

  // Same-day addendum to an already-signed daily record (doctrine §9.2). The primary review is
  // never reopened; late decisions are recorded through the normal signal flow first, then a
  // signed addendum is appended here.
  const submitAddendum = async () => {
    if (!signedLogId) return;
    if (!addendumReason.trim()) { toast.error("Describe what changed."); return; }
    setAddendumSaving(true);
    try {
      await apiClient.post(`/daily-governance/${signedLogId}/addenda`, { reason: addendumReason.trim() });
      toast.success("Signed update added to today's record");
      setAddendumOpen(false); setAddendumReason("");
      loadDashboard(selectedHouseId, true);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Failed to add signed update");
    } finally { setAddendumSaving(false); }
  };

  // Remind the person an action is assigned to (creates a notification for them).
  const remindAction = async (a: any) => {
    if (!a?.id) return;
    try {
      await apiClient.post(`/actions/${a.id}/remind`, {});
      toast.success(`Reminder sent${a.assigned_to_name ? ` to ${a.assigned_to_name}` : ""}`);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Couldn't send reminder");
    }
  };

  // ---- KPI card ----
  const prioBadge = (p?: string) => {
    const v = String(p || "").toUpperCase();
    if (v.includes("HIGH") || v.includes("CRIT") || v.includes("URGENT")) return { label: "HIGH", cls: "bg-red-500 text-white" };
    if (v.includes("MED") || v.includes("MOD")) return { label: "MEDIUM", cls: "bg-amber-500 text-white" };
    return { label: "LOW", cls: "bg-blue-500 text-white" };
  };
  const dueLabel = (a: any) => {
    if (!a.due_date) return "—";
    const d = new Date(a.due_date); const t0 = new Date(); t0.setHours(0, 0, 0, 0);
    const dd = new Date(d); dd.setHours(0, 0, 0, 0);
    if (dd < t0) return "Overdue";
    if (dd.getTime() === t0.getTime()) return "Today";
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  };

  if (isLoading) return (
    <div className="min-h-screen bg-background flex items-center justify-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" /></div>
  );

  return (
    <div className="min-h-screen bg-background" data-screen-assist-context={isHistoricalDate ? (signedOff ? "historical_read_only" : "historical_unpublished_read_only") : signedOff ? (postSignoffReview ? "post_signoff_review" : "signed_read_only") : "editable"}>
      {ConfirmModal}
      <RoleBasedNavigation />
      <div className="p-6 lg:px-10 pt-24 max-w-[1400px] mx-auto space-y-6">

        {/* Header + one service/date bar (RM Daily Oversight redesign, 8 Dec 2026, item 2):
            selectedHouseId/reviewDate already live here in the parent, so this is the single
            place either is chosen — the Team Brief section and GovernanceDecisions no longer
            carry their own copies of these selectors. */}
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-3xl font-bold text-foreground">RM Daily Oversight</h1>
            <p className="text-muted-foreground mt-1">Your daily command centre for governance and risk management.</p>
          </div>
          <div className="flex items-end gap-3 flex-wrap">
            {/* 10 Dec 2026 field report: the Registered Manager had no way to raise a signal
                directly, unlike the Team Leader dashboard's "Record Signal" button. */}
            <button onClick={() => navigate("/governance-pulse")}
              className="flex items-center gap-2 px-4 py-2.5 h-[42px] rounded-lg bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90">
              <Plus className="w-4 h-4" /> Record Signal
            </button>
            {houses.length > 1 && (
              <div>
                <label className="text-[11px] text-muted-foreground block mb-1">Service</label>
                <select value={selectedHouseId} onChange={(e) => setSelectedHouseId(e.target.value)} className="p-2.5 border-2 border-border rounded-lg bg-background text-sm min-w-[200px]">
                  {houses.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
                </select>
              </div>
            )}
            <div>
              <label className="text-[11px] text-muted-foreground block mb-1">Review date</label>
              <input type="date" value={reviewDate} max={isoToday()} onChange={(e) => setReviewDate(e.target.value || isoToday())}
                title="Draft or play back the team brief for this date" className="p-2.5 border-2 border-border rounded-lg bg-background text-sm" />
            </div>
            <button onClick={() => { setIsLoading(true); loadDashboard(selectedHouseId); }} className="text-sm text-primary flex items-center gap-1.5 h-[42px]"><RefreshCw size={15} /> Refresh</button>
          </div>
        </div>

        {/* Stepper (item 3) — display only, worked out from state that already exists; the
            server readiness check in handleSignOff stays the real gate for publishing. */}
        <ol className="grid grid-cols-3 gap-2">
          {([
            { key: "decide", label: "Decide signals", status: pendingSignalCount > 0 ? `${pendingSignalCount} waiting` : "Done", done: pendingSignalCount === 0, ref: decisionsRef },
            { key: "brief", label: "Check Team Brief", status: dailyNote.trim() ? "Drafted" : "Not drafted", done: !!dailyNote.trim(), ref: briefRef },
            { key: "sign", label: "Sign & publish", status: signedOff ? "Published" : "Not published", done: !!signedOff, ref: briefRef },
          ] as const).map((s, i) => (
            <li key={s.key}>
              <button type="button" onClick={() => s.ref.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                className={`w-full text-left flex items-center gap-2.5 rounded-lg border px-3 py-2.5 ${s.done ? "border-emerald-300 bg-emerald-50" : "border-border bg-card"}`}>
                <span className={`shrink-0 w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold ${s.done ? "bg-emerald-500 text-white" : "bg-muted text-muted-foreground"}`}>{s.done ? "✓" : i + 1}</span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-foreground truncate">{s.label}</span>
                  <span className="block text-xs text-muted-foreground">{s.status}</span>
                </span>
              </button>
            </li>
          ))}
        </ol>

        {/* Collapsed service-context strip (item 7) — replaces the four KPI cards, the actions
            table and the escalations list with a one-line summary; expand to see the detail.
            Same data already loaded above (no new endpoints); Remind stays on the same endpoint. */}
        <div className="bg-card border border-border rounded-xl">
          <button type="button" onClick={() => setContextOpen((o) => !o)} aria-expanded={contextOpen}
            className="w-full flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 text-left">
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
              <span><strong className={actionsDueOrOverdue > 0 ? "text-red-600" : "text-foreground"}>{actionsDueOrOverdue}</strong> <span className="text-muted-foreground">actions due/overdue</span></span>
              <span><strong className="text-foreground">{openActions}</strong> <span className="text-muted-foreground">open actions</span></span>
              <span><strong className={openEsc > 0 ? "text-amber-700" : "text-foreground"}>{openEsc}</strong> <span className="text-muted-foreground">open escalations</span></span>
              <span><strong className="text-foreground">{highPriority.length}</strong> <span className="text-muted-foreground">high priority (48h)</span></span>
            </div>
            <span className="text-sm font-medium text-primary shrink-0">{contextOpen ? "Hide service context" : "Show service context"}</span>
          </button>
          {contextOpen && (
            <div className="border-t border-border grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-border">
              {/* Governance actions — the day's outstanding management work */}
              <div className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">Governance actions <span className="text-xs bg-muted rounded-full px-2 py-0.5">{actions.length}</span></h3>
                  <button onClick={() => navigate("/my-actions")} className="text-sm text-primary flex items-center gap-1">View all <ChevronRight size={14} /></button>
                </div>
                {actions.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-4 text-center">No governance actions outstanding.</p>
                ) : (
                  <div className="space-y-2.5">
                    {[...actions].sort((a, b) => (new Date(a.due_date || 0).getTime()) - (new Date(b.due_date || 0).getTime())).slice(0, 8).map((a: any, i) => {
                      const b = prioBadge(a.priority || a.severity);
                      const due = dueLabel(a);
                      // Navigate straight to the source (same as the pipeline): the linked risk,
                      // else the originating signal. No modal — keep the system's drill-through flow.
                      const go = () => a.risk_id
                        ? navigate(`/risk-register/${a.risk_id}`)
                        : (a.source_pulse_id || a.pulse_entry_id)
                        ? navigate(`/signals/${a.source_pulse_id || a.pulse_entry_id}`)
                        : navigate("/risk-register");
                      return (
                        <div key={a.id || i} onClick={go}
                          className="p-3 rounded-lg border-2 border-border hover:border-primary/50 hover:shadow-sm transition-all cursor-pointer">
                          <div className="flex items-center justify-between gap-2 flex-wrap mb-1.5">
                            <span className={`text-[10px] font-bold px-2 py-0.5 rounded ${b.cls}`}>{b.label}</span>
                            <div className="flex items-center gap-2">
                              <span className={due === "Overdue" || due === "Today" ? "text-xs text-red-600 font-medium whitespace-nowrap" : "text-xs text-muted-foreground whitespace-nowrap"}>{due}</span>
                              {a.assigned_to ? (
                                <button onClick={(e) => { e.stopPropagation(); remindAction(a); }} className="text-[11px] font-medium text-primary border border-primary/40 rounded-full px-2.5 py-1 hover:bg-primary/10 whitespace-nowrap">Remind</button>
                              ) : null}
                            </div>
                          </div>
                          <div className="text-sm font-medium text-foreground">{a.title || a.action || "Action"}</div>
                          <div className="text-xs mt-1">{a.assigned_to_name ? <span className="text-muted-foreground">Owner: {a.assigned_to_name}</span> : <span className="text-red-600 font-medium">Unassigned</span>}</div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              {/* Open escalations — activity reflected on the daily board (Option B). Each row
                  deep-links into the escalation record so the RM acts in one place. */}
              <div className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-sm font-semibold text-foreground flex items-center gap-2"><AlertCircle size={15} className="text-slate-600" /> Open escalations <span className="text-xs bg-muted rounded-full px-2 py-0.5">{escActivity.length}</span></h3>
                  <button onClick={() => navigate("/escalation-log?status=open")} className="text-sm text-primary flex items-center gap-1">View log <ChevronRight size={14} /></button>
                </div>
                {escActivity.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-4 text-center">None open.</p>
                ) : (
                  <div className="space-y-2.5">
                    {escActivity.slice(0, 8).map((e: any) => {
                      const status = String(e.canonical_status || e.status || "OPEN").toUpperCase();
                      const overdue = !!e.overdue || (e.due_by && new Date(e.due_by) < new Date());
                      const nextReview = e.metadata?.next_review_at || e.due_by || null;
                      const owner = e.metadata?.monitoring_owner_name || e.escalated_to_name || null;
                      return (
                        <button key={e.id} onClick={() => navigate(`/escalation-log?focus=${e.id}`)}
                          className="w-full text-left p-3 rounded-lg border-2 border-border hover:border-primary/50 hover:shadow-sm transition-all">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="text-sm font-medium text-foreground">{e.title || e.risk_title || e.incident_title || "Escalation"}</span>
                            <div className="flex items-center gap-1.5">
                              {e.is_urgent && <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-red-500 text-white">URGENT</span>}
                              {overdue && <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-amber-500 text-white">OVERDUE</span>}
                              <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-muted text-muted-foreground">{status}</span>
                            </div>
                          </div>
                          <div className="flex items-center gap-3 mt-1 text-[11px] text-muted-foreground flex-wrap">
                            {owner && <span>Owner: {owner}</span>}
                            {nextReview && <span>Next review: {new Date(nextReview).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</span>}
                          </div>
                          {e.latest_note && <p className="text-xs text-foreground/80 mt-1.5 line-clamp-2">Latest: {String(e.latest_note).replace(/\s+/g, " ").trim()}</p>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Governance Decisions — the review that generates management work (Ch3).
            Signals are fetched per-house inside the component; patterns for this service. */}
        <div ref={decisionsRef}>
          <GovernanceDecisions houseId={selectedHouseId} reviewDate={reviewDate} readOnly={isHistoricalDate || (!!signedOff && !postSignoffReview)} postSignoff={!!signedOff && postSignoffReview && !isHistoricalDate} onChanged={() => loadDashboard(selectedHouseId, true)} onQueueCount={setPendingSignalCount} focusPulseId={guidedPulseId} />
        </div>

        {/* Team Brief (full width) — the day's signal review published to Team Leaders.
            Service/date are chosen once, in the shared bar above (item 2); leadership can still
            browse any service/past date from there to play back a previously signed-off brief. */}
        <div ref={briefRef}>
          <div className="bg-card border-2 border-border rounded-xl p-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-primary uppercase tracking-wide flex items-center gap-2"><Users size={15} /> Team Brief <span className="normal-case font-normal text-muted-foreground">· for Team Leaders</span></h3>
              <button onClick={generateNarrative} disabled={aiBusy || !!signedOff || isHistoricalDate} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-semibold disabled:opacity-50">
                <RefreshCw size={13} className={aiBusy ? "animate-spin" : ""} /> {aiBusy ? "Generating…" : (dailyNote.trim() ? "Regenerate draft" : "Generate draft")}
              </button>
            </div>
            {signedOff && reviewDate !== isoToday() && (
              <div className="mb-3 text-[11px] text-muted-foreground bg-muted/40 rounded px-2 py-1">Viewing the signed-off brief for {prettyDay(reviewDate)} — read only.</div>
            )}
            {!signedOff && isHistoricalDate && (
              <div className="mb-3 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">No signed record exists for this date. Historical dates cannot be backdated; select today to record a new review.</div>
            )}
            {!materialChange && !signedOff && (
              <p className="text-xs text-muted-foreground bg-muted/40 rounded-lg p-2.5 mb-2">No material change today — Team Leaders will see "No new governance priorities today. Continue with existing actions." You can still record a brief below.</p>
            )}
            {!dailyNote.trim() && !signedOff && !aiBusy && (
              <p className="text-xs text-muted-foreground bg-primary/5 border border-primary/20 rounded-lg p-2.5 mb-2">Review the signals and save your decisions first — then press <span className="font-semibold text-primary">Generate draft</span> to draft the Team Brief. Check it before publishing.</p>
            )}
            <textarea ref={noteRef} value={dailyNote} onChange={(e) => setDailyNote(e.target.value)} disabled={!!signedOff || isHistoricalDate}
              className="w-full h-64 p-4 border-2 border-border rounded-lg bg-background text-sm leading-7 disabled:opacity-70"
              placeholder={aiBusy ? "Drafting today's team brief…" : "Today's priorities, emerging concerns and immediate actions for Team Leaders — grounded in the signals and actions above."} />

            {signedOff ? (
              <div className="mt-4 p-4 rounded-lg bg-emerald-500/10 border border-emerald-500/30">
                <div className="flex items-center gap-2 text-emerald-700"><CheckCircle2 size={18} /><span className="font-semibold">Team Brief published</span></div>
                <p className="text-sm text-muted-foreground mt-1">Signed by: {signedOff.by} · {signedOff.at}</p>
                <p className="text-[11px] text-muted-foreground mt-1">This signed brief and its updates remain available in history.</p>
                {!isHistoricalDate && (
                  <div className="mt-3 flex items-center gap-2 flex-wrap">
                    {/* Signing locks the record, not the RM's ability to respond. This re-enables the
                        decision panel for outstanding signals without reopening the signed brief. */}
                    <button onClick={() => { setPostSignoffReview(true); setTimeout(() => decisionsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 60); }}
                      className="text-xs font-semibold text-white bg-primary rounded px-3 py-1.5 hover:bg-primary/90">Review outstanding signals</button>
                    {signedLogId && (
                      <button onClick={() => setAddendumOpen(true)} className="text-xs font-medium text-primary border border-primary/40 rounded px-3 py-1.5 hover:bg-primary/10">+ Add signed update</button>
                    )}
                    <span className="text-[11px] text-muted-foreground">Decide signals that arrived or fell due after publication — the published brief is never reopened; attest them with a signed update.</span>
                  </div>
                )}
                {postSignoffReview && (
                  <p className="text-[11px] text-amber-700 mt-2">Post-publication review is open above. Record your decisions, then add a signed update to attest them.</p>
                )}
              </div>
            ) : (
              <>
                {/* RM Daily Oversight redesign, 8 Dec 2026 (item 10): the text box above is already
                    editable, so a separate "Edit Brief" button only duplicated what clicking into
                    the box already does — removed, and its info box merged into this confirmation
                    line instead of sitting as a second, separate notice. */}
                <p className="text-sm text-foreground mt-3 mb-2 flex items-start gap-2">
                  <Info size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
                  <span>Have you checked the brief and confirmed the instructions are accurate? You can edit it directly above before publishing — you remain accountable for the signed record.</span>
                </p>
                <div className="flex items-center gap-3 flex-wrap">
                  <button onClick={() => setShowPreview(true)} disabled={!dailyNote.trim()} className="flex items-center gap-2 px-4 py-2 border-2 border-primary/40 text-primary rounded-lg text-sm font-medium disabled:opacity-50">
                    <Search size={16} /> Preview Team Brief
                  </button>
                  <button onClick={handleSignOff} disabled={isSigningOff || !dailyNote.trim() || isHistoricalDate} className="flex items-center gap-2 px-4 py-2 bg-emerald-600 text-white rounded-lg text-sm font-semibold disabled:opacity-50">
                    <CheckCircle2 size={16} /> {isSigningOff ? "Signing…" : "Sign & publish Team Brief"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Governance Compliance now lives on its own page (see nav) to avoid overload here. */}
      </div>

      {/* Report preview before sign-off — a full, readable rendering of both narratives. */}
      {showPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setShowPreview(false)}>
          <div className="bg-card w-full max-w-3xl max-h-[88vh] overflow-y-auto rounded-xl shadow-2xl border border-border" onClick={(e) => e.stopPropagation()}>
            <div className="sticky top-0 bg-card border-b border-border px-6 py-4 flex items-center justify-between">
              <div>
                <h3 className="text-lg font-semibold text-foreground">Daily Governance Report — {house?.name || "Service"}</h3>
                <p className="text-xs text-muted-foreground">{today()} · preview before sign-off</p>
              </div>
              <button onClick={() => setShowPreview(false)} className="text-sm text-muted-foreground hover:text-foreground">Close</button>
            </div>
            <div className="px-6 py-5 space-y-6">
              <div>
                <div className="text-[11px] font-bold uppercase tracking-widest text-primary mb-2">Team Brief <span className="normal-case font-normal text-muted-foreground">(for Team Leaders)</span></div>
                <div className="text-[15px] leading-8 text-foreground whitespace-pre-wrap">{materialChange ? (dailyNote || "—") : "No new governance priorities today. Continue with existing actions."}</div>
              </div>
            </div>
            <div className="sticky bottom-0 bg-card border-t border-border px-6 py-4 flex justify-end gap-3">
              <button onClick={() => setShowPreview(false)} className="px-4 py-2 rounded-lg border-2 border-border text-sm">Keep editing</button>
              <button onClick={() => { setShowPreview(false); handleSignOff(); }} disabled={isSigningOff || !dailyNote.trim()} className="px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-semibold disabled:opacity-50 flex items-center gap-2">
                <CheckCircle2 size={16} /> Sign & publish Team Brief
              </button>
            </div>
          </div>
        </div>
      )}

      {addendumOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => !addendumSaving && setAddendumOpen(false)}>
          <div className="bg-card border border-border rounded-xl shadow-2xl w-full max-w-lg p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-semibold text-lg">Add signed update</h3>
            <p className="text-sm text-muted-foreground mt-1">The published brief is not reopened. Record any late decision through the signal queue first, then sign this update describing what changed.</p>
            <label className="block text-sm font-medium mt-4 mb-1">What has changed since publication?</label>
            <textarea value={addendumReason} onChange={(e) => setAddendumReason(e.target.value)} className="w-full min-h-28 px-3 py-2 bg-input-background border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary resize-y" placeholder="e.g. A high-severity medication signal was recorded at 18:40 after the day was signed; reviewed and a same-day action allocated." />
            <div className="flex justify-end gap-2 mt-4">
              <button onClick={() => setAddendumOpen(false)} disabled={addendumSaving} className="px-4 py-2 border border-border rounded-lg text-sm">Cancel</button>
              <button onClick={submitAddendum} disabled={addendumSaving} className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-semibold disabled:opacity-50">{addendumSaving ? "Signing…" : "Sign & publish update"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


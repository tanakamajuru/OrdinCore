import { workTypes, taskTitle, nextCheck } from "./serviceCheckV3";
import { context, names, groups, prompts, returns, wording, isDue, loadPages } from "./reviewV3";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Gavel, Plus, CheckCircle2, Clock, AlertTriangle, Eye, ArrowRight } from "lucide-react";
import { toast } from "sonner";
import apiClient from "@/services/apiClient";
import { useGovernanceRefresh } from "@/hooks/useGovernanceRefresh";
import { useConfirmDialog } from "@/hooks/useConfirmDialog";

const isoDay = (d: any) => { try { return d ? new Date(d).toISOString().slice(0, 10) : ""; } catch { return ""; } };

const DECISIONS = ["Create Action", "Monitor", "Escalate", "Close"] as const;
// The Registered Manager sets the governance severity when triaging a signal (frontline staff
// capture without rating). A routine progress review has no adverse severity.
const SEVERITIES = ["Low", "Moderate", "High", "Critical"] as const;
const isSeverity = (v: any) => (SEVERITIES as readonly string[]).includes(String(v));

/**
 * Daily Governance decision builder.
 *
 * Refinement rule: this screen decides ONLY the selected house/date's live signals.
 * Patterns remain in the existing pattern/pipeline architecture and are deliberately not
 * surfaced here. A signal leaves this picker once actioned, escalated, linked or closed.
 * A monitored signal returns only when its recorded review date is due/overdue.
 */
export function GovernanceDecisions({
  houseId,
  reviewDate,
  readOnly = false,
  postSignoff = false,
  onChanged,
  onQueueCount,
  onDecidedTodayCount,
  focusPulseId,
}: {
  houseId?: string;
  reviewDate: string;
  readOnly?: boolean;
  /** Post-sign-off review mode: the day IS signed, but the RM is deciding outstanding signals that
   *  arrived/are due after sign-off. Decisions are recorded without reopening the signed Team Brief. */
  postSignoff?: boolean;
  /** Refresh the parent summary after a canonical downstream record is committed. */
  onChanged?: () => void | Promise<void>;
  /** RM Daily Oversight redesign, 8 Dec 2026 (item 3): lets the parent's stepper show the
   *  "awaiting / due for review" count without duplicating the signal fetch up there. */
  onQueueCount?: (n: number) => void;
  /** How many decisions were actually recorded on reviewDate — lets the parent's stepper tell
   *  "decided everything due today" apart from "nothing was ever due today" (14 Dec 2026). */
  onDecidedTodayCount?: (n: number) => void;
  focusPulseId?: string | null;
}) {
  const navigate = useNavigate();
  const { confirm, ConfirmModal } = useConfirmDialog();
  const [owners, setOwners] = useState<any[]>([]);
  const [signals, setSignals] = useState<any[]>([]);
  const [dayList, setDayList] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [reopeningId, setReopeningId] = useState<string | null>(null);
  const emptyReview = {
    what: "",
    decision: "" as string, // no preselected decision — the RM chooses "What should happen now?"
    owner_id: "",
    due_at: "",
    source: "",
    severity: "",
    intended_outcome: "",
    review_requirement: "EFFECTIVENESS_REQUIRED" as "COMPLETION_ONLY" | "EFFECTIVENESS_REQUIRED",
    rationale: "",
    observation: "",
    evidence_reference: "",
    trigger: "",          // Monitor: "When should action be taken sooner?"
    change_outcome: "",   // Returning review: "How has the concern changed?"
    immediate_action: "", // Escalate: "What immediate action is already in place?"
    effectiveness_due_at: "", // Create Action (effectiveness-required): "When will effectiveness be reviewed?"
  };
  const [form,setForm]=useState(emptyReview);
  const [filterGroup,setFilterGroup]=useState("");
  const [queueError,setQueueError]=useState(false);
  const requestNo=useRef(0);
  const CHANGE_OUTCOMES = ["Improved", "Unchanged", "Worsened", "Not enough evidence"] as const;
  const [srcOpen, setSrcOpen] = useState(false);
  // Latest governance decision per source signal — used to show the previous monitoring decision
  // (what was watched, rationale, intended outcome, owner, review due) when a monitoring review
  // returns, and to assemble the closed-signal decision history.
  const [latestByPulse, setLatestByPulse] = useState<Record<string, any>>({});
  const [allDecisions, setAllDecisions] = useState<any[]>([]);
  // Date range for picking signals (defaults to the selected review date; the RM can widen it).
  const [fromDate, setFromDate] = useState(reviewDate);
  const [toDate, setToDate] = useState(reviewDate);
  const [actionedSignals, setActionedSignals] = useState<any[]>([]);
  // Allocate a task to a person for this service — available even when there are no new signals.
  const [taskForm, setTaskForm] = useState({ what: "", rationale: "", intended_outcome: "", owner_id: "", due_at: "", review_requirement: "EFFECTIVENESS_REQUIRED" as "COMPLETION_ONLY" | "EFFECTIVENESS_REQUIRED" });
  const [taskBusy, setTaskBusy] = useState(false);
  // The separate service-task form is secondary to the signal workflow, so it stays collapsed and
  // opens only on request — Create Action on a signal already assigns that signal's work.
  const [taskOpen, setTaskOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Decision-history filters (user-requested, 6 Nov 2026) — narrow the full history by decision
  // type/status and by when the decision was recorded, independent of the signal-picking range above.
  const [historyType, setHistoryType] = useState<string>("All");
  const [historyFrom, setHistoryFrom] = useState("");
  const [historyTo, setHistoryTo] = useState("");
  // Scope decision history to the currently selected signal (set automatically on a guided
  // deep-link, below) so the RM reviewing one monitored signal sees ITS history by default, not
  // every other signal's decisions for the service mixed in underneath it.
  const [historyPulseOnly, setHistoryPulseOnly] = useState(false);
  const HISTORY_TYPES = ["All", "Monitoring", "Closed", "Open", "In Progress", "Completed", "Superseded"] as const;
  // Queue tab — New signals vs Monitoring due, so monitored signals returning for review are a
  // visible group of their own (Daily Oversight layout), not buried in a single dropdown.
  const [queueTab, setQueueTab] = useState<"new" | "due" | "decided">("new");
  const decidedRef = useRef<HTMLDivElement>(null);
  const idemKey = useRef<string | null>(null);

  // Keep the range anchored to the selected review date when it changes.
  useEffect(() => { setFromDate(reviewDate); setToDate(reviewDate); }, [reviewDate]);

  const fmtWhen = (dt: any) => {
    try {
      return dt ? new Date(dt).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
    } catch { return ""; }
  };

  const sourceLabel = () => {
    if (!form.source) return "Choose the signal this decision relates to";
    const sid = form.source.replace("signal:", "");
    const s = signals.find((x: any) => x.id === sid);
    if (!s) return "Signal";
    const person = s.related_person ? `${s.related_person} · ` : "";
    return `${person}${(s.description || "Signal").slice(0, 80)}`;
  };

  const loadOwners = async () => {
    try {
      const r: any = await apiClient.get("/users/directory");
      const list = r.data?.data || r.data || [];
      setOwners((Array.isArray(list) ? list : list.users || []).filter((u: any) =>
        ["TEAM_LEADER", "REGISTERED_MANAGER", "DIRECTOR"].includes(String(u.role || "").toUpperCase())
      ));
    } catch { setOwners([]); }
  };

  const loadDecisions = async () => {
    if (!houseId) return;
    try {
      const d = await apiClient.get(`/governance-decisions?date=${reviewDate}&house_id=${houseId}`);
      setDayList(d.data?.data?.decisions || []);
    } catch { /* non-blocking */ }
  };

  const loadSignals = async () => {
    const seq=++requestNo.current;
    if (!houseId) { setSignals([]); return; }
    try {
      const [all, allDecisionsRes] = await Promise.all([
        loadPages(page=>apiClient.get(`/pulses?house_id=${houseId}&limit=500&page=${page}`)),
        apiClient.get(`/governance-decisions?house_id=${houseId}`),
      ]);
      if(seq!==requestNo.current) return;
      const decisions = allDecisionsRes.data?.data?.decisions;
      if(!Array.isArray(decisions)) throw new Error("Decision history unavailable");
      setQueueError(false);
      // Latest governance decision per source signal. The list is returned newest first.
      const latestByPulse = new Map<string, any>();
      for (const d of decisions) {
        if (d.pulse_entry_id && !latestByPulse.has(d.pulse_entry_id)) latestByPulse.set(d.pulse_entry_id, d);
      }
      setLatestByPulse(Object.fromEntries(latestByPulse));
      setAllDecisions(decisions);

      const selectedEnd = new Date(`${toDate}T23:59:59`);
      const inRange = (s: any) => {
        const d = isoDay(s.entry_date || s.created_at);
        if (fromDate && d < fromDate) return false;
        if (toDate && d > toDate) return false;
        return true;
      };
      // Signals still awaiting a decision. UNDECIDED ('New') signals are ALWAYS shown regardless of
      // the date range — the daily sign-off gate blocks on every unreviewed signal for the house
      // (any date), so the RM must be able to see and clear the whole backlog here, not just the
      // selected day's. The date range still scopes Monitoring-review-due items and the historical
      // "actioned" list below.
      const visible = all.filter((s: any) => {
        const status = String(s.review_status || "New");
        if (status === "New" || status === "") return true;
        // Monitoring returns when the latest Monitor decision's review date is due/overdue. The
        // monitored signal's ORIGINAL entry_date is weeks old, so it will never fall in the
        // selected day's range — the review being due is what makes it actionable, not the signal's
        // age. So judge it by the review due date, never by inRange, or a due "Review monitored
        // concern" opens a screen that doesn't contain the concern (field report).
        if (status === "Monitoring") {
          const latest = latestByPulse.get(s.id);
          return isDue(latest,selectedEnd);
        }
        return false;
      });
      // Signals in the same range that have already been actioned — shown read-only as evidence.
      const decidedIds = new Set(visible.map((s: any) => s.id));
      const actioned = all.filter((s: any) => {
        if (!inRange(s) || decidedIds.has(s.id)) return false;
        const status = String(s.review_status || "New");
        return latestByPulse.has(s.id) || ["Reviewed", "Linked", "Closed", "Monitoring"].includes(status);
      });

      visible.sort((a: any, b: any) => new Date(b.created_at || b.entry_date || 0).getTime() - new Date(a.created_at || a.entry_date || 0).getTime());
      actioned.sort((a: any, b: any) => new Date(b.created_at || b.entry_date || 0).getTime() - new Date(a.created_at || a.entry_date || 0).getTime());
      setSignals(visible);
      setActionedSignals(actioned);

      // Avoid leaving a stale source selected after it has been actioned/closed/escalated.
      if (form.source) {
        const selectedId = form.source.replace("signal:", "");
        if (!visible.some((s: any) => s.id === selectedId)) setForm((f) => ({ ...f, source: "" }));
      }
    } catch {
      if(seq===requestNo.current) setQueueError(true);
    }
  };

  useEffect(() => {
    setFilterGroup(""); setSignals([]); setActionedSignals([]); setQueueError(false);
    setForm(emptyReview); idemKey.current=null;
    return ()=>{requestNo.current++};
  },[houseId,reviewDate]);
  useEffect(() => { loadOwners(); }, []);
  useEffect(() => {
    loadDecisions();
    loadSignals();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [houseId, reviewDate, fromDate, toDate]);

  // Bug fix (confirmed live, 23-24 Oct 2026, user-reported -- clinical safety): a decision recorded
  // for one resident was saved against a DIFFERENT resident's signal. Root cause: this refresh
  // fires on every `governance.case.updated` broadcast -- which is company-wide, so ANY decision
  // recorded anywhere (a different house, a different RM/TL entirely) re-sorts the signal list the
  // moment it lands, visually reshuffling rows ("the screen keeps jumping"). The actual submit is
  // id-bound (form.source), so this never corrupts a decision already in flight -- the danger is a
  // human one: the list reorders between glancing at a name and clicking its row, or between
  // composing a note and hitting Save, so the row now under the cursor/below the context box
  // belongs to someone else. Freeze this refresh entirely once a signal is selected into the form
  // (the whole reason to look at live data disappears once committed to one record) and resume it
  // only after the decision is submitted or the selection is cleared.
  useGovernanceRefresh(() => {
    if (!houseId || form.source) return;
    void Promise.all([loadDecisions(), loadSignals()]);
  });

  // Auto-open the signal picker once a service's signals have loaded, so choosing the house
  // drops the RM straight into picking which signal to decide on (no extra click). Only when
  // there are signals to pick and the day isn't already signed off.
  useEffect(() => {
    if (!readOnly && houseId && signals.length > 0) setSrcOpen(true);
    else setSrcOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [houseId, signals.length, readOnly]);

  // Guided Work deep-link: select the exact canonical signal when pulseId is supplied.
  useEffect(() => {
    if (!focusPulseId || readOnly) return;
    const target = signals.find((s:any) => s.id === focusPulseId);
    if (!target) return;
    setQueueTab(target.review_status==="Monitoring"?"due":"new");
    setFilterGroup("");
    if(form.source===`signal:${target.id}`) return;
    idemKey.current=null;
    setForm(() => ({ ...emptyReview, source:`signal:${target.id}`, severity:isSeverity(target.severity) ? String(target.severity) : "" }));
    setSrcOpen(false);
    // 2 Dec 2026 field report ("not coming with all the related and correct info"): the decision
    // history accordion below defaults to collapsed, and even opened it mixes in every other
    // signal's decisions for the service -- so an RM landing here specifically to review ONE
    // monitored signal's history saw what looked like a blank/irrelevant section. Arriving via this
    // deep link means reviewing exactly that signal's own history, so open it pre-scoped to it.
    setHistoryOpen(true);
    setHistoryPulseOnly(true);
    setHistoryType("All");
  }, [focusPulseId, signals, readOnly]);

  const [existingEscalation, setExistingEscalation] = useState<any>(null);

  const record = async () => {
    if (readOnly) return;
    if (!houseId) { toast.error("Choose the service first."); return; }
    if (queueError || !selectedSignal || selectedSignal.house_id!==houseId) { toast.error("Reload this service before saving."); return; }
    if (!form.source) { toast.error("Choose the signal this decision relates to."); return; }
    // The monitoring-return factual update is required on every returning review (any decision
    // branch) — not shown/required on an initial review, which has no prior state to update on.
    if (returningReview && !form.observation.trim()) {
      toast.error("Record what has changed, including any action already taken.");
      return;
    }
    if (returningReview && !form.change_outcome) { toast.error("Record how the situation has changed."); return; }
    if (!progressReview && !form.severity) { toast.error("Set the current severity — Registered Manager triage is required."); return; }
    if (!form.decision) { toast.error("Choose what should happen now."); return; }
    if (!form.rationale.trim()) { toast.error("Record your assessment, and why this response is appropriate."); return; }
    // The branch's primary description (what is watched / needs doing / response needed) maps to
    // what_is_happening. Close has no such field — use the signal's own description.
    const branchWhat = form.decision === "Close"
      ? (String(selectedSignal?.description || "").trim().slice(0, 255) || "Close signal")
      : form.what.trim();
    if (form.decision !== "Close" && !branchWhat) {
      toast.error(form.decision === "Monitor" ? "Describe what staff should observe and record." : form.decision === "Escalate" ? "Describe the decision or support needed from the recipient." : "Describe what needs doing.");
      return;
    }
    if ((form.decision === "Create Action" || form.decision === "Monitor") && !form.owner_id) { toast.error(form.decision === "Monitor" ? "Choose who will monitor it." : "Choose who to assign the action to."); return; }
    if ((form.decision === "Monitor" || form.decision === "Create Action") && !form.due_at) { toast.error(form.decision === "Monitor" ? "Set the next review date." : "Set the action deadline."); return; }
    if (form.decision === "Monitor" && form.due_at <= new Date().toISOString().slice(0, 10)) { toast.error("Choose a future monitoring review date."); return; }
    if (form.decision === "Monitor" && !form.trigger.trim()) { toast.error("Record what change requires earlier action."); return; }
    if (form.decision === "Create Action" && form.review_requirement === "EFFECTIVENESS_REQUIRED" && !form.intended_outcome.trim()) {
      toast.error("Record the result this action should achieve.");
      return;
    }
    if (form.decision === "Create Action" && form.review_requirement === "EFFECTIVENESS_REQUIRED" && !form.effectiveness_due_at) {
      toast.error("Set when effectiveness will be reviewed.");
      return;
    }

    setBusy(true);
    if (!idemKey.current) idemKey.current = (crypto?.randomUUID?.() || String(Date.now() + Math.random()));
    try {
      const sid = form.source.replace("signal:", "");
      await apiClient.post("/governance-decisions", {
        house_id: houseId,
        pulse_entry_id: sid,
        what_is_happening: branchWhat,
        decision: form.decision,
        decision_rationale: form.rationale.trim(),
        severity: progressReview?undefined:form.severity,
        owner_id: form.owner_id || null,
        due_at: form.due_at || null,
        action_description: branchWhat,
        intended_outcome: form.intended_outcome.trim() || null,
        monitoring_observation: form.observation.trim() || null,
        evidence_reference: form.evidence_reference.trim() || null,
        monitoring_trigger: form.decision === "Monitor" ? (form.trigger.trim() || null) : null,
        change_outcome: returningReview ? (form.change_outcome || null) : null,
        immediate_action: form.decision === "Escalate" ? (form.immediate_action.trim() || null) : null,
        review_requirement: form.decision === "Create Action" ? form.review_requirement : undefined,
        effectiveness_due_at: (form.decision === "Create Action" && form.review_requirement === "EFFECTIVENESS_REQUIRED") ? (form.effectiveness_due_at || null) : null,
        idempotency_key: idemKey.current,
        // 20 Nov 2026 developer brief ("Signal monitoring and urgent RM review"): the rm_attention_at
        // this form had loaded for the prior active Monitor row — lets the backend detect a newer
        // urgent update that arrived after this review was opened, rather than silently dropping it.
        rm_attention_seen_at: returningReview ? (latestByPulse[selectedSignal.id]?.rm_attention_at || null) : undefined,
      });
      if (form.decision === "Create Action") {
        const ownerObj = owners.find((u: any) => u.id === form.owner_id);
        const ownerName = ownerObj ? (ownerObj.name || `${ownerObj.first_name || ""} ${ownerObj.last_name || ""}`.trim()) : "the owner";
        const dueLabel = form.due_at ? new Date(form.due_at).toLocaleDateString("en-GB") : "the due date";
        toast.success(`Decision recorded and linked action assigned to ${ownerName}, due ${dueLabel}.`);
      } else {
        toast.success("Decision recorded");
      }
      setForm({ what: "", decision: "", owner_id: "", due_at: "", source: "", severity: "", intended_outcome: "", review_requirement: "EFFECTIVENESS_REQUIRED", rationale: "", observation: "", evidence_reference: "", trigger: "", change_outcome: "", immediate_action: "", effectiveness_due_at: "" });
      idemKey.current = null;
      await Promise.all([loadDecisions(), loadSignals()]);
      await onChanged?.();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Failed to record decision");
    } finally { setBusy(false); }
  };

  // Allocate a governance task for this service to a person — a service-level decision that
  // creates an assigned action even when there is no specific signal to decide on.
  const [kind,setKind]=useState("");
  const [period,setPeriod]=useState("");
  const [months,setMonths]=useState(0);
  const [effDate,setEffDate]=useState("");
  const taskKey=useRef<{body:string;key:string}|null>(null);
  const sending=useRef(false);
  const clearTask=()=>{
    setTaskForm({what:"",rationale:"",intended_outcome:"",owner_id:"",due_at:"",review_requirement:"EFFECTIVENESS_REQUIRED"});
    setKind("");setPeriod("");setMonths(0);setEffDate("");taskKey.current=null;
  };
  useEffect(()=>{clearTask();setTaskOpen(false)},[houseId,reviewDate]);
  const suggested=nextCheck(taskForm.due_at,months);
  const allocateTask = async () => {
    if(sending.current) return;
    if (readOnly) return;
    if (!houseId) { toast.error("Choose the service first."); return; }
    if (!taskForm.what.trim()) { toast.error("Describe the task to allocate."); return; }
    if (!taskForm.rationale.trim()) { toast.error("Record why this governance task is required."); return; }
    if (taskForm.review_requirement === "EFFECTIVENESS_REQUIRED" && !taskForm.intended_outcome.trim()) { toast.error("Record the intended outcome so effectiveness can later be judged."); return; }
    if (!taskForm.owner_id) { toast.error("Choose who to allocate the task to."); return; }
    if (!taskForm.due_at) { toast.error("Set a due date for this governance task."); return; }
    const effective=taskForm.review_requirement==="EFFECTIVENESS_REQUIRED";
    if(effective && (!effDate || effDate<taskForm.due_at)){
      toast.error("Set an effectiveness review date on or after the action deadline.");return;
    }
    sending.current=true;
    setTaskBusy(true);
    try {
      const title=taskTitle(kind,period,taskForm.what);
      const payload={
        house_id:houseId,what_is_happening:title,decision:"Create Action",
        decision_rationale:taskForm.rationale.trim(),owner_id:taskForm.owner_id,due_at:taskForm.due_at,
        action_description:title,intended_outcome:effective?taskForm.intended_outcome.trim():null,
        review_requirement:taskForm.review_requirement,effectiveness_due_at:effective?effDate:null,
      };
      const body=JSON.stringify(payload);
      if(!taskKey.current || taskKey.current.body!==body)
        taskKey.current={body,key:crypto.randomUUID()};
      await apiClient.post("/governance-decisions",{...payload,idempotency_key:taskKey.current.key});
      toast.success("Separate service task created and assigned.");
      clearTask();
      setTaskOpen(false);
      await Promise.all([loadDecisions(), loadSignals()]);
      await onChanged?.();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Failed to allocate task");
    } finally { sending.current=false; setTaskBusy(false); }
  };

  // Correct a mistaken decision made earlier today (e.g. the wrong findings/reason pasted onto
  // the wrong signal) before it carries forward into a signed Daily Oversight record. This does
  // NOT edit or delete the original decision — it's permanent audit history — it returns the
  // signal to today's undecided queue so a fresh, correct decision can be recorded on it.
  const reopenDecision = async (d: any) => {
    if (readOnly || !d.pulse_entry_id) return;
    const reason = await confirm({
      title: `Reopen "${d.what_is_happening?.slice(0, 80) || "this decision"}"?`,
      message: `This signal will return to today's undecided queue so you can record the correct decision. The original decision stays as audit history.`,
      requireReason: true,
      reasonPlaceholder: 'Briefly record why (e.g. "Findings were recorded against the wrong signal")',
      confirmLabel: "Reopen",
    });
    if (reason === null) return;
    if (!reason.trim()) {
      toast.error("Record a reason to reopen.");
      return;
    }
    setReopeningId(d.id);
    try {
      await apiClient.post("/governance-decisions", {
        house_id: houseId,
        pulse_entry_id: d.pulse_entry_id,
        what_is_happening: d.what_is_happening,
        decision: "Reopen",
        decision_rationale: reason.trim(),
        severity: isSeverity(d.signal_severity)?d.signal_severity:undefined,
        idempotency_key: (crypto?.randomUUID?.() || String(Date.now() + Math.random())),
      });
      toast.success("Reopened — the signal is back in today's undecided queue.");
      await Promise.all([loadDecisions(), loadSignals()]);
      await onChanged?.();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Failed to reopen this decision");
    } finally { setReopeningId(null); }
  };

  const StatusPill = ({ s }: { s: string }) => {
    const map: Record<string, { c: string; Icon: any }> = {
      Completed: { c: "bg-emerald-100 text-emerald-700", Icon: CheckCircle2 },
      "In progress": { c: "bg-blue-100 text-blue-700", Icon: Clock },
      Overdue: { c: "bg-red-100 text-red-700", Icon: AlertTriangle },
      Monitoring: { c: "bg-amber-100 text-amber-700", Icon: Eye },
    };
    const m = map[s] || { c: "bg-muted text-muted-foreground", Icon: ArrowRight };
    return <span className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded ${m.c}`}><m.Icon size={11} />{s}</span>;
  };

  const selectedSignal = useMemo(() => signals.find((s: any) => `signal:${s.id}` === form.source), [signals, form.source]);
  // A returning monitoring review (the selected signal is in the Monitoring state) vs a first review.
  const returningReview = !!selectedSignal && String(selectedSignal.review_status) === "Monitoring";
  // Full decision history for this service — preserved and reviewable even after the signal has
  // left the live queue (brief: "Decision history / Closed signals"). Bug fix (6 Nov 2026,
  // user-reported): this used to filter to Close/Close Signal only, so Monitor, Create Action,
  // Escalate and every other decision type silently never appeared here at all, even though the
  // section is the user's only way to see what was decided on a past signal.
  const closedHistory = useMemo(
    () => [...allDecisions].sort((a: any, b: any) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()),
    [allDecisions]
  );
  // Filtered view — by decision status (Monitoring/Closed/etc.) and by the date the decision was
  // recorded. "Closed" also catches the Close/Close Signal decisions whose status is 'Open' pre-fix
  // data, so it's matched on decision as well as decision_status for safety.
  const filteredHistory = useMemo(() => {
    return closedHistory.filter((d: any) => {
      if (historyPulseOnly && selectedSignal && d.pulse_entry_id !== selectedSignal.id) return false;
      if (historyType !== "All") {
        const status = String(d.decision_status || "");
        const isClosedDecision = ["Close", "Close Signal"].includes(d.decision);
        const matches = historyType === "Closed" ? (status === "Closed" || isClosedDecision) : status === historyType;
        if (!matches) return false;
      }
      const day = (d.created_at || "").slice(0, 10);
      if (historyFrom || historyTo) {
        if (historyFrom && day < historyFrom) return false;
        if (historyTo && day > historyTo) return false;
      } else {
        // No explicit range chosen — default to the last 7 days rather than the whole
        // history, so this doesn't open into a very long list. Use the From/To fields
        // above to look further back.
        const sevenDaysAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
        if (day < sevenDaysAgo) return false;
      }
      return true;
    });
  }, [closedHistory, historyType, historyFrom, historyTo, historyPulseOnly, selectedSignal]);

  // Existing-escalation check (brief: "find linked open escalations by stable source
  // relationships... if one exists, prominently offer View/update existing escalation" — the
  // POST already dedupes the same way server-side, this is the heads-up before the RM fills in
  // a new form). Checked whenever the selected signal changes, not just when Escalate is chosen,
  // so it's visible before the RM commits to writing an escalation request from scratch.
  //
  // BUG FIX (4 Nov 2026, live crash — "Cannot access 'Re' before initialization" on Daily
  // Oversight): this effect originally sat above `selectedSignal`'s own declaration (a useMemo
  // further down this component), referencing it in its dependency array before the TDZ let it
  // exist. Dev mode tolerated it; the production minifier did not. Moved below the declaration.
  useEffect(() => {
    let cancelled = false;
    setExistingEscalation(null);
    if (!selectedSignal?.id) return;
    apiClient.get(`/escalations/open-for-source?pulse_entry_id=${selectedSignal.id}`)
      .then((r: any) => { if (!cancelled) setExistingEscalation(r?.data?.data ?? null); })
      .catch(() => { if (!cancelled) setExistingEscalation(null); });
    return () => { cancelled = true; };
  }, [selectedSignal?.id]);
  // New (undecided) signals vs monitoring reviews that are due/overdue — the two queue tabs.
  const newSignals = useMemo(() => signals.filter((s: any) => { const st = String(s.review_status || "New"); return st === "New" || st === ""; }), [signals]);
  const dueSignals = useMemo(() => signals.filter((s: any) => String(s.review_status) === "Monitoring"), [signals]);

  // Bug fix (confirmed live, 23 Oct 2026, user-reported): the monitoring owner's (usually a TL)
  // recorded observations never reached this screen at all -- the "Previous monitoring decision"
  // box below only ever showed the ORIGINAL Monitor decision's own evidence field, never the
  // ongoing notes written via SignalDetail.tsx's "Record monitoring update" (signal_monitoring_
  // updates, already fetched there via GET /pulses/:id/monitoring-history). The RM had no way to
  // see what the TL actually observed without separately opening the signal's own page.
  const [monitoringUpdates, setMonitoringUpdates] = useState<any[]>([]);
  useEffect(() => {
    if (!returningReview || !selectedSignal) { setMonitoringUpdates([]); return; }
    let cancelled = false;
    apiClient.get(`/pulses/${selectedSignal.id}/monitoring-history`)
      .then((r: any) => { if (!cancelled) setMonitoringUpdates(r.data?.data || []); })
      .catch(() => { if (!cancelled) setMonitoringUpdates([]); });
    return () => { cancelled = true; };
  }, [returningReview, selectedSignal?.id]);
  const groupOf=(s:any)=>context(s,!!latestByPulse[s.id]?.rm_attention);
  const reviewGroup=selectedSignal?groupOf(selectedSignal):"B";
  const progressReview=reviewGroup==="E" && form.decision!=="Escalate" && !!selectedSignal?.governance_domain
    && (!selectedSignal.signal_label || selectedSignal.signal_label===selectedSignal.governance_domain);
  const currentTab=queueTab==="due"?dueSignals:newSignals;
  const urgentCount=signals.filter(s=>groupOf(s)==="A").length;
  const tabSignals=currentTab.filter(s=>!filterGroup || groupOf(s)===filterGroup || groupOf(s)==="A")
    .sort((a,b)=>Number(groupOf(b)==="A")-Number(groupOf(a)==="A"));
  // Land on the tab that actually has work: if there are no new signals but monitoring is due,
  // open the Monitoring due tab (and vice-versa) so the RM is not shown an empty list.
  useEffect(() => {
    if (queueTab === "new" && newSignals.length === 0 && dueSignals.length > 0) setQueueTab("due");
    else if (queueTab === "due" && dueSignals.length === 0 && newSignals.length > 0) setQueueTab("new");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newSignals.length, dueSignals.length]);
  useEffect(() => { onQueueCount?.(signals.length); }, [signals.length, onQueueCount]);
  useEffect(() => {
    const n = closedHistory.filter((d: any) => (d.created_at || "").slice(0, 10) === reviewDate).length;
    onDecidedTodayCount?.(n);
  }, [closedHistory, reviewDate, onDecidedTodayCount]);
  const eligibleOwners = owners.filter((u: any) => {
    const role = String(u.role || "").toUpperCase();
    if (form.decision === "Escalate") return ["REGISTERED_MANAGER", "DIRECTOR"].includes(role);
    if (form.decision === "Monitor") return ["TEAM_LEADER", "REGISTERED_MANAGER"].includes(role);
    return true;
  });

  return (
    <div className="bg-card border border-border rounded-xl p-5">
      {ConfirmModal}
      <div className="flex items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-2">
          <Gavel size={18} className="text-primary" />
          <h2 className="text-sm font-semibold uppercase tracking-wide text-primary">Review signal and record decision</h2>
        </div>
        <span className="text-xs font-bold text-emerald-600">{signals.length} signal{signals.length === 1 ? "" : "s"} awaiting / due for review</span>
      </div>

      {queueError && <div role="alert" className="bg-red-100 p-3 text-red-900">
        Queue incomplete. Reload before reviewing or signing off.
        <button type="button" className="underline ml-2" onClick={()=>void loadSignals()}>Retry</button>
      </div>}
      {urgentCount>0 && <div role="status" className="bg-red-50 p-2 text-red-900">
        Urgent review across both tabs · {urgentCount}
        <button type="button" className="underline ml-2" onClick={()=>{setFilterGroup("A");setQueueTab("new")}}>New ({newSignals.filter(s=>groupOf(s)==="A").length})</button>
        <button type="button" className="underline ml-2" onClick={()=>{setFilterGroup("A");setQueueTab("due")}}>Monitoring ({dueSignals.filter(s=>groupOf(s)==="A").length})</button>
      </div>}
      {/* Signals already actioned in this house + range — read-only evidence (marked ACTIONED). */}
      {actionedSignals.length > 0 && (
        <div className="mb-4 rounded-lg border border-border bg-muted/20 p-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground mb-2">Actioned in this range ({actionedSignals.length})</div>
          <div className="space-y-2">
            {actionedSignals.slice(0, 8).map((s: any) => (
              <div key={s.id} className="flex items-start justify-between gap-3 text-sm border-b border-border/50 last:border-0 pb-2 last:pb-0">
                <div className="min-w-0">
                  <div className="text-foreground">{s.related_person ? `${s.related_person} · ` : ""}{s.description || s.governance_domain || s.signal_type || "Signal"}</div>
                  <div className="text-[11px] text-muted-foreground mt-0.5">
                    {s.reviewed_by_name ? `Reviewed by ${s.reviewed_by_name}` : "No reviewer recorded"}
                    {s.reviewed_at ? ` · ${new Date(s.reviewed_at).toLocaleDateString("en-GB")}` : ""}
                  </div>
                </div>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-success/10 text-success shrink-0">ACTIONED</span>
              </div>
            ))}
          </div>
        </div>
      )}


      {postSignoff && !readOnly && (
        <div className="text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-lg p-3 mb-3">
          <span className="font-semibold">Reviewing outstanding signals after sign-off.</span> The published Team Brief and its signature are unchanged. Decisions you record now are dated updates — add a <span className="font-semibold">signed addendum</span> below to attest them.
        </div>
      )}
      {readOnly ? (
        <div className="text-sm text-muted-foreground bg-muted/30 rounded-lg p-3">This governance date has already been signed off. Decisions are shown as historical evidence and cannot be changed here.</div>
      ) : queueError ? null : signals.length === 0 ? (
        <div className="text-sm text-muted-foreground bg-muted/30 rounded-lg p-3">No undecided signals or monitoring reviews are due for this service on this date.</div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[460px_1fr] gap-4">
          {/* Queue tabs — New signals vs Monitoring due, so monitored signals returning for review
              are a visible group of their own (not hidden inside one dropdown). List column:
              RM Daily Oversight redesign, 8 Dec 2026 (item 4) puts this beside the detail on a
              wide screen; on narrow screens the grid collapses to one column so the list still
              appears first, above the detail, with no separate mobile toggle needed. */}
          <div>
            <div className="flex items-center gap-1 border-b border-border mb-2">
              {([["new", `New signals (${newSignals.length})`], ["due", `Monitoring due (${dueSignals.length})`], ["decided", `Decided today (${dayList.length})`]] as const).map(([k, label]) => (
                <button key={k} type="button" onClick={() => {
                  setQueueTab(k);
                  if (k === "decided") decidedRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
                  className={`px-3 py-2 text-sm border-b-2 -mb-px transition-colors ${queueTab === k ? "border-primary text-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
                  {label}
                </button>
              ))}
            </div>
            {queueTab !== "decided" && (
            <>
            <div className="flex flex-wrap gap-1 mb-2">
              <button type="button" className="border rounded p-2 text-xs" aria-pressed={!filterGroup} onClick={()=>setFilterGroup("")}>All ({currentTab.length})</button>
              {groups.map(k=><button type="button" key={k} aria-pressed={filterGroup===k}
                className={`rounded border p-2 text-xs ${filterGroup===k?"bg-primary text-primary-foreground":""}`}
                onClick={()=>setFilterGroup(filterGroup===k?"":k)}>{k} · {names[k]} ({currentTab.filter(s=>groupOf(s)===k).length})</button>)}
            </div>
            {filterGroup && <p className="text-xs">Urgent reviews stay visible. Changing a filter leaves your selected record open.</p>}
            <label className="text-[11px] text-muted-foreground">{queueTab === "due" ? "Choose a monitoring review to complete" : "Choose the signal this decision relates to"}</label>
            <div className="mt-1 max-h-72 overflow-y-auto rounded-lg border-2 border-border bg-background divide-y divide-border/40">
              {tabSignals.length === 0 ? (
                <div className="px-3 py-3 text-sm text-muted-foreground">{filterGroup ? "No matches. Choose All to reset." : queueTab === "due" ? "No monitoring reviews are due for this service on this date." : "No new signals awaiting review."}</div>
              ) : tabSignals.map((s: any) => {
                const kind = s.governance_domain || s.signal_type || "Signal";
                const when = fmtWhen(s.created_at || s.entry_date);
                const monitoringDue = String(s.review_status) === "Monitoring";
                const isSel = form.source === `signal:${s.id}`;
                return (
                  <button key={s.id} type="button" disabled={busy} onClick={() => {
                    if(isSel) return;
                    idemKey.current=null;
                    setForm({ ...emptyReview, source: `signal:${s.id}`, severity: isSeverity(s.severity)?String(s.severity):"" });
                  }}
                    className={`w-full text-left px-3 py-2.5 hover:bg-muted ${isSel ? "bg-primary/5" : ""}`}>
                    <div className="text-[11px] text-muted-foreground mb-1.5">{monitoringDue ? "Monitoring review due · " : ""}{when}{s.related_person ? ` · ${s.related_person}` : ""} · {kind} · {names[groupOf(s)]}</div>
                    <div className="text-[11px] text-muted-foreground mb-1.5">Logged by {s.created_by_name || "Unknown"}</div>
                    {/* 9 Dec 2026 field report: the description and the immediate action ran
                        together as one paragraph, making it hard to tell a TL's recorded
                        response apart from what was actually observed. Each now stands out as
                        its own accented block (same left-border treatment as Escalation Log's
                        "Escalation Basis" / "Why is it still open?" panels), with clear air
                        between them instead of sitting flush against each other. */}
                    <label className="text-[10px] uppercase tracking-wide text-muted-foreground block mb-1">What happened</label>
                    <div className="bg-muted border-l-4 border-primary p-2.5 text-[15px] font-bold text-foreground whitespace-pre-wrap break-words">
                      {(s.description || "—").trim()}
                    </div>
                    {s.immediate_action && (
                      <div className="mt-3">
                        <label className="text-[10px] uppercase tracking-wide text-amber-700 block mb-1">Immediate action taken</label>
                        <div className="bg-amber-50 border-l-4 border-amber-400 p-2.5 text-sm text-amber-900 whitespace-pre-wrap break-words">
                          {s.immediate_action}
                        </div>
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
            </>
            )}
          </div>

          {/* Detail column — previous monitoring decision (if any) + the decision form itself. */}
          <div className="space-y-3 min-w-0">
          {!selectedSignal && (
            <div className="hidden lg:flex items-center justify-center h-full min-h-[160px] text-sm text-muted-foreground bg-muted/20 rounded-lg border border-border/60">
              Choose a signal from the list to review it here.
            </div>
          )}
          {/* Returning monitoring review — show the previous monitoring decision in full so the RM
              reviews against what was actually agreed, not just the original signal. */}
          {selectedSignal && String(selectedSignal.review_status) === "Monitoring" && latestByPulse[selectedSignal.id]?.decision === "Monitor" && (() => {
            const prev = latestByPulse[selectedSignal.id];
            return (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs">
                <div className="font-semibold text-amber-900 mb-1.5 flex items-center gap-1.5"><Eye size={13} /> Previous monitoring decision</div>
                <dl className="space-y-1 text-amber-900">
                  <div><span className="text-amber-700/80">What was being watched: </span>{prev.what_is_happening || "—"}</div>
                  {prev.decision_rationale && <div><span className="text-amber-700/80">Reason: </span>{prev.decision_rationale}</div>}
                  {prev.intended_outcome && <div><span className="text-amber-700/80">Review should establish: </span>{prev.intended_outcome}</div>}
                  <div><span className="text-amber-700/80">Monitoring owner: </span>{prev.owner_name || "—"}</div>
                  <div><span className="text-amber-700/80">Review due: </span>{fmtWhen(prev.due_at) || "—"}</div>
                  {prev.findings && <div><span className="text-amber-700/80">Findings so far: </span>{prev.findings}</div>}
                </dl>
                {monitoringUpdates.length > 0 && (
                  <div className="mt-3 pt-3 border-t border-amber-200">
                    <div className="font-semibold text-amber-900 mb-1.5">What the monitoring owner recorded</div>
                    <div className="space-y-1.5">
                      {monitoringUpdates.map((u: any) => (
                        <div key={u.id} className={`rounded p-2 ${u.urgent ? "bg-red-100 border border-red-300" : "bg-white/60"}`}>
                          {u.urgent && <div className="font-semibold text-red-700 mb-0.5">Urgent — {u.urgent_reason || "flagged for RM attention"}</div>}
                          <div className="text-amber-900">{u.note}</div>
                          <div className="text-amber-700/70 mt-0.5">{u.author_name || "Unknown"} · {fmtWhen(u.created_at)}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

          {selectedSignal && (<>
            <div className="text-xs font-semibold uppercase tracking-wide text-primary">{names[reviewGroup]} · {selectedSignal.related_person || selectedSignal.governance_domain} · {fmtWhen(selectedSignal.created_at)}</div>
            <div className="text-[11px] text-muted-foreground">Logged by {selectedSignal.created_by_name || "Unknown"}</div>

            {/* Monitoring-return factual update — required for every decision branch on a
                returning review. Not shown on an initial review: the original signal and any
                immediate action are already shown read-only above, so this would just repeat
                them. Replaces the old "What happened since the last review?" wording and the
                separate "Evidence reference" field, both removed per brief. */}
            {returningReview && (
              <div>
                <label className="text-[11px] text-muted-foreground">
                  {returns[reviewGroup]} <span className="text-red-500">*</span>
                </label>
                <textarea value={form.observation} onChange={(e) => setForm({ ...form, observation: e.target.value })} rows={2}
                  placeholder="Describe what was observed, what changed, and any action already taken."
                  className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" />
              </div>
            )}

            {returningReview && (
              <div>
                <label className="text-[11px] text-muted-foreground">How has the situation changed? <span className="text-red-500">*</span></label>
                <select value={form.change_outcome} onChange={(e) => setForm({ ...form, change_outcome: e.target.value })}
                  className={`w-full mt-1 p-2.5 border-2 rounded-lg bg-background text-sm ${form.change_outcome ? "border-border" : "border-red-300"}`}>
                  <option value="">Choose an update…</option>
                  {CHANGE_OUTCOMES.map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              </div>
            )}

            {/* Current severity — previous recorded severity shown for confirm/change. */}
            {progressReview ? <div className="rounded border p-3 text-sm">
              Record progress only. Review any existing alert separately. Use the concern route for a new risk.
              {existingEscalation && <a className="block underline" href={`/escalation-log?focus=${existingEscalation.id}`}>View existing escalation</a>}
            </div> : (<div>
              <label className="text-[11px] text-muted-foreground">Current severity · Registered Manager triage <span className="text-red-500">*</span>{selectedSignal.severity ? <span className="normal-case text-muted-foreground"> · previously {String(selectedSignal.severity)}</span> : null}</label>
              <select value={form.severity} onChange={(e) => setForm({ ...form, severity: e.target.value })}
                className={`w-full mt-1 p-2.5 border-2 rounded-lg bg-background text-sm ${form.severity ? "border-border" : "border-red-300"}`}>
                <option value="">Set severity…</option>
                {SEVERITIES.map((sv) => <option key={sv} value={sv}>{sv}</option>)}
              </select>
            </div>)}

            {/* What should happen now? — the decision, before the conditional fields. No preselect. */}
            <div>
              <label className="text-[11px] text-muted-foreground">What should happen now? <span className="text-red-500">*</span></label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-1">
                {DECISIONS.map((d) => {
                  const label = wording(reviewGroup,d,returningReview);
                  const active = form.decision === d;
                  return (
                    <button key={d} type="button"
                      onClick={() => setForm({ ...form, decision: d, owner_id: "", due_at: "", intended_outcome: "", review_requirement: "EFFECTIVENESS_REQUIRED", trigger: "", immediate_action: "", effectiveness_due_at: "" })}
                      className={`rounded-lg border-2 px-2 py-2 text-sm ${active ? "border-primary bg-primary/10 text-primary font-semibold" : "border-border hover:bg-muted"}`}>
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            {form.decision && (<>
              <div>
                <label className="text-[11px] text-muted-foreground">{prompts[reviewGroup]} <span className="text-red-500">*</span></label>
                <textarea value={form.rationale} onChange={(e) => setForm({ ...form, rationale: e.target.value })} rows={2}
                  placeholder={form.decision === "Close" ? "Explain why this signal no longer needs follow-up." : returningReview ? "Explain what remains uncertain and why this response is appropriate now; do not repeat the selected decision." : "Give a short reason based on the evidence reviewed; do not repeat the selected decision."}
                  className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" />
              </div>

              {form.decision === "Monitor" && <div className="space-y-2">
                <div>
                  <label className="text-[11px] text-muted-foreground">What should staff observe and record? <span className="text-red-500">*</span></label>
                  <textarea value={form.what} onChange={(e) => setForm({ ...form, what: e.target.value })} rows={2} placeholder="Specify the observations, frequency/context and evidence to collect." className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-muted-foreground">Who will monitor it? <span className="text-red-500">*</span></label>
                    <select value={form.owner_id} onChange={(e) => setForm({ ...form, owner_id: e.target.value })} className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm">
                      <option value="">Choose a person…</option>
                      {eligibleOwners.map((u: any) => <option key={u.id} value={u.id}>{u.name || `${u.first_name || ""} ${u.last_name || ""}`.trim()} ({String(u.role || "").replace(/_/g, " ")})</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-muted-foreground">When is the next review? <span className="text-red-500">*</span></label>
                    <input type="date" value={form.due_at} min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)} onChange={(e) => setForm({ ...form, due_at: e.target.value })} className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm" />
                    <p className="text-[10px] text-muted-foreground mt-0.5">The manager's scheduled monitoring review — not an action deadline.</p>
                  </div>
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">What change requires earlier action? <span className="text-red-500">*</span></label>
                  <input value={form.trigger} onChange={(e) => setForm({ ...form, trigger: e.target.value })} placeholder="Describe a change or event requiring an earlier response, not when routine observations occur." className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm" />
                </div>
                <p className="text-[11px] text-muted-foreground">The signal leaves the live queue now and returns when the review date is due.</p>
              </div>}

              {form.decision === "Create Action" && <div className="space-y-2">
                <div>
                  <label className="text-[11px] text-muted-foreground">What needs doing? <span className="text-red-500">*</span></label>
                  <textarea value={form.what} onChange={(e) => setForm({ ...form, what: e.target.value })} rows={2} placeholder="Describe the work clearly." className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">How should this action be followed up?</label>
                  <select value={form.review_requirement} onChange={(e) => setForm({ ...form, review_requirement: e.target.value as any, intended_outcome: e.target.value === "COMPLETION_ONLY" ? "" : form.intended_outcome })} className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm">
                    <option value="EFFECTIVENESS_REQUIRED">Check whether it worked</option>
                    <option value="COMPLETION_ONLY">Confirm completion only</option>
                  </select>
                </div>
                {form.review_requirement === "EFFECTIVENESS_REQUIRED" && <div>
                  <label className="text-[11px] text-muted-foreground">What should change if the action works? <span className="text-red-500">*</span></label>
                  <textarea value={form.intended_outcome} onChange={(e) => setForm({ ...form, intended_outcome: e.target.value })} rows={2} placeholder="The observable change expected if the action works." className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" />
                </div>}
                {form.review_requirement === "EFFECTIVENESS_REQUIRED" && <div>
                  <label className="text-[11px] text-muted-foreground">When will effectiveness be reviewed? <span className="text-red-500">*</span></label>
                  <input type="date" value={form.effectiveness_due_at} min={new Date().toISOString().slice(0, 10)} onChange={(e) => setForm({ ...form, effectiveness_due_at: e.target.value })} className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm" />
                  <p className="text-[10px] text-muted-foreground mt-0.5">Separate from the action's own deadline — when you'll check whether it actually worked.</p>
                </div>}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-muted-foreground">Assign action to <span className="text-red-500">*</span></label>
                    <select value={form.owner_id} onChange={(e) => setForm({ ...form, owner_id: e.target.value })} className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm">
                      <option value="">Choose a person…</option>
                      {eligibleOwners.map((u: any) => <option key={u.id} value={u.id}>{u.name || `${u.first_name || ""} ${u.last_name || ""}`.trim()} ({String(u.role || "").replace(/_/g, " ")})</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-muted-foreground">Action deadline <span className="text-red-500">*</span></label>
                    <input type="date" value={form.due_at} min={new Date().toISOString().slice(0, 10)} onChange={(e) => setForm({ ...form, due_at: e.target.value })} className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm" />
                  </div>
                </div>
              </div>}

              {form.decision === "Escalate" && <div className="space-y-2">
                {existingEscalation && (
                  <div className="rounded-lg border-2 border-amber-300 bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
                    <span className="font-semibold">An open escalation already exists for this signal</span>
                    <span className="block text-xs text-amber-800 mt-0.5">{existingEscalation.reason ? `${String(existingEscalation.reason).slice(0, 120)}${String(existingEscalation.reason).length > 120 ? "…" : ""}` : "No reason recorded."}</span>
                    <a href={`/escalation-log?focus=${existingEscalation.id}`} target="_blank" rel="noreferrer" className="inline-block mt-1.5 text-xs font-semibold text-amber-900 underline">View/update existing escalation →</a>
                    <span className="block text-[11px] text-amber-700 mt-1">Saving below updates this same escalation rather than creating a new one, unless this is a genuinely distinct additional issue.</span>
                  </div>
                )}
                <div>
                  <label className="text-[11px] text-muted-foreground">What decision or support do you need from the recipient? <span className="text-red-500">*</span></label>
                  <textarea value={form.what} onChange={(e) => setForm({ ...form, what: e.target.value })} rows={2} placeholder="State the decision or support you need — not a repeat of the update or assessment above." className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-muted-foreground">Who are you escalating to? <span className="text-red-500">*</span></label>
                    <select value={form.owner_id} onChange={(e) => setForm({ ...form, owner_id: e.target.value })} className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm">
                      <option value="">Choose a recipient…</option>
                      {eligibleOwners.map((u: any) => <option key={u.id} value={u.id}>{u.name || `${u.first_name || ""} ${u.last_name || ""}`.trim()} ({String(u.role || "").replace(/_/g, " ")})</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-muted-foreground">When is their response due?</label>
                    <input type="date" value={form.due_at} min={new Date().toISOString().slice(0, 10)} onChange={(e) => setForm({ ...form, due_at: e.target.value })} className="w-full mt-1 p-2.5 border-2 border-border rounded-lg bg-background text-sm" />
                  </div>
                </div>
              </div>}

              {form.decision === "Close" && <p className="text-[11px] text-muted-foreground">The signal and its history remain available. Closing this signal does not close linked risks, actions or escalations.</p>}

              {/* Clinical-safety check (user-reported, 23-24 Oct 2026): a decision meant for one
                  resident was saved against a different resident's signal after the list reordered
                  mid-interaction. The refresh that caused the reorder is now frozen once a signal is
                  selected (above). RM Daily Oversight redesign, 8 Dec 2026 (item 5, agreed): the
                  separate "Signal context" box and "Recording for" banner repeated the same signal
                  text a third time on screen — the safety check now lives on the Save button label
                  itself ("Save decision for R.T"), the last thing seen before committing, instead of
                  a banner above it. */}
              <div className="flex justify-end">
                <button onClick={record} disabled={busy} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50">
                  <Plus size={15} /> {busy ? "Saving…" : `Save decision${form.decision === "Create Action" ? " & assign action" : ""} for ${selectedSignal?.related_person || "this signal"}`}
                </button>
              </div>
            </>)}
          </>)}
          </div>
        </div>
      )}

      {/* Allocate a task — assign governance work for THIS service to a person, available even
          when there are no new signals to decide (a service-level Create Action decision). */}
      {!readOnly && houseId && (
        <div className="mt-5 border-t border-border pt-4">
          <button type="button" onClick={() => setTaskOpen((o) => !o)} aria-expanded={taskOpen}
            className="text-sm font-semibold text-primary hover:underline">
            {taskOpen ? "− Hide separate service task" : "+ Add separate service task"}
          </button>
          {taskOpen && (<div className="mt-3">
          <div className="text-xs font-semibold uppercase tracking-wide text-primary mb-1">Create a separate service task</div>
          <p className="text-[11px] text-muted-foreground mb-2">Use this for additional service work that is not linked to a specific signal. Create Action above already assigns the signal's work.</p>
          <fieldset disabled={taskBusy} className="space-y-2">
          <a className="underline text-sm block" href="/my-actions?view=all" target="_blank" rel="noreferrer">Check open actions before allocating work</a>
          <label className="block text-sm">Optional work type
            <select value={kind} onChange={e=>{setKind(e.target.value);setPeriod("");setMonths(0)}}
              className="w-full border rounded p-2">
              <option value="">General service task</option>
              {workTypes.map(t=><option key={t}>{t}</option>)}
            </select>
          </label>
          {kind && <>
            <label className="text-sm block">Scope or period (use a non-identifying reference)
              <input className="w-full border rounded p-2" value={period} maxLength={60}
                onChange={e=>setPeriod(e.target.value)} placeholder="Quarter ending December or repair reference"/>
            </label>
            <p className="text-xs">Keep confidential details in the restricted source record. Confirm work and findings in the completion note. Record safety concerns through the usual route now.</p>
            {kind!=="Routine repair" && kind!=="Follow-up finding" && <label className="text-sm block">Next date estimate only
              <select value={months} onChange={e=>setMonths(Number(e.target.value))} className="ml-2 p-2 border">
                <option value={0}>One-off</option>{[1,3,6,12].map(m=><option key={m} value={m}>Every {m} month(s)</option>)}
              </select>
              <span className="block text-xs">{suggested ? "Next suggested date "+suggested+". " : ""}Only this task is saved. Use your existing schedule for future dates.</span>
            </label>}
          </>}
          <textarea value={taskForm.what} onChange={(e) => setTaskForm({ ...taskForm, what: e.target.value })} rows={2}
            placeholder="What needs doing? (the task / action to be completed)"
            className="w-full p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" />
          <textarea value={taskForm.rationale} onChange={(e) => setTaskForm({ ...taskForm, rationale: e.target.value })} rows={2}
            placeholder="Why is this governance task required?"
            className="w-full mt-2 p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" />
          <select value={taskForm.review_requirement}
            onChange={(e) => setTaskForm({ ...taskForm, review_requirement: e.target.value as any, intended_outcome: e.target.value === "COMPLETION_ONLY" ? "" : taskForm.intended_outcome })}
            className="w-full mt-2 p-2.5 border-2 border-border rounded-lg bg-background text-sm">
            <option value="EFFECTIVENESS_REQUIRED">Review whether this worked</option>
            <option value="COMPLETION_ONLY">Confirm completion only</option>
          </select>
          {taskForm.review_requirement === "EFFECTIVENESS_REQUIRED" && <textarea value={taskForm.intended_outcome} onChange={(e) => setTaskForm({ ...taskForm, intended_outcome: e.target.value })} rows={2}
            placeholder="What should change if this task is effective?"
            className="w-full mt-2 p-2.5 border-2 border-border rounded-lg bg-background text-sm resize-none" />}
          {taskForm.review_requirement==="EFFECTIVENESS_REQUIRED" && <label className="block text-sm">
            Effectiveness review date <input type="date" value={effDate} min={taskForm.due_at}
              onChange={e=>setEffDate(e.target.value)} className="p-2 border rounded"/></label>}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
            <select value={taskForm.owner_id} onChange={(e) => setTaskForm({ ...taskForm, owner_id: e.target.value })} className="p-2.5 border-2 border-border rounded-lg bg-background text-sm">
              <option value="">Allocate to…</option>
              {owners.map((u) => <option key={u.id} value={u.id}>{u.first_name} {u.last_name} ({String(u.role || "").replace(/_/g, " ")})</option>)}
            </select>
            <input type="date" value={taskForm.due_at} onChange={(e) => setTaskForm({ ...taskForm, due_at: e.target.value })} title="Due date" className="p-2.5 border-2 border-border rounded-lg bg-background text-sm" />
          </div>
          <div className="flex justify-end mt-2">
            <button onClick={allocateTask} disabled={taskBusy} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50">
              <Plus size={15} /> {taskBusy ? "Creating…" : "Create service task"}
            </button>
          </div>
          </fieldset>
          </div>)}
        </div>
      )}

      {dayList.length > 0 && (
        <div ref={decidedRef} className="mt-5 border-t border-border pt-4">
          <div className="text-xs font-semibold text-foreground mb-2">Decisions for this date ({dayList.length})</div>
          <div className="space-y-2.5">
            {dayList.map((d: any) => {
              const when = d.created_at ? new Date(d.created_at).toLocaleString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "";
              const reasonLabel = ["Close", "Close Signal"].includes(d.decision) ? "Reason for closing" : "Reason";
              return (
                <div key={d.id} className="p-3 rounded-lg border-2 border-border">
                  <div className="flex items-center justify-between gap-3 mb-1.5">
                    <span className="text-sm text-foreground truncate">
                      <span className="text-[10px] uppercase tracking-wide text-muted-foreground mr-2">{d.decision}</span>
                      {d.signal_person ? `${d.signal_person} · ` : ""}{d.what_is_happening}
                      {d.owner_name ? <span className="text-muted-foreground"> · {d.owner_name}</span> : null}
                      {when ? <span className="text-muted-foreground"> · {when}</span> : null}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <StatusPill s={d.rollup_status} />
                      {!readOnly && d.pulse_entry_id && d.decision !== "Reopen" && (
                        <button
                          type="button"
                          onClick={() => reopenDecision(d)}
                          disabled={reopeningId === d.id}
                          title="Wrong decision recorded on this signal? Reopen it to correct before it's finalised."
                          className="text-[11px] text-primary underline disabled:opacity-50 whitespace-nowrap"
                        >
                          {reopeningId === d.id ? "Reopening…" : "Reopen"}
                        </button>
                      )}
                    </div>
                  </div>
                  {d.decision_rationale && (
                    <div className="mt-1.5">
                      <label className="text-[10px] uppercase tracking-wide text-muted-foreground block mb-1">{reasonLabel}</label>
                      <div className="bg-muted border-l-4 border-primary p-2 text-xs text-foreground whitespace-pre-wrap break-words">{d.decision_rationale}</div>
                    </div>
                  )}
                  {d.findings && (
                    <div className="mt-1.5">
                      <label className="text-[10px] uppercase tracking-wide text-amber-700 block mb-1">Findings</label>
                      <div className="bg-amber-50 border-l-4 border-amber-400 p-2 text-xs text-amber-900 whitespace-pre-wrap break-words">{d.findings}</div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Decision history — every governance decision recorded for this service (Monitor, Create
          Action, Escalate, Close, etc.), preserved and reviewable after the signal leaves the live
          queue: concern, person, theme, decision, rationale, findings, author, time. */}
      {houseId && closedHistory.length > 0 && (
        <div className="mt-5 border-t border-border pt-4">
          <button type="button" onClick={() => setHistoryOpen((o) => !o)} aria-expanded={historyOpen}
            className="text-base font-bold text-primary hover:underline">
            {historyOpen ? "Close decision history" : `Open decision history (${closedHistory.length})`}
          </button>
          {historyOpen && (
            <div className="mt-3 space-y-3">
              {historyPulseOnly && selectedSignal && (
                <div className="flex items-center justify-between rounded-lg bg-primary/5 border border-primary/20 px-3 py-2 text-xs">
                  <span className="text-foreground">Showing history for this signal only.</span>
                  <button type="button" onClick={() => setHistoryPulseOnly(false)} className="font-medium text-primary hover:underline">
                    Show all signals for this service
                  </button>
                </div>
              )}
              <div className="flex flex-wrap items-end gap-2">
                <div>
                  <label className="text-[11px] text-muted-foreground block">Status</label>
                  <select value={historyType} onChange={(e) => setHistoryType(e.target.value)} className="p-2 border-2 border-border rounded-lg bg-background text-sm">
                    {HISTORY_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground block">From</label>
                  <input type="date" value={historyFrom} max={historyTo || undefined} onChange={(e) => setHistoryFrom(e.target.value)} className="p-2 border-2 border-border rounded-lg bg-background text-sm" />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground block">To</label>
                  <input type="date" value={historyTo} min={historyFrom || undefined} onChange={(e) => setHistoryTo(e.target.value)} className="p-2 border-2 border-border rounded-lg bg-background text-sm" />
                </div>
                {(historyType !== "All" || historyFrom || historyTo) && (
                  <button type="button" onClick={() => { setHistoryType("All"); setHistoryFrom(""); setHistoryTo(""); }} className="text-xs text-primary hover:underline pb-2">
                    Clear filters
                  </button>
                )}
                <span className="text-xs text-muted-foreground pb-2">{filteredHistory.length} of {closedHistory.length}</span>
              </div>
              {filteredHistory.length === 0 && (
                <div className="text-sm text-muted-foreground">No decisions match these filters.</div>
              )}
              {filteredHistory.map((d: any) => (
                <details key={d.id} className="rounded-lg border border-border bg-muted/20 p-3">
                  <summary className="text-sm text-foreground cursor-pointer">
                    <span className="text-[10px] uppercase tracking-wide text-muted-foreground mr-2">{d.decision_status || d.decision}</span>
                    {d.signal_person ? `${d.signal_person} · ` : ""}{d.signal_description || d.what_is_happening}
                    {d.created_at ? <span className="text-muted-foreground"> · {new Date(d.created_at).toLocaleDateString("en-GB")}</span> : null}
                  </summary>
                  <dl className="mt-2 space-y-1 text-xs text-muted-foreground">
                    <div><span className="font-medium text-foreground">Concern: </span>{d.signal_description || d.what_is_happening || "—"}</div>
                    <div><span className="font-medium text-foreground">Theme: </span>{d.signal_domain || "—"}</div>
                    <div><span className="font-medium text-foreground">Service: </span>{d.house_name || (d.scope === "ORGANISATION" ? "Organisation-wide (All Services)" : "—")}</div>
                    <div><span className="font-medium text-foreground">Original signal date: </span>{d.signal_date ? new Date(d.signal_date).toLocaleDateString("en-GB") : "—"}</div>
                    <div><span className="font-medium text-foreground">Decision: </span>{d.decision || "—"}{d.decision_status ? ` (${d.decision_status})` : ""}</div>
                    <div><span className="font-medium text-foreground">Rationale: </span>{d.decision_rationale || "Not recorded"}</div>
                    {d.decision === 'Monitor' && <div><span className="font-medium text-foreground">Review due: </span>{d.due_at ? new Date(d.due_at).toLocaleDateString("en-GB") : "—"}</div>}
                    <div><span className="font-medium text-foreground">Supporting evidence / findings: </span>{d.findings || "Not recorded"}</div>
                    <div><span className="font-medium text-foreground">Decision author: </span>{d.recorded_by_name || "—"}</div>
                    <div><span className="font-medium text-foreground">Decision time: </span>{d.created_at ? new Date(d.created_at).toLocaleString("en-GB") : "—"}</div>
                  </dl>
                  {d.pulse_entry_id && (
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); navigate(`/signals/${d.pulse_entry_id}`); }}
                      className="mt-2 text-[11px] font-medium text-primary hover:underline"
                    >
                      Open signal / view full history
                    </button>
                  )}
                </details>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default GovernanceDecisions;

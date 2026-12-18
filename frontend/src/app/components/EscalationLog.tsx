import { useState, useEffect, useRef } from "react";
import { useSearchParams, useNavigate } from "react-router";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { AlertCircle, CheckCircle2, Clock, MapPin, ChevronRight, MessageSquare, ShieldAlert, User, Activity, SlidersHorizontal, ChevronDown, Download, Plus } from "lucide-react";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { ClosureReviewModal } from "@/components/ClosureReviewModal";
import { useGovernanceRefresh } from "@/hooks/useGovernanceRefresh";

// Human-readable role label for "who flagged this" text (user-reported, 7 Dec 2026: "any
// escalation from RI should indicate that its from RI").
function roleLabel(r?: string | null): string {
  const v = String(r || "").toUpperCase().replace(/-/g, "_");
  if (v === "RESPONSIBLE_INDIVIDUAL" || v === "RI") return "Responsible Individual";
  if (v === "REGISTERED_MANAGER") return "Registered Manager";
  if (v === "TEAM_LEADER") return "Team Leader";
  if (v === "SUPPORT_WORKER") return "Support Worker";
  if (v === "DIRECTOR") return "Director";
  return v ? v.charAt(0) + v.slice(1).toLowerCase().replace(/_/g, " ") : "a colleague";
}

async function downloadPdf(url: string, fallbackName: string) {
  try {
    const { blob, filename } = await apiClient.getBlob(url);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename || fallbackName;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(a.href);
  } catch {
    toast.error("Could not download the PDF.");
  }
}

interface Escalation {
  id: string;
  risk_id: string;
  risk_title: string;
  risk_description: string;
  house_id: string;
  house_name: string;
  reason: string;
  status: 'pending' | 'acknowledged' | 'in_progress' | 'resolved' | 'closed';
  priority: 'medium' | 'high' | 'urgent' | 'critical';
  escalated_by_name: string;
  created_at: string;
  acknowledged_at?: string;
  resolved_at?: string;
  resolution_notes?: string;
  // Originating signal — the evidence behind the escalation (joined from governance_pulses).
  observation?: string;
  signal_immediate_action?: string;
  signal_severity?: string;
  signal_related_person?: string;
  signal_risk_domain?: string[] | string;
  signal_type?: string;
  signal_logged_at?: string;
  signal_logged_by_name?: string;
  // Read-only effectiveness context (from existing risk_actions; not an escalation engine).
  latest_effectiveness?: string | null;
  // Per-recipient, not role-binary (Developer Brief, 16 Dec 2026): true only when the CURRENT
  // user has their own unacknowledged escalation_update_acknowledgements row on this escalation.
  pending_ack_for_me?: boolean;
  pending_ack_count?: number | string;
  metadata?: {
    rm_attention?: boolean | string;
    rm_attention_at?: string;
    rm_attention_by_name?: string;
    rm_attention_by_role?: string;
    monitoring_owner_id?: string;
    update_pending_ack?: 'RM' | 'TL';
    update_pending_ack_by?: string;
    update_pending_ack_by_name?: string;
    update_pending_ack_at?: string;
    last_update_ack_by?: string;
    last_update_ack_at?: string;
    [key: string]: unknown;
  };
  control_position?: {
    total:number; completed:number; open:number; awaiting_final:number;
    current:{effective:number;partially_effective:number;not_effective:number;unreviewed:number;overall:string};
    historical:{partially_or_not_effective:number};
  };
  actions_completed_count?: number | string;
  actions_total_count?: number | string;
  actions_effectiveness_reviewed_count?: number | string;
  lifecycle_status?: 'Open' | 'Under Review' | 'Actions In Progress' | 'Awaiting Effectiveness' | 'Monitoring' | 'Ready For Closure' | 'Closed' | 'Reopened';
  due_by?: string;
  closed_at?: string;
  closed_by_name?: string;
  actions?: any[];
  linked_actions?: any[];
  overdue?: boolean;
}

// risk_domain is TEXT[] — render the first element, never the raw {…}.
const firstDomain = (d?: string[] | string): string => {
  if (Array.isArray(d)) return d[0] || "";
  if (typeof d === "string") return d.replace(/[{}]/g, "").split(",")[0] || "";
  return "";
};

export function EscalationLog() {
  const navigate = useNavigate();
  const [escalations, setEscalations] = useState<Escalation[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [selectedEscalation, setSelectedEscalation] = useState<Escalation | null>(null);
  const [resolutionNotes, setResolutionNotes] = useState("");
  const [returnToRisk, setReturnToRisk] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [closeTarget, setCloseTarget] = useState<{ id: string; title?: string } | null>(null);
  // Continuing oversight is time-bound — the RM must set the next review point (doctrine).
  const [nextReviewAt, setNextReviewAt] = useState("");
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const [noteFlash, setNoteFlash] = useState(false);
  const [searchParams] = useSearchParams();
  // Allocate an action to a responsible person from the escalation.
  const [assignees, setAssignees] = useState<any[]>([]);
  const [taskForm, setTaskForm] = useState({
    title: "", intended_outcome: "", assigned_to: "", due_date: "",
    review_requirement: "EFFECTIVENESS_REQUIRED" as "COMPLETION_ONLY" | "EFFECTIVENESS_REQUIRED",
  });
  const [assigningTask, setAssigningTask] = useState(false);
  // Nov 2026 duplicate-prevention brief: a stable key for THIS allocation attempt, reused across
  // retries of the same attempt (double-click, dropped connection) and regenerated only after a
  // successful submit — lets the backend recognise a replay instead of creating a duplicate task.
  const taskIdemKey = useRef<string | null>(null);
  // A similar open task the backend flagged (409 DUPLICATE_CANDIDATE) — shown so the RM can view
  // it, reassign/reschedule it, or explicitly create a separate task for a distinct purpose.
  const [duplicateTaskWarning, setDuplicateTaskWarning] = useState<any>(null);
  // Filters (incl. the From/To date range) open by default so the date range is visible, not hidden.
  const [showFilters, setShowFilters] = useState(true);
  const [reviewDecision, setReviewDecision] = useState<"monitor" | "action" | "escalate" | "close" | "return" | "">("");
  // Fix list #10: RI "return to Registered Manager" (POST /escalations/:id/return-to-rm existed with no UI).
  const [returnRm, setReturnRm] = useState("");
  const [returnInstructions, setReturnInstructions] = useState("");
  // Escalation Screen Doctrine: one canonical record, role-separated controls. The Team Leader
  // contributes evidence; the Registered Manager owns the governance decision.
  const activeRole = String(localStorage.getItem("userRole") || (JSON.parse(localStorage.getItem("user") || "{}")?.role) || "").toUpperCase().replace(/-/g, "_");
  const isDelivery = ["TEAM_LEADER", "SUPPORT_WORKER"].includes(activeRole);
  // 23 Nov 2026 field report: an escalation raised to the RI (My Work > Decisions Due > Review
  // Escalation) showed the full history but no decision form -- this list omitted
  // RESPONSIBLE_INDIVIDUAL, so an RI could never record the outcome/rationale their escalation
  // was waiting on.
  const canDecide = ["REGISTERED_MANAGER", "DIRECTOR", "RESPONSIBLE_INDIVIDUAL", "ADMIN", "SUPER_ADMIN"].includes(activeRole);
  const [progressNote, setProgressNote] = useState("");
  const [progressUrgent, setProgressUrgent] = useState(false);
  const [progressBusy, setProgressBusy] = useState(false);
  // Continue-monitoring is accountable: a named owner, what evidence is watched, and the trigger.
  const [monitorOwner, setMonitorOwner] = useState("");
  const [monitorTrigger, setMonitorTrigger] = useState("");
  const [monitorEvidence, setMonitorEvidence] = useState("");

  const addProgress = async () => {
    if (!selectedEscalation) return;
    if (!progressNote.trim()) { toast.error("Add a brief factual progress note."); return; }
    setProgressBusy(true);
    try {
      // 14 Dec 2026 field report: the saved entry showed the whole note twice -- once wrapped
      // in "[URGENT...] (...)" and again straight after. There is no separate "reason" field on
      // this form, so urgent_reason was always being sent as a second copy of the same note text,
      // and the backend (escalations.service.ts addProgress) appends BOTH the reason and the note
      // into one description. There being nothing distinct to say, don't send a reason at all.
      await apiClient.post(`/escalations/${selectedEscalation.id}/progress`, {
        note: progressNote.trim(), urgent: progressUrgent,
      });
      toast.success(progressUrgent ? "Update added and RM attention flagged." : "Progress update added.");
      setProgressNote(""); setProgressUrgent(false);
      loadEscalations();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || "Failed to add progress update");
    } finally { setProgressBusy(false); }
  };

  const [ackBusy, setAckBusy] = useState(false);
  const acknowledgeUpdate = async () => {
    if (!selectedEscalation) return;
    setAckBusy(true);
    try {
      // Corrective plan (18 Dec 2026, item 7): send the exact pending ack IDs this screen is
      // actually showing, so a concurrent new update (added after this screen loaded) cannot be
      // silently cleared alongside it — only what was shown gets acknowledged.
      const ackIds = (selectedEscalation as any)?.pending_ack_ids || undefined;
      await apiClient.post(`/escalations/${selectedEscalation.id}/acknowledge-update`, { ackIds });
      toast.success("Update acknowledged.");
      loadEscalations();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || "Failed to acknowledge update");
    } finally { setAckBusy(false); }
  };

  // 10 Dec 2026 field report: an entry was logged against the wrong person's escalation. Never
  // edits the original row — posts a corrected replacement and flags the original superseded, so
  // it stays visible here for audit but is excluded from the PDF/report.
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const [correctionText, setCorrectionText] = useState("");
  const [correctionBusy, setCorrectionBusy] = useState(false);
  const submitCorrection = async () => {
    if (!selectedEscalation || !correctingId) return;
    const text = correctionText.trim();
    if (!text) { toast.error("Enter the corrected text."); return; }
    setCorrectionBusy(true);
    try {
      await apiClient.post(`/escalations/${selectedEscalation.id}/actions/${correctingId}/correct`, { text });
      toast.success("Entry corrected. The original is kept for audit.");
      setCorrectingId(null); setCorrectionText("");
      loadEscalations();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || "Failed to correct entry");
    } finally { setCorrectionBusy(false); }
  };

  useEffect(() => {
    apiClient.get('/users/directory')
      .then((res) => {
        const all = (res.data as any)?.data || (Array.isArray((res.data as any)) ? (res.data as any) : []);
        setAssignees((Array.isArray(all) ? all : []).filter((u: any) =>
          ['DIRECTOR', 'TEAM_LEADER', 'REGISTERED_MANAGER', 'SUPPORT_WORKER'].includes(String(u.role || '').toUpperCase())));
      })
      .catch(() => setAssignees([]));
  }, []);

  const allocateTask = async (force = false) => {
    if (!selectedEscalation) return;
    if (!taskForm.title.trim()) { toast.error('Enter what needs doing.'); return; }
    if (taskForm.review_requirement === 'EFFECTIVENESS_REQUIRED' && !taskForm.intended_outcome.trim()) { toast.error('Record the intended outcome so effectiveness can later be judged.'); return; }
    if (!taskForm.assigned_to) { toast.error('Choose who is responsible.'); return; }
    // 30 Oct 2026 developer correction brief ("Review rationale and tracked action"):
    // "Review outcome and rationale" is labelled required on screen, but this previously
    // never validated or submitted resolutionNotes — the manager's typed finding/rationale
    // was silently dropped from the task request entirely. Now required here too.
    if (!resolutionNotes.trim()) { toast.error('Explain what your review found and why this action is needed.'); notesRef.current?.focus(); return; }
    if (!taskIdemKey.current) taskIdemKey.current = (crypto?.randomUUID?.() || `task-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    setDuplicateTaskWarning(null);
    setAssigningTask(true);
    try {
      // Works whether or not the escalation has a linked risk — the task carries the
      // escalation's house + lineage so it can be tracked for effectiveness.
      await apiClient.post(`/escalations/${selectedEscalation.id}/task`, {
        title: taskForm.title.trim(),
        intended_outcome: taskForm.intended_outcome.trim(),
        review_requirement: taskForm.review_requirement,
        assigned_to: taskForm.assigned_to,
        due_date: taskForm.due_date || new Date(Date.now() + 3 * 86400000).toISOString().split('T')[0],
        rationale: resolutionNotes.trim(),
        idempotency_key: taskIdemKey.current,
        force,
      });
      toast.success('Decision saved and task allocated — it now appears in their My Actions.');
      await loadEscalations();
      setTaskForm({ title: "", intended_outcome: "", assigned_to: "", due_date: "", review_requirement: "EFFECTIVENESS_REQUIRED" });
      setResolutionNotes("");
      taskIdemKey.current = null;
    } catch (e: any) {
      if (e?.response?.status === 409 && e?.response?.data?.code === 'DUPLICATE_CANDIDATE') {
        // A similar open task already exists — show it and let the RM decide, rather than a
        // generic error toast. taskIdemKey is kept: a plain retry must still resolve to this
        // same attempt, not mint a second one.
        setDuplicateTaskWarning(e.response.data.existing);
        return;
      }
      // On any other failure, preserve the entered text (resolutionNotes/taskForm are untouched
      // here) and create neither record — the backend only commits once both have validated.
      toast.error(e?.response?.data?.message || e?.message || 'Could not save the decision and allocate the task.');
    } finally { setAssigningTask(false); }
  };

  // Turn a dead-click on a gated action into guidance: focus the notes field and flash it.
  const requireNote = (): boolean => {
    if (resolutionNotes.trim()) return true;
    notesRef.current?.focus();
    setNoteFlash(true);
    setTimeout(() => setNoteFlash(false), 1200);
    toast.info('Add a note to record why — then you can resolve or keep monitoring.');
    return false;
  };

  useEffect(() => {
    loadEscalations();
  }, []);

  useEffect(() => {
    setReviewDecision("");
    setResolutionNotes("");
    setNextReviewAt("");
    setDuplicateTaskWarning(null);
    taskIdemKey.current = null;
  }, [selectedEscalation?.id]);

  // Show the full-screen loading state only on the FIRST load. Every later call (the 60s safety
  // poll, focus, a governance.case.updated socket event, or a second mount trigger) refreshes the
  // list silently in the background — otherwise each refresh blanked the whole list to a spinner
  // and back, which read to the user as the page "reloading itself".
  const didInitialLoadRef = useRef(false);
  const loadEscalations = async () => {
    const first = !didInitialLoadRef.current;
    try {
      if (first) setIsLoading(true);
      const res = await apiClient.get('/escalations?limit=100');
      const payload = (res.data as any).data || (res.data as any) || [];
      const list = Array.isArray(payload) ? payload : (payload.escalations || payload.items || []);
      setEscalations(list);
      // A background refresh must NOT blank the open detail pane. The list query does not compute the
      // detail-only fields (control_position from forEscalation, closed_by_name), so merge the fresh
      // list row over the current selection while PRESERVING those detail fields — otherwise the
      // read-only control position silently reverts to "Not yet reviewed" after the first poll.
      setSelectedEscalation((current) => {
        if (!current) return null;
        const fresh = list.find((e: Escalation) => e.id === current.id) as any;
        if (!fresh) return current;
        // Spread CURRENT first so detail-only fields the list query doesn't return — actions (the
        // 'Why is it still open?' note), observation, capabilities, action counts — survive a
        // background refresh; then overlay the fresh list row; then re-coalesce the null-prone
        // detail fields the list sends as null. Without this the note vanished after the first poll.
        return {
          ...(current as any),
          ...fresh,
          actions: fresh.actions ?? (current as any).actions,
          control_position: fresh.control_position ?? (current as any).control_position,
          closed_by_name: fresh.closed_by_name ?? (current as any).closed_by_name,
          latest_effectiveness: fresh.latest_effectiveness ?? (current as any).latest_effectiveness,
          capabilities: fresh.capabilities ?? (current as any).capabilities,
        };
      });
    } catch (err) {
      console.error('Failed to load escalations', err);
      if (first) toast.error('Failed to load escalation log');
    } finally {
      if (first) setIsLoading(false);
      didInitialLoadRef.current = true;
    }
  };
  useGovernanceRefresh(loadEscalations);

  const handleAcknowledge = async (id: string) => {
    try {
      await apiClient.post(`/escalations/${id}/acknowledge`);
      toast.success('Escalation acknowledged');
      loadEscalations();
    } catch (err) {
      toast.error('Failed to acknowledge escalation');
    }
  };

  const handleUpdateProgress = async () => {
    if (!selectedEscalation || !resolutionNotes) {
      toast.error('Please provide progress notes');
      return;
    }
    if (!nextReviewAt) {
      toast.error('Set a next review date — continuing oversight must be time-bound.');
      return;
    }
    if (!monitorOwner) {
      toast.error('Name the monitoring owner — someone must be accountable for the watch.');
      return;
    }
    if (!monitorEvidence.trim()) {
      toast.error('Record what evidence is being watched.');
      return;
    }
    if (!monitorTrigger.trim()) {
      toast.error('Record the trigger for action or further escalation.');
      return;
    }
    setIsSubmitting(true);
    try {
      await apiClient.post(`/escalations/${selectedEscalation.id}/actions`, {
        action_type: 'update',
        description: resolutionNotes,
        next_review_at: nextReviewAt,
        monitoring_owner_id: monitorOwner,
        monitoring_trigger: monitorTrigger.trim(),
        evidence_to_observe: monitorEvidence.trim(),
        // 2 Nov 2026 ("Learning assignment and review queue routing" §4): the urgent-attention
        // flag this form loaded with — the server only clears rm_attention if it still matches
        // this, so a new urgent update that lands after this form opened is never silently
        // cleared by an unrelated monitoring decision.
        rm_attention_seen_at: selectedEscalation?.metadata?.rm_attention_at ?? null,
      });
      toast.success('Oversight continued — monitoring owner and next review set');
      setResolutionNotes("");
      setNextReviewAt("");
      setMonitorOwner(""); setMonitorTrigger(""); setMonitorEvidence("");
      loadEscalations();
    } catch (err: any) {
      // Surface the real reason (e.g. the record is locked/resolved) instead of a generic message.
      toast.error(err?.response?.data?.message || err?.message || 'Failed to update progress');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleReturnToRm = async () => {
    if (!selectedEscalation || !returnRm) return;
    if (!returnInstructions.trim()) {
      toast.error('Record what they should review.');
      return;
    }
    setIsSubmitting(true);
    try {
      await apiClient.post(`/escalations/${selectedEscalation.id}/return-to-rm`, {
        assigned_to: returnRm, reason: resolutionNotes, instructions: returnInstructions.trim(),
      });
      toast.success('Returned to the Registered Manager with a fresh response deadline');
      setResolutionNotes(""); setReturnRm(""); setReturnInstructions(""); setReviewDecision("");
      setSelectedEscalation(null);
      loadEscalations();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || 'Failed to return to the Registered Manager');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEscalateFurther = async () => {
    if (!selectedEscalation) return;
    setIsSubmitting(true);
    try {
      const res = await apiClient.post(`/escalations/${selectedEscalation.id}/escalate-further`, { reason: resolutionNotes || undefined });
      toast.success((res.data as any)?.data?.message || 'Escalated to the next level');
      setResolutionNotes("");
      setSelectedEscalation(null);
      loadEscalations();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || 'Failed to escalate further');
    } finally {
      setIsSubmitting(false);
    }
  };

  const getPriorityColor = (priority: string) => {
    const normalized = priority?.toLowerCase?.() || '';
    switch (normalized) {
      case 'critical': return 'bg-destructive text-destructive-foreground';
      case 'urgent': return 'bg-destructive/80 text-destructive-foreground';
      // High = amber (the high-severity colour), consistent with the rest of the app — not blue.
      case 'high': return 'bg-amber-500 text-white';
      default: return 'bg-muted text-muted-foreground';
    }
  };

  // Normalise an escalation to one of three actionable states — the queue is organised
  // by what needs doing, not just newest-first.
  const lifecycleState = (e: any): 'needs' | 'progress' | 'resolved' => {
    const s = String(e.status || '').toLowerCase();
    const ls = String(e.lifecycle_status || '').toLowerCase();
    // lifecycle_status is the frozen architecture's authoritative state. The legacy
    // status is used only when a pre-migration record has no lifecycle value.
    if (ls) {
      if (ls === 'closed' || ls === 'resolved') return 'resolved';
      // Cross-screen consistency fix (21 Oct 2026, widened Nov 2026 for escalation handover):
      // lifecycle_status stays 'open' for the whole life of a Continue-monitoring decision, so
      // this previously always read as "Needs review" even while guidedWork.service.ts correctly
      // sat the exact same escalation in Waiting/Being managed. Port the identical validMonitoring
      // check (same name, same three conditions) so this list and Guided Work can never disagree.
      // Bug fix (handover brief): this check only ran for ls 'open'/'reopened' — any OTHER
      // non-closed lifecycle value (e.g. 'Under Review', which "Escalate further" sets the moment
      // it hands the record to the next role) fell through to an unconditional 'progress' ("Being
      // managed"), so a freshly-transferred escalation looked already actioned before the named
      // recipient had reviewed it at all. Apply the same validMonitoring test to every open
      // (non-closed) lifecycle state, not just 'open'/'reopened'.
      const monitoringOwnerId = e.metadata?.monitoring_owner_id || null;
      const rmAttention = e.metadata?.rm_attention === true || e.metadata?.rm_attention === 'true';
      const reviewDue = !e.next_review_at || new Date(e.next_review_at).getTime() <= Date.now();
      const validMonitoring = !!monitoringOwnerId && !reviewDue && !rmAttention;
      return validMonitoring ? 'progress' : 'needs';
    }
    if (s === 'resolved' || s === 'closed') return 'resolved';
    if (s === 'pending' || !s) return 'needs';
    return 'progress';
  };
  const STATE_META: Record<string, { label: string; strip: string; chip: string; weight: number }> = {
    needs:    { label: 'Needs review', strip: 'border-l-destructive', chip: 'bg-destructive/10 text-destructive', weight: 0 },
    progress: { label: 'In progress',  strip: 'border-l-amber-500',   chip: 'bg-amber-100 text-amber-700',       weight: 1 },
    resolved: { label: 'Resolved',     strip: 'border-l-success',     chip: 'bg-success/10 text-success',         weight: 2 },
  };

  // Initial filter can come from the URL (e.g. the TL dashboard's "Closed" link).
  const initialFilter = (() => {
    const s = (searchParams.get('status') || '').toLowerCase();
    if (s === 'closed' || s === 'resolved') return 'resolved';
    if (s === 'open') return 'open';        // all awaiting-response (Needs + In progress)
    if (s === 'pending') return 'needs';
    // Bug fix (confirmed live, 23 Oct 2026, user-reported): with no status param, filter
    // defaulted to 'all' -- which includes resolved/closed escalations -- under a list heading
    // that unconditionally read "Open escalations" and no tab shown as selected (no tab's key is
    // 'all'). A closed escalation sat in the "currently dealing with" list forever. Default to
    // 'open' (Needs attention + Being managed) to match the "All open" tab it lands under;
    // closed escalations are still one click away on the "Closed" tab, with their evidence intact.
    return 'open';
  })();
  const [filter, setFilter] = useState<'all' | 'open' | 'needs' | 'progress' | 'resolved'>(initialFilter as any);
  const [page, setPage] = useState(1);
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  // Client-name filter (field report, 12 Nov 2026: with 86 closed escalations, there was no way to
  // jump straight to one client's — had to scroll/page through all of them).
  const [clientQuery, setClientQuery] = useState("");
  const PAGE_SIZE = 10;
  useEffect(() => { setPage(1); }, [filter, fromDate, toDate, clientQuery]);
  const inRange = (e: any) => {
    if (fromDate && new Date(e.created_at) < new Date(`${fromDate}T00:00:00`)) return false;
    if (toDate && new Date(e.created_at) > new Date(`${toDate}T23:59:59`)) return false;
    return true;
  };
  const matchesClient = (e: any) =>
    !clientQuery.trim() || String(e.signal_related_person || '').toLowerCase().includes(clientQuery.trim().toLowerCase());
  // Names seen across ALL escalations (not just the visible tab) so the list is stable as you
  // switch tabs — picked from a <datalist> so it's a select, not blind free-typing.
  const clientNames = Array.from(new Set(escalations.map(e => e.signal_related_person).filter(Boolean))).sort() as string[];

  const counts = {
    needs: escalations.filter(e => lifecycleState(e) === 'needs').length,
    progress: escalations.filter(e => lifecycleState(e) === 'progress').length,
    resolved: escalations.filter(e => lifecycleState(e) === 'resolved').length,
  };
  const openEscalations = counts.needs + counts.progress;
  const overdueCount = escalations.filter((e: any) =>
    lifecycleState(e) !== 'resolved' && (e.overdue || (e.due_by && new Date(e.due_by).getTime() < Date.now()))
  ).length;
  const lifecycleIndex = (e: Escalation) => {
    const value = String(e.lifecycle_status || e.status || '').toLowerCase();
    const hasActions = Number(e.actions_total_count) > 0;
    const hasEffectivenessEvidence = Number(e.actions_effectiveness_reviewed_count) > 0;
    // 14 Nov 2026 correction: a closed/resolved status alone used to light every step, including
    // "Effectiveness checked" — but closing an escalation is not proof effectiveness was ever
    // assessed. An escalation can be resolved with zero linked actions (a diary note only), which
    // the "Evidence & linked controls" panel correctly shows as 0/0 "Not yet reviewed" — the
    // stepper must agree with that, not contradict it.
    let idx = 0;
    if (value.includes('review') || value.includes('acknowledged') || value.includes('progress') || value.includes('reopened')) idx = 1;
    if (value.includes('actions implemented') || value.includes('monitoring') || hasActions) idx = Math.max(idx, 2);
    if (value.includes('closed') || value.includes('resolved')) idx = Math.max(idx, 1);
    return hasEffectivenessEvidence ? 4 : idx;
  };
  const deadlineLabel = (e: Escalation) => {
    if (lifecycleState(e) === 'resolved') {
      const at = e.closed_at || e.resolved_at;
      return at ? `Closed ${new Date(at).toLocaleDateString('en-GB')}` : 'Closed';
    }
    if (e.overdue && !e.due_by) return 'Overdue';
    if (!e.due_by) return 'Review date not set';
    const due = new Date(e.due_by);
    const hours = Math.ceil((due.getTime() - Date.now()) / 3600000);
    if (hours < 0) return `Overdue by ${Math.abs(hours)}h`;
    if (hours <= 24) return `Due in ${hours}h`;
    return `Due ${due.toLocaleDateString('en-GB')}`;
  };
  const matchesFilter = (e: any) =>
    filter === 'all' ? true
    : filter === 'open' ? lifecycleState(e) !== 'resolved'
    : lifecycleState(e) === filter;
  const visibleEscalations = escalations
    .filter(e => matchesFilter(e) && inRange(e) && matchesClient(e))
    .sort((a, b) => {
      const w = STATE_META[lifecycleState(a)].weight - STATE_META[lifecycleState(b)].weight;
      if (w !== 0) return w;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });
  const totalPages = Math.max(1, Math.ceil(visibleEscalations.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedEscalations = visibleEscalations.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const handleSelectEscalation = async (esc: Escalation) => {
    // The decision/notes field and next-review date are per-escalation inputs, not shared drafts.
    // Clear them whenever a different escalation is opened so a new record always starts empty and
    // a note can never be accidentally carried over from the previously-reviewed escalation.
    if (esc.id !== selectedEscalation?.id) {
      setResolutionNotes("");
      setNextReviewAt("");
    }
    try {
      const res = await apiClient.get(`/escalations/${esc.id}`);
      const payload = (res.data as any).data || (res.data as any) || null;
      setSelectedEscalation(payload || esc);
    } catch (err) {
      console.error('Failed to load escalation details', err);
      setSelectedEscalation(esc); // Fallback to list data
    }
  };

  // Deep-link: /escalation-log?focus=<id> (e.g. from the RM5 escalations lens) opens that
  // escalation's details directly instead of just landing on the list. Runs once, after the
  // escalations have loaded.
  const focusedRef = useRef(false);
  useEffect(() => {
    if (focusedRef.current) return;
    const fid = searchParams.get('focus') || searchParams.get('escalationId');
    if (!fid || isLoading) return;
    const target = escalations.find((e: any) => String(e.id) === String(fid));
    if (target) { focusedRef.current = true; handleSelectEscalation(target); return; }
    // Corrective plan (18 Dec 2026, item 8): the list view only ever loads the first 100
    // escalations (GET /escalations?limit=100), so an older deep-linked update whose escalation
    // fell outside that page silently failed to open — the focus param was only ever matched
    // against what happened to already be loaded. The authorised escalation is fetched directly
    // by its ID instead of depending on it being present in the loaded list.
    if (escalations.length > 0) {
      focusedRef.current = true;
      handleSelectEscalation({ id: fid } as Escalation);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [escalations, searchParams, isLoading]);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="p-4 md:p-6 w-full max-w-[1600px] mx-auto">
        <div className="mb-6 flex items-start justify-between gap-4">
          <div>
          <p className="text-[11px] uppercase tracking-[0.14em] font-semibold text-primary mb-1">Governance oversight</p>
          <h1 className="text-3xl text-foreground mb-2 flex items-center gap-3">
            <ShieldAlert className="w-8 h-8" />
            Escalations
          </h1>
          <p className="text-muted-foreground">See what needs a decision, act, and keep a clear record.</p>
          </div>
          <button onClick={() => {
            // Field report (12 Nov 2026): "can we also be able to download a summary PDF that
            // contains period or per client" -- the on-screen Closed/date/client filters now
            // carry through to the PDF export instead of it always covering everything.
            const qs = new URLSearchParams();
            if (filter === 'resolved') qs.set('status', 'closed');
            if (fromDate) qs.set('startDate', fromDate);
            if (toDate) qs.set('endDate', toDate);
            if (clientQuery.trim()) qs.set('client', clientQuery.trim());
            const query = qs.toString();
            downloadPdf(`/escalations/summary/pdf${query ? `?${query}` : ''}`, `Escalations_Summary_${new Date().toISOString().split("T")[0]}.pdf`);
          }}
            className="flex items-center gap-2 text-xs font-semibold px-3 py-2 rounded-lg border border-border hover:bg-muted shrink-0">
            <Download className="w-3.5 h-3.5" /> Download summary PDF
          </button>
        </div>

        {/* A short adoption-first summary. Each card is also a queue shortcut; no new
            status or workflow is introduced. */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5">
          <button onClick={() => setFilter('needs')} className={`text-left rounded-xl border-2 p-4 transition-colors ${filter === 'needs' ? 'border-primary bg-primary/5' : 'border-border bg-card hover:border-primary/40'}`}>
            <span className="text-xs text-muted-foreground block">Needs your attention</span>
            <strong className="text-2xl text-foreground block mt-1">{counts.needs}</strong>
            <span className={`text-xs ${overdueCount ? 'text-destructive font-medium' : 'text-muted-foreground'}`}>{overdueCount ? `${overdueCount} overdue` : 'No overdue decisions'}</span>
          </button>
          <button onClick={() => setFilter('progress')} className={`text-left rounded-xl border-2 p-4 transition-colors ${filter === 'progress' ? 'border-primary bg-primary/5' : 'border-border bg-card hover:border-primary/40'}`}>
            <span className="text-xs text-muted-foreground block">Being managed</span>
            <strong className="text-2xl text-foreground block mt-1">{counts.progress}</strong>
            <span className="text-xs text-muted-foreground">Continuing oversight</span>
          </button>
          <button onClick={() => setFilter('resolved')} className={`text-left rounded-xl border-2 p-4 transition-colors ${filter === 'resolved' ? 'border-primary bg-primary/5' : 'border-border bg-card hover:border-primary/40'}`}>
            <span className="text-xs text-muted-foreground block">Closed</span>
            <strong className="text-2xl text-foreground block mt-1">{counts.resolved}</strong>
            <span className="text-xs text-muted-foreground">Evidence recorded</span>
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-5 gap-5 [&>*]:min-w-0">
          {/* List Section — ~40% of the width; the review gets ~60% so the RM has room to read the
              current position and reach the decision controls (improved-original layout). */}
          <div className="lg:col-span-2 space-y-4">
            {/* Filter tabs — organise the queue by what needs doing */}
            <div className="flex flex-wrap items-center gap-2 mb-3 border-b border-border">
              {([
                { key: 'open', label: 'All open', n: openEscalations },
                { key: 'needs', label: 'Needs attention', n: counts.needs },
                { key: 'progress', label: 'Being managed', n: counts.progress },
                { key: 'resolved', label: 'Closed', n: counts.resolved },
              ] as const).map(t => (
                <button key={t.key} onClick={() => setFilter(t.key)}
                  className={`px-3 py-3 text-sm border-b-2 transition-colors ${
                    filter === t.key ? 'border-primary text-primary font-medium' : 'border-transparent text-muted-foreground hover:text-foreground'
                  }`}>
                  {t.label} <span className="text-xs opacity-70">({t.n})</span>
                </button>
              ))}
            </div>

            {/* Search by date range (raised date) */}
            <div className="flex items-center justify-between mb-3">
              <div>
                <h2 className="font-semibold text-foreground">{filter === 'needs' ? 'Needs your attention' : filter === 'progress' ? 'Being managed' : filter === 'resolved' ? 'Closed with evidence' : 'Open escalations'}</h2>
                <p className="text-xs text-muted-foreground">Ordered by required response and raised date</p>
              </div>
              <button onClick={() => setShowFilters(v => !v)} className="inline-flex items-center gap-2 px-3 py-2 border border-border rounded-lg text-sm text-muted-foreground hover:bg-muted">
                <SlidersHorizontal className="w-4 h-4" /> Filters
              </button>
            </div>
            {showFilters && <div className="flex flex-wrap items-end gap-2 mb-4 p-3 border border-border rounded-lg bg-muted/20">
              <div>
                <label className="text-[11px] text-muted-foreground block">Client</label>
                <input
                  list="escalation-client-names"
                  type="text"
                  value={clientQuery}
                  onChange={(e) => setClientQuery(e.target.value)}
                  placeholder="Any client"
                  className="p-2 border-2 border-border rounded-lg bg-background text-sm w-44"
                />
                <datalist id="escalation-client-names">
                  {clientNames.map(n => <option key={n} value={n} />)}
                </datalist>
              </div>
              <div>
                <label className="text-[11px] text-muted-foreground block">From</label>
                <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="p-2 border-2 border-border rounded-lg bg-background text-sm" />
              </div>
              <div>
                <label className="text-[11px] text-muted-foreground block">To</label>
                <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="p-2 border-2 border-border rounded-lg bg-background text-sm" />
              </div>
              {(fromDate || toDate || clientQuery) && (
                <button onClick={() => { setFromDate(""); setToDate(""); setClientQuery(""); }} className="px-3 py-2 text-sm text-primary hover:underline">Clear filters</button>
              )}
              <span className="text-xs text-muted-foreground ml-auto self-center">{visibleEscalations.length} result{visibleEscalations.length === 1 ? "" : "s"}</span>
            </div>}

            {visibleEscalations.length > 0 ? pagedEscalations.map((esc) => {
              const st = lifecycleState(esc);
              const meta = STATE_META[st];
              return (
              <Card
                key={esc.id}
                className={`border-2 border-border border-l-4 ${meta.strip} transition-all cursor-pointer hover:shadow-lg ${selectedEscalation?.id === esc.id ? 'ring-2 ring-primary bg-muted/30' : 'bg-card'}`}
                onClick={() => handleSelectEscalation(esc)}
              >
                <CardContent className="p-5">
                  <div className="flex justify-between items-start mb-3 gap-2">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <span className={`px-2 py-1 text-xs  uppercase ${getPriorityColor(esc.priority)}`}>
                        {esc.priority}
                      </span>
                      <span className="text-gray-400 text-xs">|</span>
                      <span className="text-xs  text-muted-foreground flex items-center gap-1">
                        <MapPin className="w-3 h-3" /> {esc.house_name}
                      </span>
                      {esc.pending_ack_for_me && (
                        <span className="px-2 py-1 text-[11px] font-semibold rounded bg-amber-100 text-amber-800 whitespace-nowrap">Update to acknowledge</span>
                      )}
                    </div>
                    <div className="text-right shrink-0">
                      <span className={`px-2 py-1 rounded text-[11px] font-semibold whitespace-nowrap ${meta.chip}`}>{meta.label}</span>
                      <span className={`block mt-1 text-[11px] font-medium ${deadlineLabel(esc).startsWith('Overdue') ? 'text-destructive' : 'text-muted-foreground'}`}>{deadlineLabel(esc)}</span>
                    </div>
                  </div>

                  <h3 className="text-lg text-foreground mb-2">{esc.risk_title || [firstDomain(esc.signal_risk_domain), esc.signal_related_person].filter(Boolean).join(' · ') || 'Escalation'}</h3>
                  <p className="text-sm text-muted-foreground mb-4 line-clamp-2 break-words whitespace-pre-wrap">{esc.reason}</p>

                  <div className="flex justify-between items-center pt-4 border-t border-border">
                    <div className="text-xs text-muted-foreground">
                      Escalated by <span className=" text-primary">{esc.escalated_by_name}</span> • {new Date(esc.created_at).toLocaleDateString('en-GB')}
                    </div>
                    <ChevronRight className="w-4 h-4 text-primary" />
                  </div>
                </CardContent>
              </Card>
            ); }) : (
              <div className="text-center py-20 bg-muted/30 border-2 border-dashed border-border">
                <CheckCircle2 className="w-12 h-12 text-muted-foreground mx-auto mb-4" />
                <h3 className="text-lg  text-muted-foreground">{/* Fix list #7: one message per tab, using the tab's own label (unknown tabs no longer fall back to "Resolved"). */}{({ all: 'All clear! No escalations.', open: 'All clear! No open escalations.', needs: 'Nothing needs attention right now.', progress: 'Nothing is being managed right now.', resolved: 'No closed escalations yet.' } as Record<string, string>)[filter] || 'Nothing to show.'}</h3>
              </div>
            )}

            {visibleEscalations.length > PAGE_SIZE && (
              <div className="flex items-center justify-between gap-4 pt-2">
                <span className="text-xs text-muted-foreground">
                  Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, visibleEscalations.length)} of {visibleEscalations.length}
                </span>
                <div className="flex items-center gap-2">
                  <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={safePage <= 1}
                    className="px-3 py-2 text-sm border-2 border-border rounded hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed">Previous</button>
                  <span className="text-sm text-muted-foreground">Page {safePage} of {totalPages}</span>
                  <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={safePage >= totalPages}
                    className="px-3 py-2 text-sm border-2 border-border rounded hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed">Next</button>
                </div>
              </div>
            )}
          </div>

          {/* Details & Actions Section — the wider column (~60%). */}
          <div className="lg:col-span-3">
            {selectedEscalation ? (
              // Flow with the page (no sticky) so BOTH columns scroll together instead of the detail
              // staying pinned while the list scrolls — the reported "one side scrolls" clumsiness.
              <div className="space-y-6">
                <button type="button" onClick={() => setSelectedEscalation(null)}
                  className="lg:hidden inline-flex items-center gap-2 text-sm text-primary font-medium">
                  ← Back to escalations
                </button>
                <Card className="border-2 border-border shadow-xl">
                  <CardHeader className="bg-card border-b border-border">
                    <div className="flex items-center justify-between gap-3">
                      <CardTitle className="text-lg text-foreground">Review escalation</CardTitle>
                      <div className="flex items-center gap-2">
                        <button onClick={() => navigate(`/governance-pulse${selectedEscalation.house_id ? `?houseId=${selectedEscalation.house_id}` : ''}`)} title="Log a new signal related to this escalation"
                          className="flex items-center gap-1 px-2 py-2 rounded border border-border hover:bg-muted text-xs font-medium text-foreground">
                          <Plus className="w-3.5 h-3.5" /> Add signal
                        </button>
                        <button onClick={() => downloadPdf(`/escalations/${selectedEscalation.id}/pdf`, `Escalation_${selectedEscalation.id}.pdf`)} title="Download this escalation as a PDF" className="p-2 rounded hover:bg-muted text-muted-foreground">
                          <Download className="w-4 h-4" />
                        </button>
                        <span className={`px-2 py-1 rounded text-[11px] font-semibold ${getPriorityColor(selectedEscalation.priority)}`}>{selectedEscalation.priority}</span>
                      </div>
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">{selectedEscalation.house_name} · {firstDomain(selectedEscalation.signal_risk_domain) || 'Governance concern'}</p>
                  </CardHeader>
                  <CardContent className="p-6 space-y-6">
                    {/* The frozen lifecycle shown in plain language. This is a visual mapping
                        only; lifecycle_status remains the server-side source of truth. */}
                    <div className="grid grid-cols-4 gap-1" aria-label="Escalation lifecycle">
                      {['Raised', 'Under review', 'Actions in place', 'Effectiveness checked'].map((label, index) => {
                        const current = lifecycleIndex(selectedEscalation);
                        const reached = current >= index;
                        return <div key={label} className={`text-center text-[10px] ${reached ? 'text-primary font-medium' : 'text-muted-foreground'}`}>
                          <div className={`w-6 h-6 mx-auto mb-1 rounded-full border-2 grid place-items-center ${reached ? 'bg-primary border-primary text-primary-foreground' : 'bg-background border-border'}`}>{current > index ? '✓' : index + 1}</div>
                          {label}
                        </div>;
                      })}
                    </div>
                    <div>
                      <label className="text-xs  uppercase text-muted-foreground block mb-1">Risk Context</label>
                      <h4 className=" text-primary">{selectedEscalation.risk_title}</h4>
                      <p className="text-sm text-muted-foreground mt-1">{selectedEscalation.risk_description}</p>
                      {selectedEscalation.risk_id && (
                        <button
                          onClick={() => navigate(`/risk-register/${selectedEscalation.risk_id}`)}
                          className="mt-2 inline-flex items-center gap-2 text-sm text-primary font-medium hover:underline">
                          View full risk record — controls, action logs & effectiveness <ChevronRight className="w-4 h-4" />
                        </button>
                      )}
                    </div>

                    <div>
                      <label className="text-xs  uppercase text-muted-foreground block mb-1">Escalation Basis</label>
                      <div className="bg-muted border-l-4 border-primary p-3 text-sm text-foreground whitespace-pre-wrap break-words">
                        {selectedEscalation.reason}
                      </div>
                    </div>

                    {/* 30 Oct 2026 live bug report: "it only brought why it was escalated and
                        again no history no information, it will be difficult to work with it
                        from this angle." This data was always returned by the API — it was just
                        sitting inside the collapsed "Evidence & linked controls" toggle below,
                        so a reviewer who didn't think to expand it saw nothing but the bare
                        escalation reason. The originating signal IS the escalation's history;
                        moved out so it is visible immediately, not one extra click away. */}
                    {(selectedEscalation.observation || selectedEscalation.signal_severity) && (
                      <div className="border-2 border-border rounded-lg p-3 bg-background">
                        <label className="text-xs uppercase text-muted-foreground mb-2 flex items-center gap-2"><Activity className="w-3.5 h-3.5" /> Originating signal</label>
                        <div className="flex flex-wrap items-center gap-2 mb-2">
                          {selectedEscalation.signal_severity && (
                            <span className={`text-[11px] font-semibold px-2 py-1 rounded ${
                              ['High', 'Critical'].includes(selectedEscalation.signal_severity) ? 'bg-destructive/10 text-destructive' : 'bg-muted text-foreground'
                            }`}>{selectedEscalation.signal_severity}</span>
                          )}
                          {firstDomain(selectedEscalation.signal_risk_domain) && (
                            <span className="text-[11px] px-2 py-1 rounded bg-primary/10 text-primary">{firstDomain(selectedEscalation.signal_risk_domain)}</span>
                          )}
                          {selectedEscalation.signal_related_person && (
                            <span className="text-[11px] text-muted-foreground flex items-center gap-1"><User className="w-3 h-3" /> {selectedEscalation.signal_related_person}</span>
                          )}
                        </div>
                        {selectedEscalation.observation && (
                          <p className="text-sm text-foreground whitespace-pre-wrap break-words">{selectedEscalation.observation}</p>
                        )}
                        {selectedEscalation.signal_immediate_action && (
                          <div className="mt-2 text-xs text-muted-foreground">
                            <span className="font-semibold text-foreground">Immediate action taken: </span>{selectedEscalation.signal_immediate_action}
                          </div>
                        )}
                        {selectedEscalation.signal_logged_at && (
                          <p className="text-[10px] text-muted-foreground mt-2">
                            Logged{selectedEscalation.signal_logged_by_name ? ` by ${selectedEscalation.signal_logged_by_name}` : ''} · {new Date(selectedEscalation.signal_logged_at).toLocaleString('en-GB')}
                          </p>
                        )}
                      </div>
                    )}

                    {/* Evidence & linked controls — collapsed to keep the decision area prominent and
                        reduce information overload (improved-original layout). The escalation basis,
                        originating signal and "Why is it still open?" stay visible above/below. */}
                    <details className="border-t border-border pt-4 group">
                    <summary className="list-none cursor-pointer flex items-center justify-between text-sm font-semibold text-primary mb-2"><span>Evidence &amp; linked controls</span><ChevronDown className="w-4 h-4 transition-transform group-open:rotate-180" /></summary>
                    <div className="space-y-6 mt-3">
                    {/* Read-only effectiveness context — the existing risk_actions verdict and
                        action completion for the linked risk. Evidence only; it never closes the
                        escalation (closure is the separate evidence-based review). */}
                    {(selectedEscalation.control_position || selectedEscalation.latest_effectiveness || Number(selectedEscalation.actions_total_count) > 0) && (
                      <div>
                        <label className="text-xs uppercase text-muted-foreground block mb-1">Linked control position (read-only)</label>
                        <div className="border-2 border-border rounded-lg p-3 text-sm space-y-2">
                          <div className="flex items-center justify-between gap-3">
                            <span className={`font-semibold ${
                              selectedEscalation.control_position?.current?.overall === 'Effective' ? 'text-emerald-600'
                              : /not effective/i.test(String(selectedEscalation.control_position?.current?.overall)) ? 'text-destructive'
                              : 'text-foreground'}`}>
                              Current position: {selectedEscalation.control_position?.current?.overall || 'Not yet reviewed'}
                            </span>
                            <span className="text-xs text-muted-foreground">
                              {selectedEscalation.control_position?.completed ?? Number(selectedEscalation.actions_completed_count) ?? 0}/{selectedEscalation.control_position?.total ?? Number(selectedEscalation.actions_total_count) ?? 0} actions complete
                            </span>
                          </div>
                          {selectedEscalation.control_position && (
                            <div className="flex flex-wrap gap-2 text-xs">
                              <span className="px-2 py-1 rounded bg-emerald-50 text-emerald-700">{selectedEscalation.control_position.current.effective} Effective</span>
                              <span className="px-2 py-1 rounded bg-amber-50 text-amber-700">{selectedEscalation.control_position.current.partially_effective} Partially Effective</span>
                              <span className="px-2 py-1 rounded bg-red-50 text-red-700">{selectedEscalation.control_position.current.not_effective} Not Effective</span>
                              {selectedEscalation.control_position.current.unreviewed > 0 && <span className="px-2 py-1 rounded bg-muted">{selectedEscalation.control_position.current.unreviewed} awaiting final review</span>}
                            </div>
                          )}
                          {selectedEscalation.latest_effectiveness && (
                            <div className="text-xs text-muted-foreground">Latest individual effectiveness review: {selectedEscalation.latest_effectiveness}. Historical partial/failed outcomes remain in the audit trail.</div>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="grid grid-cols-3 gap-4">
                      <div>
                        <label className="text-xs  uppercase text-muted-foreground block mb-1">Site</label>
                        <p className="text-sm  text-foreground">{selectedEscalation.house_name}</p>
                      </div>
                      <div>
                        <label className="text-xs  uppercase text-muted-foreground block mb-1">Status</label>
                        <p className="text-sm  capitalize text-foreground">{selectedEscalation.status}</p>
                      </div>
                      {/* Days open — automatically calculated; the headline "how long has leadership
                          been carrying this?" figure. Frozen once resolved. */}
                      <div>
                        <label className="text-xs uppercase text-muted-foreground block mb-1">Days open</label>
                        {(() => {
                          const start = selectedEscalation.created_at ? new Date(selectedEscalation.created_at).getTime() : null;
                          const end = (/resolved|closed/i.test(String(selectedEscalation.lifecycle_status || selectedEscalation.status || '')) && (selectedEscalation.resolved_at || (selectedEscalation as any).closed_at))
                            ? new Date(selectedEscalation.resolved_at || (selectedEscalation as any).closed_at).getTime()
                            : Date.now();
                          const d = start ? Math.max(0, Math.floor((end - start) / 86400000)) : null;
                          const tone = d != null && d >= 14 ? 'text-red-600' : d != null && d >= 7 ? 'text-amber-600' : 'text-foreground';
                          return <p className={`text-sm font-semibold ${tone}`}>{d != null ? `${d} day${d === 1 ? '' : 's'}` : '—'}</p>;
                        })()}
                      </div>
                    </div>
                    </div>
                    </details>

                    {/* Why is it still open? — the most important field for a Director at a glance.
                        Shows the latest monitoring/progress note the RM recorded; if none yet, says so. */}
                    {!/resolved|closed/i.test(String(selectedEscalation.lifecycle_status || selectedEscalation.status || '')) && (() => {
                      const acts = Array.isArray(selectedEscalation.actions) ? selectedEscalation.actions : [];
                      const latest = acts.find((a: any) => a.description && !a.superseded_by && !/ladder/i.test(String(a.action_type || '')));
                      const isEditingThis = latest && correctingId === latest.id;
                      return (
                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <label className="text-xs uppercase text-muted-foreground block">Why is it still open?</label>
                            {latest?.description && (isDelivery || canDecide) && !isEditingThis && (
                              <button type="button" onClick={() => { setCorrectingId(latest.id); setCorrectionText(latest.description); }}
                                className="text-xs font-medium text-primary hover:underline">Edit — wrong entry?</button>
                            )}
                          </div>
                          {isEditingThis ? (
                            <div className="space-y-2">
                              <textarea value={correctionText} onChange={(e) => setCorrectionText(e.target.value)} spellCheck
                                className="w-full h-24 bg-input-background border-2 border-border p-3 text-sm rounded-lg focus:outline-none focus:ring-2 focus:ring-primary text-foreground resize-none" />
                              <p className="text-xs text-muted-foreground">The original entry is kept for audit — it is not deleted, only excluded from future PDF downloads and reports.</p>
                              <div className="flex gap-2">
                                <Button onClick={submitCorrection} disabled={correctionBusy} className="bg-primary text-primary-foreground hover:bg-primary/90">
                                  {correctionBusy ? "Saving…" : "Save correction"}
                                </Button>
                                <Button variant="outline" onClick={() => { setCorrectingId(null); setCorrectionText(""); }}>Cancel</Button>
                              </div>
                            </div>
                          ) : (
                            <div className="bg-amber-50 dark:bg-amber-950/30 border-l-4 border-amber-400 p-3 text-sm text-foreground">
                              {latest?.description
                                ? <>{latest.description}<span className="block text-xs text-muted-foreground mt-1">Last update{latest.taken_by_name ? ` by ${latest.taken_by_name}` : ''}{latest.created_at ? ` · ${new Date(latest.created_at).toLocaleDateString('en-GB')}` : ''}</span></>
                                : <span className="text-muted-foreground">Not yet reviewed — record a monitoring note using "Keep open · continue monitoring" below.</span>}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {lifecycleState(selectedEscalation) === 'needs' && selectedEscalation.status?.toLowerCase?.() === 'pending' && (
                      <Button 
                        onClick={() => handleAcknowledge(selectedEscalation.id)}
                        className="w-full bg-primary text-primary-foreground hover:bg-primary/90"
                      >
                        Acknowledge Receipt
                      </Button>
                    )}

                    {/* User-reported (7 Dec 2026): "any escalation from RI should indicate that its
                        from RI" — name who flagged it urgent and their role, not just that it's urgent. */}
                    {canDecide && (selectedEscalation.metadata?.rm_attention === true || selectedEscalation.metadata?.rm_attention === 'true') && selectedEscalation.metadata?.rm_attention_by_name && (
                      <div className="rounded-lg border-2 border-red-300 bg-red-50 p-3">
                        <p className="text-sm text-red-900">
                          <strong>Urgent</strong> — flagged by <strong>{selectedEscalation.metadata.rm_attention_by_name}</strong>
                          {selectedEscalation.metadata.rm_attention_by_role ? ` (${roleLabel(selectedEscalation.metadata.rm_attention_by_role)})` : ""}
                          {selectedEscalation.metadata.rm_attention_at ? ` on ${new Date(selectedEscalation.metadata.rm_attention_at).toLocaleString('en-GB')}` : ""}.
                        </p>
                      </div>
                    )}

                    {/* 16 Dec 2026 brief: per-recipient acknowledgement — this user has a named,
                        unacknowledged update addressed to them on this escalation. */}
                    {selectedEscalation.pending_ack_for_me && (
                      <div className="rounded-lg border-2 border-amber-300 bg-amber-50 p-3 space-y-2">
                        <p className="text-sm text-amber-900">
                          An update on this escalation needs your acknowledgement — see the history below.
                        </p>
                        <Button onClick={acknowledgeUpdate} disabled={ackBusy} className="bg-amber-600 text-white hover:bg-amber-700">
                          {ackBusy ? "Acknowledging…" : "Acknowledge update"}
                        </Button>
                      </div>
                    )}

                    {/* Add progress or evidence — NOT a governance decision (Escalation Doctrine): it
                        never changes status or creates actions. Open to delivery roles (Team Leader/
                        Support Worker) and to the Registered Manager/oversight roles, so an RM can post
                        an update without first taking ownership of the escalation. */}
                    {(isDelivery || canDecide) && lifecycleState(selectedEscalation) !== 'resolved' && (
                      <div className="space-y-3 pt-4 border-t border-border">
                        <label className="text-xs uppercase text-muted-foreground block">Add progress update or evidence</label>
                        <p className="text-xs text-muted-foreground">{isDelivery ? "What happened and what changed. This is evidence for the Registered Manager — it does not close or decide the escalation." : "What happened and what changed. This is evidence for the team handling this escalation — it does not close or decide the escalation."}</p>
                        <textarea value={progressNote} onChange={(e) => setProgressNote(e.target.value)} spellCheck
                          placeholder="Progress, observation, communication or external response…"
                          className="w-full h-24 bg-input-background border-2 border-border p-3 text-sm rounded-lg focus:outline-none focus:ring-2 focus:ring-primary text-foreground resize-none" />
                        {isDelivery && (
                          <label className="flex items-center gap-2 text-sm text-foreground">
                            <input type="checkbox" checked={progressUrgent} onChange={(e) => setProgressUrgent(e.target.checked)} />
                            Flag urgent Registered Manager attention
                          </label>
                        )}
                        <Button onClick={addProgress} disabled={progressBusy || !progressNote.trim()} className="w-full bg-primary text-primary-foreground hover:bg-primary/90">
                          {progressBusy ? "Adding…" : "Add update"}
                        </Button>
                        <p className="text-[11px] text-muted-foreground">Escalation ownership, monitoring decisions and closure remain the Registered Manager's.</p>
                      </div>
                    )}

                    {canDecide && lifecycleState(selectedEscalation) !== 'resolved' && (
                      <div className="space-y-3 pt-4 border-t border-border">
                        <div>
                          <label className="text-xs uppercase text-muted-foreground block mb-2">What is your decision following this review?</label>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {[
                              ["monitor", "Continue monitoring"],
                              ["action", "Create or allocate an action"],
                              ["escalate", "Escalate further"],
                              ["close", "Start closure review"],
                              // Server allows return-to-rm for RI/Admin only.
                              ...(["RESPONSIBLE_INDIVIDUAL", "ADMIN", "SUPER_ADMIN"].includes(activeRole) ? [["return", "Return to Registered Manager"]] : []),
                            ].map(([value, label]) => <button key={value} type="button" onClick={() => setReviewDecision(value as any)}
                              className={`rounded-lg border-2 px-3 py-2 text-sm text-left ${reviewDecision === value ? 'border-primary bg-primary/10 text-primary font-semibold' : 'border-border hover:bg-muted'}`}>
                              {label}
                            </button>)}
                          </div>
                        </div>
                        {reviewDecision && <>
                        <label className="text-xs uppercase text-muted-foreground flex items-center gap-2">
                          Review outcome and rationale {!resolutionNotes && <span className="text-amber-600 normal-case font-medium">· required</span>}
                        </label>
                        <textarea
                          ref={notesRef}
                          value={resolutionNotes}
                          onChange={(e) => setResolutionNotes(e.target.value)}
                          spellCheck
                          placeholder={
                            reviewDecision === 'monitor' ? 'Why is continued monitoring appropriate?'
                            : reviewDecision === 'action' ? 'Why is this action needed?'
                            : reviewDecision === 'escalate' ? 'Why is further escalation needed?'
                            : reviewDecision === 'close' ? 'What evidence supports closure?'
                            : reviewDecision === 'return' ? 'Why are you returning this to the Registered Manager?'
                            : 'Document your oversight, progress, or the reason for your decision...'
                          }
                          className={`w-full h-28 bg-input-background border-2 p-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary text-foreground resize-none transition-colors ${
                            !resolutionNotes ? 'border-amber-400' : 'border-border'
                          } ${noteFlash ? 'ring-2 ring-amber-400 animate-pulse' : ''}`}
                        />

                        {/* The three-way decision: keep monitoring · resolve · escalate further.
                            Gated actions stay clickable so a tap focuses the note field (guidance,
                            not a dead button) while still looking inactive until a note is present. */}
                        {/* Doctrine: one closure route. Keeping an escalation open is time-bound
                            (a note is required). Closure is only ever via the evidence-based
                            closure review below ("Close with evidence") — the old direct
                            "Mark as Resolved" shortcut around the governance gate is removed. */}
                        {reviewDecision === 'monitor' && <div className="space-y-3">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <label className="text-[11px] text-muted-foreground block mb-1">Next review date {!nextReviewAt && <span className="text-amber-600">· required</span>}</label>
                              <input
                                type="date"
                                value={nextReviewAt}
                                min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)}
                                onChange={(e) => setNextReviewAt(e.target.value)}
                                className={`w-full p-3 border-2 rounded-lg bg-background text-sm ${!nextReviewAt ? 'border-amber-400' : 'border-border'}`}
                              />
                            </div>
                            <div>
                              <label className="text-[11px] text-muted-foreground block mb-1">Monitoring owner {!monitorOwner && <span className="text-amber-600">· required</span>}</label>
                              <select value={monitorOwner} onChange={(e) => setMonitorOwner(e.target.value)}
                                className={`w-full p-3 border-2 rounded-lg bg-background text-sm ${!monitorOwner ? 'border-amber-400' : 'border-border'}`}>
                                <option value="">Who is watching this?</option>
                                {assignees.map((u: any) => <option key={u.id} value={u.id}>{u.name || `${u.first_name || ''} ${u.last_name || ''}`.trim()} ({String(u.role || '').replace(/_/g, ' ')})</option>)}
                              </select>
                            </div>
                          </div>
                          <div>
                            <label className="text-[11px] text-muted-foreground block mb-1">What evidence is being watched? {!monitorEvidence.trim() && <span className="text-amber-600">· required</span>}</label>
                            <input type="text" value={monitorEvidence} onChange={(e) => setMonitorEvidence(e.target.value)}
                              placeholder="e.g. no further incidents; GP response received; medication chart clean"
                              className={`w-full p-3 border-2 rounded-lg bg-background text-sm ${!monitorEvidence.trim() ? 'border-amber-400' : 'border-border'}`} />
                          </div>
                          <div>
                            <label className="text-[11px] text-muted-foreground block mb-1">Trigger for action / further escalation {!monitorTrigger.trim() && <span className="text-amber-600">· required</span>}</label>
                            <input type="text" value={monitorTrigger} onChange={(e) => setMonitorTrigger(e.target.value)}
                              placeholder="e.g. any recurrence within 14 days → allocate an action"
                              className={`w-full p-3 border-2 rounded-lg bg-background text-sm ${!monitorTrigger.trim() ? 'border-amber-400' : 'border-border'}`} />
                          </div>
                          <Button
                            onClick={() => { if (requireNote()) handleUpdateProgress(); }}
                            disabled={isSubmitting}
                            variant="outline"
                            title={!resolutionNotes ? "Add a note to enable" : !nextReviewAt ? "Set a next review date" : !monitorOwner ? "Name the monitoring owner" : !monitorEvidence.trim() ? "Record what evidence is being watched" : !monitorTrigger.trim() ? "Record the trigger for action or further escalation" : "Keep this escalation open and log progress"}
                            className={`w-full border-border text-foreground hover:bg-muted ${!resolutionNotes || !nextReviewAt || !monitorOwner || !monitorEvidence.trim() || !monitorTrigger.trim() ? 'opacity-60' : ''}`}
                          >
                            <Clock className="w-4 h-4 mr-2" /> Keep open · continue monitoring
                          </Button>
                        </div>}
                        {!resolutionNotes && (
                          <p className="text-xs text-amber-600">Record the rationale for this leadership decision; it becomes part of the escalation audit trail.</p>
                        )}

                        {reviewDecision === 'escalate' && <div className="flex flex-col sm:flex-row gap-3">
                          <button
                            onClick={() => { if (requireNote()) handleEscalateFurther(); }}
                            disabled={isSubmitting}
                            title={!resolutionNotes ? "Add a reason to escalate further" : "Escalate up the accountability ladder (RM → Director → RI)"}
                            className="flex-1 px-4 py-2 rounded-lg border-2 border-destructive/40 text-destructive hover:bg-destructive/5 text-sm flex items-center justify-center gap-2 disabled:opacity-50"
                          >
                            <ShieldAlert className="w-4 h-4" /> Escalate further
                          </button>
                        </div>}
                        {reviewDecision === 'return' && <div className="space-y-3">
                          <div>
                            <label className="text-[11px] text-muted-foreground block mb-1">Registered Manager {!returnRm && <span className="text-amber-600">· required</span>}</label>
                            <select value={returnRm} onChange={(e) => setReturnRm(e.target.value)}
                              className={`w-full p-3 border-2 rounded-lg bg-background text-sm ${!returnRm ? 'border-amber-400' : 'border-border'}`}>
                              <option value="">Who should review it?</option>
                              {assignees.filter((u: any) => String(u.role || '').toUpperCase() === 'REGISTERED_MANAGER').map((u: any) =>
                                <option key={u.id} value={u.id}>{u.name || `${u.first_name || ''} ${u.last_name || ''}`.trim()}</option>)}
                            </select>
                          </div>
                          <div>
                            <label className="text-[11px] text-muted-foreground block mb-1">What should they review? {!returnInstructions.trim() && <span className="text-amber-600">· required</span>}</label>
                            <input type="text" value={returnInstructions} onChange={(e) => setReturnInstructions(e.target.value)}
                              placeholder="e.g. confirm the GP review happened and update the risk rating"
                              className={`w-full p-3 border-2 rounded-lg bg-background text-sm ${!returnInstructions.trim() ? 'border-amber-400' : 'border-border'}`} />
                          </div>
                          <button
                            onClick={() => { if (requireNote() && returnRm && returnInstructions.trim()) handleReturnToRm(); }}
                            disabled={isSubmitting}
                            title={!resolutionNotes ? "Add a reason for the return" : !returnRm ? "Choose the Registered Manager" : !returnInstructions.trim() ? "Record what they should review" : "Return to the Registered Manager with a fresh response deadline"}
                            className={`w-full px-4 py-2 rounded-lg border-2 border-primary/40 text-primary hover:bg-primary/5 text-sm flex items-center justify-center gap-2 disabled:opacity-50 ${!resolutionNotes || !returnRm || !returnInstructions.trim() ? 'opacity-60' : ''}`}
                          >
                            Return to Registered Manager
                          </button>
                        </div>}
                        {reviewDecision === 'close' && <button
                          onClick={() => { if (requireNote()) setCloseTarget({ id: selectedEscalation.id, title: selectedEscalation.risk_title || selectedEscalation.reason }); }}
                          className="w-full px-4 py-2 rounded-lg border-2 border-success/40 text-success hover:bg-success/5 text-sm flex items-center justify-center gap-2"
                        >
                          <CheckCircle2 className="w-4 h-4" /> Review closure evidence
                        </button>}

                        {/* Allocate an action to a responsible person — creates a real task on the
                            linked risk, so it lands in that person's My Actions and ages on the
                            overdue ladder. */}
                        {reviewDecision === 'action' && <details open data-escalation-action-form className="pt-4 border-t border-border group">
                          <summary className="list-none cursor-pointer flex items-center justify-between gap-2 text-sm font-semibold text-primary">
                            <span>Allocate a tracked action</span><ChevronDown className="w-4 h-4 transition-transform group-open:rotate-180" />
                          </summary>
                          <p className="text-xs text-muted-foreground mt-1 mb-3">Briefly explain what your review found and why this action is needed. Enter the task below.</p>
                          <div className="space-y-2">
                            {Array.isArray((selectedEscalation as any).linked_actions) && (selectedEscalation as any).linked_actions.some((a: any) => !['Complete', 'Completed', 'Cancelled'].includes(String(a.status))) && (
                              <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-900">
                                <p className="font-semibold">Existing open corrective actions</p>
                                <ul className="mt-1 list-disc pl-4">
                                  {(selectedEscalation as any).linked_actions
                                    .filter((a: any) => !['Complete', 'Completed', 'Cancelled'].includes(String(a.status)))
                                    .slice(0, 5)
                                    .map((a: any) => <li key={a.id}>{a.title || a.description}{a.assigned_to_name ? ` — ${a.assigned_to_name}` : ''}</li>)}
                                </ul>
                                <p className="mt-2">Create another action only when it is genuinely additional work.</p>
                              </div>
                            )}
                            <input
                              value={taskForm.title}
                              onChange={(e) => setTaskForm({ ...taskForm, title: e.target.value })}
                              placeholder="What needs doing? (e.g. review controls, complete competency check)"
                              className="w-full bg-input-background border-2 border-border rounded-lg p-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                            />
                            <select
                              value={taskForm.review_requirement}
                              onChange={(e) => setTaskForm({ ...taskForm, review_requirement: e.target.value as any, intended_outcome: e.target.value === 'COMPLETION_ONLY' ? '' : taskForm.intended_outcome })}
                              className="w-full bg-input-background border-2 border-border rounded-lg p-3 text-sm focus:outline-none"
                            >
                              <option value="EFFECTIVENESS_REQUIRED">Review whether this worked</option>
                              <option value="COMPLETION_ONLY">Confirm completion only</option>
                            </select>
                            {taskForm.review_requirement === 'EFFECTIVENESS_REQUIRED' && <textarea
                              value={taskForm.intended_outcome}
                              onChange={(e) => setTaskForm({ ...taskForm, intended_outcome: e.target.value })}
                              placeholder="What should change if this action works?"
                              className="w-full min-h-20 bg-input-background border-2 border-border rounded-lg p-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                            />}
                            <div className="flex flex-col sm:flex-row gap-2">
                              <select
                                value={taskForm.assigned_to}
                                onChange={(e) => setTaskForm({ ...taskForm, assigned_to: e.target.value })}
                                className="flex-1 bg-input-background border-2 border-border rounded-lg p-3 text-sm focus:outline-none"
                              >
                                <option value="">Responsible person…</option>
                                {assignees.map((u) => (
                                  <option key={u.id} value={u.id}>{u.name || `${u.first_name || ''} ${u.last_name || ''}`.trim()} ({String(u.role || '').replace(/_/g, ' ').toLowerCase()})</option>
                                ))}
                              </select>
                              <input
                                type="date"
                                value={taskForm.due_date}
                                onChange={(e) => setTaskForm({ ...taskForm, due_date: e.target.value })}
                                className="bg-input-background border-2 border-border rounded-lg p-3 text-sm focus:outline-none"
                              />
                            </div>
                            {/* Duplicate-candidate warning (Nov 2026 brief): a similar open task already
                                exists. Show it and let the RM choose rather than silently reassigning
                                or creating an unexplained second task. */}
                            {duplicateTaskWarning && (
                              <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm space-y-2">
                                <p className="font-semibold text-amber-800">A similar open task already exists</p>
                                <p className="text-amber-800">"{duplicateTaskWarning.title}" — assigned to {duplicateTaskWarning.assigned_to_name || 'someone'}{duplicateTaskWarning.due_date ? `, due ${new Date(duplicateTaskWarning.due_date).toLocaleDateString('en-GB')}` : ''}, status {duplicateTaskWarning.status || 'Open'}.</p>
                                <div className="flex flex-wrap gap-2">
                                  <button type="button" onClick={() => navigate(`/my-actions?action_id=${duplicateTaskWarning.id}`)}
                                    className="px-3 py-2 rounded-lg border border-amber-400 text-amber-800 text-xs font-semibold hover:bg-amber-100">View existing</button>
                                  <button type="button" onClick={() => setDuplicateTaskWarning(null)}
                                    className="px-3 py-2 rounded-lg border border-border text-xs hover:bg-muted">Cancel</button>
                                  <button type="button" onClick={() => allocateTask(true)}
                                    className="px-3 py-2 rounded-lg bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700">Create separate task anyway</button>
                                </div>
                              </div>
                            )}
                            <button
                              onClick={() => allocateTask(false)}
                              disabled={assigningTask || !taskForm.title.trim() || (taskForm.review_requirement === 'EFFECTIVENESS_REQUIRED' && !taskForm.intended_outcome.trim()) || !taskForm.assigned_to || !taskForm.due_date || !resolutionNotes.trim()}
                              title={!resolutionNotes.trim() ? 'Add the rationale above — why is this action needed?' : undefined}
                              className="w-full px-4 py-3 rounded-lg bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 disabled:opacity-50"
                            >
                              {assigningTask ? 'Saving…' : 'Save decision and allocate action'}
                            </button>
                          </div>
                        </details>}
                        </>}
                      </div>
                    )}

                    {lifecycleState(selectedEscalation) === 'resolved' && (
                      <div className="bg-success/20 border border-success p-4 rounded text-sm text-success">
                        <div className="flex items-center gap-2 mb-2">
                          <CheckCircle2 className="w-4 h-4" />
                          <span className="">Resolved</span>
                        </div>
                        <p className=" text-foreground">"{selectedEscalation.resolution_notes}"</p>
                        <p className="mt-2 text-xs opacity-75">
                          Resolved{(selectedEscalation as any).closed_by_name ? ` by ${(selectedEscalation as any).closed_by_name}` : ''}{(() => { const at = (selectedEscalation as any).closed_at || selectedEscalation.resolved_at; return at ? ` on ${new Date(at).toLocaleString('en-GB')}` : ''; })()}
                        </p>
                      </div>
                    )}

                    {/* Corrective actions are the actual delegated work and evidence trail. */}
                    {(selectedEscalation as any).linked_actions?.length > 0 && (
                      <details className="pt-6 border-t border-border group">
                        <summary className="list-none cursor-pointer flex items-center justify-between text-sm font-semibold text-primary mb-3">
                          <span>Corrective action history ({(selectedEscalation as any).linked_actions.length})</span><ChevronDown className="w-4 h-4 transition-transform group-open:rotate-180" />
                        </summary>
                        <div className="space-y-4">
                          {(selectedEscalation as any).linked_actions.map((action: any) => (
                            <div key={action.id} className="text-xs border-l-2 border-primary pl-3 py-1 space-y-1">
                              <p className="font-semibold text-foreground">{action.title}</p>
                              <p className="text-muted-foreground">Owner: {action.assigned_to_name} · Status: {action.status}</p>
                              {action.completed_at && <p className="text-muted-foreground">Completed by {action.completed_by_name} · {new Date(action.completed_at).toLocaleString('en-GB')}</p>}
                              {action.completion_evidence && <p className="text-foreground">Completion evidence: {action.completion_evidence}</p>}
                              {(action.effectiveness_outcome || action.effectiveness) && (
                                <p className="text-foreground">Effectiveness: {action.effectiveness_outcome || action.effectiveness}
                                  {action.effectiveness_reviewed_at ? ` · reviewed ${new Date(action.effectiveness_reviewed_at).toLocaleString('en-GB')}` : ''}
                                </p>
                              )}
                              {action.effectiveness_evidence && <p className="text-foreground">Effectiveness evidence: {action.effectiveness_evidence}</p>}
                            </div>
                          ))}
                        </div>
                      </details>
                    )}

                    {/* Escalation diary / decision history */}
                    {(selectedEscalation as any).actions && (selectedEscalation as any).actions.length > 0 && (
                      <details className="pt-6 border-t border-border group">
                        <summary className="list-none cursor-pointer flex items-center justify-between text-sm font-semibold text-primary mb-3">
                          <span>Escalation decision and communication history ({(selectedEscalation as any).actions.length})</span><ChevronDown className="w-4 h-4 transition-transform group-open:rotate-180" />
                        </summary>
                        <div className="space-y-4">
                          {(selectedEscalation as any).actions.map((action: any, idx: number) => {
                            // Each monitoring review event carries its own complete snapshot (owner,
                            // evidence to watch, trigger, next review) — show it per event, not just the
                            // latest projection, so the history stays whole (monitoring-review brief §2).
                            const m = action.metadata || {};
                            const hasMonitoring = m.monitoring_owner_name || m.monitoring_owner_id || m.monitoring_trigger || m.evidence_to_observe || m.next_review_at;
                            const isLatestMonitoring = hasMonitoring && !(selectedEscalation as any).actions.slice(0, idx).some((a: any) => a.metadata && (a.metadata.monitoring_owner_name || a.metadata.monitoring_trigger || a.metadata.evidence_to_observe || a.metadata.next_review_at));
                            return (
                            <div key={action.id} className="text-xs border-l-2 border-primary pl-3 py-1">
                              <p className=" text-primary">{action.action_type.toUpperCase()}{isLatestMonitoring ? ' · latest monitoring review' : ''}</p>
                              <p className="text-muted-foreground mt-1">{action.description}</p>
                              {hasMonitoring && (
                                <div className="mt-2 space-y-1 text-[11px] text-foreground/80">
                                  <p>Monitoring owner: {m.monitoring_owner_name || (m.monitoring_owner_id ? 'Recorded' : 'Not recorded')}</p>
                                  <p>Evidence to watch: {m.evidence_to_observe || 'Not recorded'}</p>
                                  <p>Trigger for action/escalation: {m.monitoring_trigger || 'Not recorded'}</p>
                                  <p>Next review: {m.next_review_at ? new Date(m.next_review_at).toLocaleDateString('en-GB') : 'Not recorded'}</p>
                                </div>
                              )}
                              <p className="text-[10px] text-muted-foreground mt-1">
                                {action.taken_by_name ? `${action.taken_by_name} · ` : ''}{new Date(action.created_at).toLocaleString('en-GB')}
                              </p>
                            </div>
                            );
                          })}
                        </div>
                      </details>
                    )}
                  </CardContent>
                </Card>

                <div className="bg-muted border-2 border-border p-4 flex items-start gap-3 shadow-sm">
                  <MessageSquare className="w-5 h-5 text-muted-foreground mt-1" />
                  <div>
                    <p className="text-xs  text-muted-foreground uppercase">Communication Log</p>
                    <p className="text-sm text-foreground mt-1">Actions taken here will be logged in the risk history and visible to Registered Managers.</p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="h-full flex flex-col items-center justify-center p-12 border-2 border-dashed border-border rounded-lg text-gray-400">
                <AlertCircle className="w-12 h-12 mb-4 opacity-20" />
                <p className="text-center ">Select an escalation to view details and take action</p>
              </div>
            )}
          </div>
        </div>
      </div>

      <ClosureReviewModal
        open={!!closeTarget}
        target={{ type: "escalation", id: closeTarget?.id || "", title: closeTarget?.title }}
        evidence={resolutionNotes}
        // 14 Dec 2026 field report: closure was blocked outright ("no linked action exists;
        // select the genuine alternative evidence basis") on escalations that DO have linked
        // actions, because this previously used actions_total_count (every linked action,
        // including completion-only ones with no effectiveness requirement) while the server's
        // closure gate (closure.service.ts) checks control_position.total, which counts only
        // effectiveness-bearing actions. An escalation whose actions are all completion-only had
        // actions_total_count > 0 but control_position.total === 0 -- the modal then sent
        // evidence_basis "LINKED_ACTIONS" (since it thought hasLinkedActions was true) and never
        // showed the alternate-basis fields, while the server rejected that exact basis for having
        // no effectiveness-bearing control to point to. Use the same figure the server gates on.
        linkedActionCount={Number((selectedEscalation as any)?.control_position?.total) || 0}
        onCreateOrLinkAction={() => {
          setCloseTarget(null);
          setReviewDecision('action');
          window.setTimeout(() => document.querySelector<HTMLDetailsElement>('[data-escalation-action-form]')?.setAttribute('open', ''), 0);
        }}
        onRateEffectiveness={() => {
          // The effectiveness gate is blocking: take the RM to rate the linked action whose
          // effectiveness isn't finalised yet, on its owning risk's effectiveness section.
          const acts: any[] = (selectedEscalation as any)?.linked_actions || [];
          const needs = acts.find((a: any) => {
            const completed = ['Complete', 'Completed', 'Closed', 'Resolved'].includes(String(a.status)) || !!a.completed_at;
            const finalised = a.effectiveness_outcome && String(a.effectiveness_outcome).toLowerCase() !== 'too early to assess';
            return completed && !finalised;
          }) || acts[0];
          setCloseTarget(null);
          if (needs?.risk_id) navigate(`/risk-register/${needs.risk_id}?section=effectiveness&focus=${needs.id}`);
          else if (needs?.id) navigate(`/effectiveness?focus=${needs.id}`);
          else toast.error('No linked action is available to rate yet.');
        }}
        derivedActionsComplete={
          Number((selectedEscalation as any)?.actions_total_count) > 0
          && Number((selectedEscalation as any)?.actions_completed_count) === Number((selectedEscalation as any)?.actions_total_count)
        }
        controlPosition={(selectedEscalation as any)?.control_position}
        onRejected={() => { if (selectedEscalation) handleSelectEscalation(selectedEscalation); }}
        onViewFailedControl={() => {
          // Route straight to the SPECIFIC failed control named in control_position.current_controls
          // (brief: "use current_controls action_id to target exact failed control") rather than a
          // generic effectiveness screen or the first linked action.
          const cp = (selectedEscalation as any)?.control_position;
          const failed = cp?.current_controls?.find((c: any) => c.outcome === 'Not Effective');
          const acts: any[] = (selectedEscalation as any)?.linked_actions || [];
          const failedAction = acts.find((a: any) => a.id === failed?.action_id);
          setCloseTarget(null);
          if (failedAction?.risk_id) navigate(`/risk-register/${failedAction.risk_id}?section=effectiveness&focus=${failedAction.id}`);
          else if (failed?.action_id) navigate(`/effectiveness?focus=${failed.action_id}`);
          else toast.error('The failed control could not be located.');
        }}
        derivedEffectivenessReviewed={(() => {
          // Use the SAME exemption-aware control position the server-side closure gate uses: a
          // completion-only (exempt) control must not read as "effectiveness not reviewed" (brief 5
          // R4). Effectiveness is satisfied when every effectiveness-bearing control has a final
          // review, or there are no effectiveness-bearing controls at all (N/A).
          const cp = (selectedEscalation as any)?.control_position;
          const actionsComplete = Number((selectedEscalation as any)?.actions_total_count) > 0
            && Number((selectedEscalation as any)?.actions_completed_count) === Number((selectedEscalation as any)?.actions_total_count);
          if (!actionsComplete) return false;
          if (!cp || Number(cp.total || 0) === 0) return true; // no effectiveness-bearing controls → N/A
          return Number(cp.awaiting_final || 0) === 0 && Number(cp.current?.unreviewed || 0) === 0;
        })()}
        onClose={() => setCloseTarget(null)}
        onClosed={(result?: any) => {
          setSelectedEscalation(null);
          loadEscalations();
          // Doctrine: evidence-based closure returns the RM to the linked risk to decide
          // Close / Keep monitoring / Re-escalate — closing the escalation never auto-closes it.
          if (result?.linked_risk_id) setReturnToRisk(result.linked_risk_id);
          else toast.success('Escalation closed with evidence. No continuing risk review was created.');
        }}
      />

      {/* Chapter 5 — escalation closure returns to the linked risk (never ends the workflow). */}
      {returnToRisk && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setReturnToRisk(null)}>
          <div className="bg-card w-full max-w-md rounded-xl shadow-xl border border-border p-6" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-semibold text-foreground mb-1">The escalation has been closed</h3>
            <p className="text-sm text-muted-foreground mb-5">Closing the urgent response does not close the underlying risk. The risk stays under oversight until there is evidence it is genuinely controlled. What next?</p>
            <div className="space-y-2">
              <button onClick={() => { const r = returnToRisk; setReturnToRisk(null); navigate(`/risk-register/${r}`); }}
                className="w-full text-left px-4 py-3 rounded-lg bg-primary text-primary-foreground font-medium">Review the linked risk now</button>
              <button onClick={() => { setReturnToRisk(null); toast.message('Risk kept under monitoring'); }}
                className="w-full text-left px-4 py-3 rounded-lg border-2 border-border hover:bg-muted/40 text-foreground">Keep the risk under monitoring</button>
              <button onClick={() => { const r = returnToRisk; setReturnToRisk(null); navigate(`/risk-register/${r}`); }}
                className="w-full text-left px-4 py-3 rounded-lg border-2 border-amber-300 text-amber-700 hover:bg-amber-50">Re-escalate (open the risk to escalate again)</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

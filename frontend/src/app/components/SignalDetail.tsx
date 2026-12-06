import { useState, useEffect, useRef, Fragment } from "react";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { useNavigate, useParams } from "react-router";
import { ArrowLeft, AlertCircle, Shield, User, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { useAuth } from "@/hooks/useAuth";
import { useConfirmDialog } from "@/hooks/useConfirmDialog";

interface SignalDetail {
  id: string;
  house_id: string;
  house_name: string;
  creator_name: string;
  created_by_name?: string;
  entry_date: string;
  entry_time: string;
  related_person: string;
  service_user_id?: string;
  signal_type: string;
  risk_domain: string[];
  description: string;
  immediate_action: string;
  severity: string;
  has_happened_before: string;
  pattern_concern: string;
  escalation_required: string;
  review_status: string;
  assigned_to?: string | null;
  assigned_to_name?: string | null;
  allocation_is_auto?: boolean;
  prior_occurrences?: number;
  cluster_signal_count?: number;
  cluster_label?: string;
  created_by?: string;
  note_versions?: { id: string; note: string; created_at: string; edited_by_name: string }[];
  typing_corrections?: { id: string; field: string; original_text: string; corrected_text: string; reason: string; created_at: string; corrected_by_name: string }[];
  amendments?: { id: string; field: string; original_value: string; new_value: string; reason: string; created_at: string; amended_by_name: string }[];
  updated_at?: string;
  validity_status?: string;
  validity_reason?: string;
  validity_set_at?: string;
  validity_duplicate_of_id?: string;
}

interface TeamLeaderOption {
  id: string;
  name: string;
}

export function SignalDetail() {
  const navigate = useNavigate();
  const { id } = useParams();
  const { user } = useAuth();
  const { confirm, ConfirmModal } = useConfirmDialog();
  const [signal, setSignal] = useState<SignalDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [activity, setActivity] = useState<any[]>([]);
  const [markingAttention, setMarkingAttention] = useState(false);
  const [teamLeaders, setTeamLeaders] = useState<TeamLeaderOption[]>([]);
  const [reassigning, setReassigning] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  // Typing-error correction (Nov 2026 brief) — a lighter, explicitly-reasoned pathway distinct
  // from "Edit note": limited to non-substantive spelling/punctuation/grammar fixes.
  const [correctingTyping, setCorrectingTyping] = useState(false);
  const [correctionDraft, setCorrectionDraft] = useState("");
  const [correctionReason, setCorrectionReason] = useState("");
  const [savingCorrection, setSavingCorrection] = useState(false);
  const [showPriorWording, setShowPriorWording] = useState(false);
  const correctionSubmissionId = useRef<string | null>(null);
  // Same typing-error correction, but for a recorded Governance Decision's own text — inline in
  // the Direct Governance History table (user-requested, 6 Nov 2026: "recorded items should be
  // editable for corrections like spellings"). Keyed by decision id so only one row edits at a time.
  const [editingDecisionId, setEditingDecisionId] = useState<string | null>(null);
  const [decisionCorrectionDraft, setDecisionCorrectionDraft] = useState("");
  const [decisionCorrectionReason, setDecisionCorrectionReason] = useState("");
  const [savingDecisionCorrection, setSavingDecisionCorrection] = useState(false);
  const decisionCorrectionSubmissionId = useRef<string | null>(null);
  // Substantive amendment (Nov 2026 brief §4) — material-fact change (date/time/severity/
  // category), distinct from both "Edit note" and "Correct typing error". Oversight roles only.
  const [amending, setAmending] = useState(false);
  const [amendField, setAmendField] = useState<"entry_date" | "entry_time" | "severity" | "risk_domain">("severity");
  const [amendValue, setAmendValue] = useState("");
  const [amendReason, setAmendReason] = useState("");
  const [savingAmendment, setSavingAmendment] = useState(false);
  const [showAmendmentHistory, setShowAmendmentHistory] = useState(false);
  const [editingPerson, setEditingPerson] = useState(false);
  const [personDraft, setPersonDraft] = useState("");
  const [savingPerson, setSavingPerson] = useState(false);
  const [serviceUsers, setServiceUsers] = useState<any[]>([]);
  const [monitoringHistory, setMonitoringHistory] = useState<any[]>([]);
  // 5 Dec 2026: who holds the live monitoring task, hand-over history and hand-over control.
  const [monitorOwner, setMonitorOwner] = useState<any>(null);
  const [handoverTo, setHandoverTo] = useState("");
  const [handoverReason, setHandoverReason] = useState("");
  const [handoverBusy, setHandoverBusy] = useState(false);
  const [monitoringNote, setMonitoringNote] = useState("");
  const [monitoringUrgent, setMonitoringUrgent] = useState(false);
  const [monitoringUrgentReason, setMonitoringUrgentReason] = useState("");
  const [savingMonitoringUpdate, setSavingMonitoringUpdate] = useState(false);
  // Generated once per draft, not per click — reused across retries of the SAME attempt so a
  // dropped-connection retry is recognised as the same submission, not a new one.
  const monitoringSubmissionId = useRef<string | null>(null);
  const [validityOpen, setValidityOpen] = useState(false);
  const [validityForm, setValidityForm] = useState({ status: 'DUPLICATE', reason: '', duplicate_of_id: '' });
  const [savingValidity, setSavingValidity] = useState(false);
  const canSetValidity = ["REGISTERED_MANAGER", "DIRECTOR", "ADMIN", "SUPER_ADMIN"].includes(String(user?.role || "").toUpperCase());
  const currentUserId = JSON.parse(localStorage.getItem("user") || "{}").id;
  const canEditNote = !!signal && (
    signal.created_by === currentUserId ||
    signal.assigned_to === currentUserId ||
    ["REGISTERED_MANAGER", "ADMIN", "SUPER_ADMIN", "DIRECTOR"].includes(String(user?.role || "").toUpperCase())
  );

  // Load the service's people so the person can be set/corrected on a signal.
  useEffect(() => {
    if (!signal?.house_id) { setServiceUsers([]); return; }
    apiClient.get(`/houses/${signal.house_id}/service-users`)
      .then((res: any) => { const u = res?.data?.data || res?.data || []; setServiceUsers(Array.isArray(u) ? u : []); })
      .catch(() => setServiceUsers([]));
  }, [signal?.house_id]);

  const savePerson = async () => {
    if (!signal) return;
    setSavingPerson(true);
    try {
      await apiClient.patch(`/pulses/${signal.id}/person`, { service_user_id: personDraft || null });
      toast.success("Person updated");
      setEditingPerson(false);
      loadSignalDetails(signal.id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Failed to update the person");
    } finally {
      setSavingPerson(false);
    }
  };

  const saveNote = async () => {
    if (!signal || !noteDraft.trim()) { toast.error("The note cannot be empty."); return; }
    setSavingNote(true);
    try {
      await apiClient.patch(`/pulses/${signal.id}/note`, { note: noteDraft.trim() });
      toast.success("Observation updated");
      setEditingNote(false);
      loadSignalDetails(signal.id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Failed to update note");
    } finally {
      setSavingNote(false);
    }
  };
  const saveCorrection = async () => {
    if (!signal) return;
    if (!correctionDraft.trim()) { toast.error("The corrected text cannot be empty."); return; }
    if (!correctionReason.trim()) { toast.error("Give a brief reason for this correction."); return; }
    setSavingCorrection(true);
    try {
      if (!correctionSubmissionId.current) correctionSubmissionId.current = `corr-${signal.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await apiClient.post(`/pulses/${signal.id}/correct-typing`, {
        field: "description",
        corrected_text: correctionDraft.trim(),
        reason: correctionReason.trim(),
        expected_updated_at: (signal as any).updated_at,
        client_correction_id: correctionSubmissionId.current,
      });
      toast.success("Typing correction recorded.");
      setCorrectingTyping(false);
      setCorrectionDraft(""); setCorrectionReason("");
      correctionSubmissionId.current = null;
      loadSignalDetails(signal.id);
    } catch (e: any) {
      if (e?.response?.status === 409) {
        toast.error("This signal has changed since you opened it — reload and reapply your correction.");
      } else {
        toast.error(e?.response?.data?.message || e?.message || "Failed to record correction");
      }
    } finally {
      setSavingCorrection(false);
    }
  };

  const saveDecisionCorrection = async (decisionId: string) => {
    if (!decisionCorrectionDraft.trim()) { toast.error("The corrected text cannot be empty."); return; }
    if (!decisionCorrectionReason.trim()) { toast.error("Give a brief reason for this correction."); return; }
    setSavingDecisionCorrection(true);
    try {
      if (!decisionCorrectionSubmissionId.current) decisionCorrectionSubmissionId.current = `corr-${decisionId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await apiClient.post(`/governance-decisions/${decisionId}/correct-typing`, {
        field: "what_is_happening",
        corrected_text: decisionCorrectionDraft.trim(),
        reason: decisionCorrectionReason.trim(),
        client_correction_id: decisionCorrectionSubmissionId.current,
      });
      toast.success("Typing correction recorded.");
      setEditingDecisionId(null);
      setDecisionCorrectionDraft(""); setDecisionCorrectionReason("");
      decisionCorrectionSubmissionId.current = null;
      if (signal) loadSignalDetails(signal.id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Failed to record correction");
    } finally {
      setSavingDecisionCorrection(false);
    }
  };

  const canAmend = ["REGISTERED_MANAGER", "DIRECTOR", "ADMIN", "SUPER_ADMIN"].includes(String(user?.role || "").toUpperCase());
  const saveAmendment = async () => {
    if (!signal) return;
    if (!amendValue.trim()) { toast.error("Enter the new value."); return; }
    if (!amendReason.trim()) { toast.error("Give a clear reason for this amendment."); return; }
    setSavingAmendment(true);
    try {
      await apiClient.post(`/pulses/${signal.id}/amend`, { field: amendField, value: amendValue.trim(), reason: amendReason.trim() });
      toast.success("Amendment recorded.");
      setAmending(false); setAmendValue(""); setAmendReason("");
      loadSignalDetails(signal.id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Failed to record amendment");
    } finally {
      setSavingAmendment(false);
    }
  };

  // Eligibility for direct single-signal promotion is deliberately NARROW: only a lone
  // Critical, or a Safeguarding concern (which cannot wait for a pattern), may become a risk on
  // its own. A single HIGH signal must build toward a pattern first — otherwise every High
  // becomes register noise with no trajectory, which distorts every downstream metric.
  const domainLabel = signal ? (Array.isArray(signal.risk_domain) ? signal.risk_domain[0] : signal.risk_domain) : '';
  const promotable = !!signal && (
    signal.severity === 'Critical' ||
    String(domainLabel || '').toLowerCase().includes('safeguard') ||
    String(signal.signal_type || '').toLowerCase().includes('safeguard')
  );
  const canAllocate = user?.role === 'TEAM_LEADER' || user?.role === 'REGISTERED_MANAGER' || user?.role === 'ADMIN' || user?.role === 'SUPER_ADMIN';

  useEffect(() => {
    if (id) {
      loadSignalDetails(id);
      loadActivity(id);
      loadMonitoringHistory(id);
    }
  }, [id]);

  const loadActivity = async (signalId: string) => {
    try {
      const res: any = await apiClient.get(`/pulses/${signalId}/linked-activity`);
      const list = res?.data?.data ?? res?.data ?? [];
      setActivity(Array.isArray(list) ? list : []);
    } catch { setActivity([]); }
  };

  // Signal Monitoring correction (16 Oct 2026): the monitoring owner (usually a TL) records a
  // factual update here — this is evidence, not a governance decision, and never changes the
  // decision, closes the signal or creates an action. An urgent flag surfaces the RM immediately.
  const loadMonitoringOwner = async (signalId: string) => {
    try {
      const res: any = await apiClient.get(`/pulses/${signalId}/monitoring-owner`);
      const d = res?.data?.data ?? res?.data ?? null;
      setMonitorOwner(d && typeof d === "object" && "active" in d ? d : null);
    } catch { setMonitorOwner(null); }
  };

  const saveHandover = async (toUserId: string) => {
    if (!signal || !toUserId) { toast.error("Choose who is taking over."); return; }
    if (handoverReason.trim().length < 5) { toast.error("Say briefly why the task is being handed over."); return; }
    setHandoverBusy(true);
    try {
      await apiClient.patch(`/pulses/${signal.id}/monitoring-owner`, { owner_id: toUserId, reason: handoverReason.trim() });
      toast.success("Monitoring task handed over — the new owner now has it in My Work.");
      setHandoverTo(""); setHandoverReason("");
      loadMonitoringOwner(signal.id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Failed to hand over the task");
    } finally {
      setHandoverBusy(false);
    }
  };

  const loadMonitoringHistory = async (signalId: string) => {
    loadMonitoringOwner(signalId);
    try {
      const res: any = await apiClient.get(`/pulses/${signalId}/monitoring-history`);
      const list = res?.data?.data ?? res?.data ?? [];
      setMonitoringHistory(Array.isArray(list) ? list : []);
    } catch { setMonitoringHistory([]); }
  };

  const saveMonitoringUpdate = async () => {
    if (!signal || !monitoringNote.trim()) { toast.error("Record a brief factual update first."); return; }
    if (monitoringUrgent && !monitoringUrgentReason.trim()) { toast.error("Say briefly why this needs urgent RM attention."); return; }
    setSavingMonitoringUpdate(true);
    try {
      // Stable reference, reused across retries of the SAME attempt (cleared only after success
      // or when the note is edited again) so a dropped-connection retry returns the existing
      // update instead of recording it twice (17 Oct 2026 findings, P2).
      if (!monitoringSubmissionId.current) monitoringSubmissionId.current = `monupd-${signal.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await apiClient.post(`/pulses/${signal.id}/monitoring-update`, {
        note: monitoringNote.trim(), urgent: monitoringUrgent,
        urgent_reason: monitoringUrgent ? monitoringUrgentReason.trim() : undefined,
        client_submission_id: monitoringSubmissionId.current,
      });
      toast.success(monitoringUrgent ? "Update recorded — RM notified immediately." : "Monitoring update recorded.");
      setMonitoringNote(""); setMonitoringUrgent(false); setMonitoringUrgentReason("");
      monitoringSubmissionId.current = null;
      loadMonitoringHistory(signal.id);
    } catch (e: any) {
      // 21 Nov 2026 live bug report ("Failed to record the update", no further detail): this used
      // to fall back straight to that generic string whenever the request failed without a server
      // response (a timeout, a dropped connection) — the brief's "handle a failed save: explain
      // the error" requires surfacing what actually happened. The draft note is deliberately left
      // in place either way (not cleared) so a retry doesn't lose it.
      const detail = e?.response?.data?.message || e?.message;
      toast.error(detail ? `Failed to record the update: ${detail}` : "Failed to record the update");
    } finally {
      setSavingMonitoringUpdate(false);
    }
  };

  // Evidence-validity correction (17 Oct 2026): mark this specific entry DUPLICATE/
  // ENTERED_IN_ERROR/DISPROVED/PENDING_VALIDATION. This is auditable exclusion from qualifying
  // counts, never deletion — the row and its full history remain visible.
  const saveValidity = async () => {
    if (!signal) return;
    if (validityForm.status !== 'VALID' && validityForm.status !== 'PENDING_VALIDATION' && !validityForm.reason.trim()) {
      toast.error("Give a clear reason — this excludes the entry from qualifying counts."); return;
    }
    if (validityForm.status === 'DUPLICATE' && !validityForm.duplicate_of_id.trim()) {
      toast.error("Enter the ID of the canonical occurrence this duplicates."); return;
    }
    setSavingValidity(true);
    try {
      await apiClient.post(`/pulses/${signal.id}/validity`, {
        status: validityForm.status,
        reason: validityForm.reason.trim() || undefined,
        duplicate_of_id: validityForm.status === 'DUPLICATE' ? validityForm.duplicate_of_id.trim() : undefined,
      });
      toast.success("Validity recorded.");
      setValidityOpen(false); setValidityForm({ status: 'DUPLICATE', reason: '', duplicate_of_id: '' });
      loadSignalDetails(signal.id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Failed to record validity");
    } finally {
      setSavingValidity(false);
    }
  };

  // Chapter 4 — mark this signal for leadership attention (visibility marker, not severity).
  const canMarkAttention = ["TEAM_LEADER", "REGISTERED_MANAGER", "DIRECTOR", "RESPONSIBLE_INDIVIDUAL", "ADMIN", "SUPER_ADMIN"].includes(String(user?.role || "").toUpperCase());
  const markAttention = async () => {
    if (!signal) return;
    const reason = await confirm({ message: "Why does this signal need leadership attention? (a short sentence)", requireReason: true, confirmLabel: "Flag" });
    if (reason === null) return;
    if (!reason.trim()) { toast.error("Please give a clear reason."); return; }
    setMarkingAttention(true);
    try {
      await apiClient.post(`/pulses/${signal.id}/leadership-attention`, { reason: reason.trim() });
      toast.success("Flagged for leadership attention");
      loadSignalDetails(signal.id);
    } catch (e: any) { toast.error(e?.response?.data?.message || "Failed to flag"); }
    finally { setMarkingAttention(false); }
  };

  useEffect(() => {
    if (!canAllocate) return;
    (async () => {
      try {
        const res: any = await apiClient.get('/users/directory?role=TEAM_LEADER');
        const list: any[] = Array.isArray(res?.data?.users) ? res.data.users
          : Array.isArray(res?.data) ? res.data
          : Array.isArray(res) ? res : [];
        setTeamLeaders(list.map((u: any) => ({ id: u.id, name: u.name || `${u.first_name || ''} ${u.last_name || ''}`.trim() })));
      } catch (e: any) {
        // Finding C: surface the failure instead of a silent blank menu.
        console.error('Failed to load Team Leaders', e);
        toast.error("Couldn't load Team Leaders — check role/status.");
        setTeamLeaders([]);
      }
    })();
  }, [canAllocate]);

  const reassignSignal = async (assigned_to: string) => {
    if (!signal || !assigned_to) return;
    setReassigning(true);
    try {
      await apiClient.patch(`/pulses/${signal.id}/assignee`, { assigned_to });
      const picked = teamLeaders.find(t => t.id === assigned_to);
      setSignal({ ...signal, assigned_to, assigned_to_name: picked?.name || signal.assigned_to_name, allocation_is_auto: false });
      toast.success('Signal reallocated');
    } catch (err) {
      toast.error('Failed to reallocate signal');
    } finally {
      setReassigning(false);
    }
  };

  const loadSignalDetails = async (signalId: string) => {
    try {
      setIsLoading(true);
      const res = await apiClient.get(`/pulses/${signalId}`);
      const data = (res.data as any).data || (res.data as any);
      // Sometimes risk_domain is string '{Behaviour}'
      let parsedDomain = data.risk_domain;
      if (typeof parsedDomain === 'string') {
          parsedDomain = parsedDomain.replace('{', '').replace('}', '').split(',');
      }
      setSignal({ ...data, risk_domain: parsedDomain });
    } catch (error) {
      console.error('Failed to load signal details:', error);
      toast.error('Failed to load signal details');
    } finally {
      setIsLoading(false);
    }
  };

  const formatDate = (d: string) => d ? new Date(d).toLocaleDateString('en-GB') : 'N/A';

  if (isLoading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary mx-auto"></div>
          <p className="mt-2 text-muted-foreground">Loading signal details...</p>
        </div>
      </div>
    );
  }

  if (!signal) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <h2 className="text-xl  text-foreground mb-4">Signal record not found</h2>
          <button
            onClick={() => navigate("/dashboard")}
            className="px-4 py-2 bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            Back to Dashboard
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      {ConfirmModal}
      <RoleBasedNavigation />
      <div className="p-6 w-full pt-20">
        <button
          onClick={() => navigate(-1)}
          className="flex items-center gap-2 text-foreground hover:text-muted-foreground transition-colors mb-6 underline "
        >
          <ArrowLeft className="w-4 h-4" />
          Back
        </button>

        <div className="mb-6 flex flex-col md:flex-row justify-between items-start gap-4">
          <div>
            <div className="flex items-center gap-4 mb-2">
              <h1 className="text-3xl  text-foreground tracking-tighter uppercase ">Signal Details</h1>
              <span className={`px-3 py-1 text-sm  flex items-center gap-2 ${
                signal.review_status === 'New' ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'
              }`}>
                <AlertCircle className="w-4 h-4" />
                {signal.review_status}
              </span>
            </div>
            <p className="text-muted-foreground ">
              {signal.house_name} • Logged on {formatDate(signal.entry_date)} at {signal.entry_time.slice(0, 5)}
            </p>
          </div>
          <div className="flex flex-col sm:flex-row gap-3 w-full md:w-auto">
            <div className="bg-card border-2 border-border p-4 shadow-sm flex-1 md:flex-none">
                <span className="text-xs text-muted-foreground  uppercase tracking-wider block mb-1">Submitted By</span>
                <span className="text-foreground  flex items-center gap-2">
                    <User className="w-4 h-4" />
                    {signal.creator_name || signal.created_by_name || 'Team Leader'}
                </span>
                <span className="text-[10px] text-muted-foreground block mt-1">Permanent record — who raised it</span>
            </div>
            <div className="bg-card border-2 border-border p-4 shadow-sm flex-1 md:flex-none md:min-w-[220px]">
                <span className="text-xs text-muted-foreground uppercase tracking-wider block mb-1">Allocated To</span>
                {signal.assigned_to_name ? (
                  <span className="text-foreground flex items-center gap-2">
                    <Shield className="w-4 h-4 text-primary" />
                    {signal.assigned_to_name}
                  </span>
                ) : (
                  <span className="text-warning flex items-center gap-2 text-sm font-medium">
                    <AlertTriangle className="w-4 h-4" /> Unallocated
                  </span>
                )}
                {signal.assigned_to_name && (
                  <span className="text-[10px] text-muted-foreground block mt-1">
                    {signal.allocation_is_auto ? 'Auto-allocated to house Team Leader' : 'Manually allocated'}
                  </span>
                )}
                {canAllocate && teamLeaders.length > 0 && (
                  <select
                    disabled={reassigning}
                    value=""
                    onChange={(e) => reassignSignal(e.target.value)}
                    className="mt-2 w-full text-xs border border-border rounded px-2 py-1 bg-background text-foreground"
                  >
                    <option value="">{signal.assigned_to_name ? 'Reassign to…' : 'Allocate to a Team Leader…'}</option>
                    {teamLeaders.filter(t => t.id !== signal.assigned_to).map(t => (
                      <option key={t.id} value={t.id}>{t.name}</option>
                    ))}
                  </select>
                )}
                {canAllocate && teamLeaders.length === 0 && (
                  <p className="mt-2 text-[11px] text-amber-600">No active Team Leaders found for allocation — check a TL is granted the role, active, and mapped to this service (Admin → Users).</p>
                )}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-8">
            <div className="bg-card border-2 border-border p-4">
                <h3 className="text-xs  text-muted-foreground uppercase mb-1">Signal Type</h3>
                <p className="text-lg  text-foreground">{signal.signal_type}</p>
            </div>
            <div className="bg-card border-2 border-border p-4">
                <h3 className="text-xs  text-muted-foreground uppercase mb-1">Severity</h3>
                <p className={`text-lg  ${signal.severity === 'High' || signal.severity === 'Critical' ? 'text-destructive' : 'text-foreground'}`}>
                    {signal.severity}
                </p>
            </div>
            <div className="bg-card border-2 border-border p-4">
                <h3 className="text-xs  text-muted-foreground uppercase mb-1">Immediate escalation at recording</h3>
                <p className="text-lg  text-foreground">{signal.escalation_required || 'None recorded'}</p>
            </div>
            <div className="bg-card border-2 border-border p-4">
                <div className="flex items-center justify-between mb-1">
                    <h3 className="text-xs text-muted-foreground uppercase">Related Person</h3>
                    {canEditNote && !editingPerson && (
                        <button onClick={() => { setPersonDraft(signal.service_user_id || ""); setEditingPerson(true); }}
                            className="text-xs text-primary font-medium hover:underline">Edit</button>
                    )}
                </div>
                {editingPerson ? (
                    <div>
                        <select value={personDraft} onChange={(e) => setPersonDraft(e.target.value)}
                            className="w-full border-2 border-primary bg-background p-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary">
                            <option value="">— Not about a specific person —</option>
                            {serviceUsers.map((u: any) => <option key={u.id} value={u.id}>{u.display_name}</option>)}
                        </select>
                        <div className="flex justify-end gap-2 mt-2">
                            <button onClick={() => setEditingPerson(false)} className="px-3 py-1.5 border-2 border-border text-xs hover:bg-muted">Cancel</button>
                            <button onClick={savePerson} disabled={savingPerson} className="px-3 py-1.5 bg-primary text-primary-foreground text-xs disabled:opacity-50">{savingPerson ? "Saving…" : "Save"}</button>
                        </div>
                        {serviceUsers.length === 0 && <p className="text-[11px] text-muted-foreground mt-1">No people are recorded for this service yet.</p>}
                    </div>
                ) : (
                    <p className="text-lg text-foreground">{signal.related_person || 'N/A'}</p>
                )}
            </div>
        </div>

        <div className="space-y-6 pb-20">
            <div className="bg-card border-2 border-border p-6">
                <div className="flex items-center justify-between mb-4">
                    <h2 className="text-xl  flex items-center gap-2">
                        <Shield className="w-5 h-5 text-primary" />
                        Observation Details
                    </h2>
                    {canEditNote && !editingNote && !correctingTyping && (
                        <div className="flex items-center gap-3">
                            <button onClick={() => { setCorrectionDraft(signal.description || ""); setCorrectionReason(""); setCorrectingTyping(true); }}
                                className="text-sm text-amber-700 font-medium hover:underline">Correct typing error</button>
                            <button onClick={() => { setNoteDraft(signal.description || ""); setEditingNote(true); }}
                                className="text-sm text-primary font-medium hover:underline">Edit note</button>
                        </div>
                    )}
                </div>

                {editingNote ? (
                    <div>
                        <textarea value={noteDraft} onChange={(e) => setNoteDraft(e.target.value)} rows={5}
                            className="w-full border-2 border-primary bg-background p-3 text-base resize-none focus:outline-none focus:ring-2 focus:ring-primary" />
                        <div className="flex justify-end gap-2 mt-2">
                            <button onClick={() => setEditingNote(false)} className="px-4 py-2 border-2 border-border text-sm hover:bg-muted">Cancel</button>
                            <button onClick={saveNote} disabled={savingNote} className="px-4 py-2 bg-primary text-primary-foreground text-sm hover:bg-primary/90 disabled:opacity-50">{savingNote ? "Saving…" : "Save update"}</button>
                        </div>
                        <p className="text-xs text-muted-foreground mt-1">Your update is added on top; the previous note is kept below as history.</p>
                    </div>
                ) : correctingTyping ? (
                    <div className="rounded-r border-l-4 border-amber-500 bg-amber-50 dark:bg-amber-950/20 p-4">
                        <p className="text-xs text-amber-800 dark:text-amber-300 mb-2">
                            Use this only for spelling, punctuation or grammar that doesn't change the meaning (e.g. "competancy" → "competency").
                            A material-fact change (person, date, severity, category, or anything that changes what happened) needs a separate amendment, not this.
                        </p>
                        <textarea value={correctionDraft} onChange={(e) => setCorrectionDraft(e.target.value)} rows={5}
                            className="w-full border-2 border-amber-500 bg-background p-3 text-base resize-none focus:outline-none focus:ring-2 focus:ring-amber-500" />
                        <input value={correctionReason} onChange={(e) => setCorrectionReason(e.target.value)}
                            placeholder="Brief reason for this correction (required)"
                            className="w-full mt-2 border-2 border-amber-300 bg-background p-2.5 text-sm focus:outline-none" />
                        <div className="flex justify-end gap-2 mt-2">
                            <button onClick={() => setCorrectingTyping(false)} className="px-4 py-2 border-2 border-border text-sm hover:bg-muted">Cancel</button>
                            <button onClick={saveCorrection} disabled={savingCorrection} className="px-4 py-2 bg-amber-600 text-white text-sm hover:bg-amber-700 disabled:opacity-50">{savingCorrection ? "Saving…" : "Save correction"}</button>
                        </div>
                    </div>
                ) : (
                    <>
                        {/* Current observation — the latest version, blue-highlighted. */}
                        <div className="bg-blue-50 dark:bg-blue-950/30 p-4 border-l-4 border-blue-500 rounded-r">
                            <div className="flex items-center gap-2 flex-wrap">
                                <p className="text-foreground text-lg whitespace-pre-line flex-1">{signal.description}</p>
                                {signal.typing_corrections && signal.typing_corrections.length > 0 && (
                                    <span className="text-[10px] font-semibold uppercase tracking-wide px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 shrink-0">Corrected</span>
                                )}
                            </div>
                            {signal.note_versions && signal.note_versions.length > 0 && (
                                <p className="text-[11px] text-muted-foreground mt-2">
                                    {signal.note_versions[0].edited_by_name} · {new Date(signal.note_versions[0].created_at).toLocaleString('en-GB')}
                                    {signal.note_versions.length > 1 ? ' · current version' : ''}
                                </p>
                            )}
                            {signal.typing_corrections && signal.typing_corrections.length > 0 && (
                                <button onClick={() => setShowPriorWording((o) => !o)} className="text-[11px] text-amber-700 font-medium hover:underline mt-1">
                                    {showPriorWording ? "Hide prior wording" : "View prior wording / correction history"}
                                </button>
                            )}
                        </div>

                        {/* Typing-correction trail — original text, who corrected it, when and why. Never
                            overwritten; this is additional to (not a replacement for) note_versions above. */}
                        {showPriorWording && signal.typing_corrections && signal.typing_corrections.length > 0 && (
                            <div className="mt-3 space-y-2">
                                <p className="text-xs uppercase tracking-wide text-muted-foreground">Typing corrections</p>
                                {signal.typing_corrections.map((c) => (
                                    <div key={c.id} className="bg-amber-50/60 dark:bg-amber-950/10 p-3 border-l-4 border-amber-300 rounded-r text-sm">
                                        <p className="text-muted-foreground"><span className="font-medium text-foreground">Original: </span><span className="line-through decoration-muted-foreground/40">{c.original_text}</span></p>
                                        <p className="text-foreground mt-1"><span className="font-medium">Corrected to: </span>{c.corrected_text}</p>
                                        <p className="text-xs text-muted-foreground mt-1">Reason: {c.reason}</p>
                                        <p className="text-[10px] text-muted-foreground mt-1">{c.corrected_by_name} · {new Date(c.created_at).toLocaleString('en-GB')}</p>
                                    </div>
                                ))}
                            </div>
                        )}

                        {/* Previous versions — greyed history trail (newest first). */}
                        {signal.note_versions && signal.note_versions.length > 1 && (
                            <div className="mt-4 space-y-2">
                                <p className="text-xs uppercase tracking-wide text-muted-foreground">Previous versions</p>
                                {signal.note_versions.slice(1).map((v) => (
                                    <div key={v.id} className="bg-muted/40 p-3 border-l-4 border-border rounded-r opacity-70">
                                        <p className="text-sm text-muted-foreground whitespace-pre-line line-through decoration-muted-foreground/40">{v.note}</p>
                                        <p className="text-[10px] text-muted-foreground mt-1">Edited by {v.edited_by_name} · {new Date(v.created_at).toLocaleString('en-GB')}</p>
                                    </div>
                                ))}
                            </div>
                        )}
                    </>
                )}
            </div>

            {/* Substantive amendment (Nov 2026 brief §4) — a material-fact change (incident
                date/time, severity, category) changes what happened or what it means, so it goes
                through this separate, reasoned, reassessment-aware pathway — never the typing
                correction above. Oversight roles only. */}
            {canAmend && (
              <div className="bg-card border-2 border-border p-6">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-xl flex items-center gap-2"><AlertTriangle className="w-5 h-5 text-amber-600" />Material Facts</h2>
                  {!amending && (
                    <button onClick={() => { setAmendField("severity"); setAmendValue(""); setAmendReason(""); setAmending(true); }}
                      className="text-sm text-amber-700 font-medium hover:underline">Amend a material fact</button>
                  )}
                </div>
                <dl className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                  <div><dt className="text-xs text-muted-foreground uppercase">Incident date</dt><dd className="text-foreground">{formatDate(signal.entry_date)}</dd></div>
                  <div><dt className="text-xs text-muted-foreground uppercase">Incident time</dt><dd className="text-foreground">{signal.entry_time?.slice(0, 5)}</dd></div>
                  <div><dt className="text-xs text-muted-foreground uppercase">Severity</dt><dd className="text-foreground">{signal.severity}</dd></div>
                  <div><dt className="text-xs text-muted-foreground uppercase">Category</dt><dd className="text-foreground">{Array.isArray(signal.risk_domain) ? signal.risk_domain.join(', ') : signal.risk_domain}</dd></div>
                </dl>
                {amending && (
                  <div className="mt-4 rounded-r border-l-4 border-amber-500 bg-amber-50 dark:bg-amber-950/20 p-4">
                    <p className="text-xs text-amber-800 dark:text-amber-300 mb-3">
                      This changes what happened or what it means (e.g. "no medication missed" → "medication missed") — not a spelling fix. The earlier value and this reason are kept permanently; the original signed-off decision is not altered.
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <select value={amendField} onChange={(e) => { setAmendField(e.target.value as any); setAmendValue(""); }}
                        className="w-full border-2 border-amber-300 bg-background p-2.5 text-sm focus:outline-none">
                        <option value="severity">Severity</option>
                        <option value="risk_domain">Category</option>
                        <option value="entry_date">Incident date</option>
                        <option value="entry_time">Incident time</option>
                      </select>
                      {amendField === "severity" ? (
                        <select value={amendValue} onChange={(e) => setAmendValue(e.target.value)} className="w-full border-2 border-amber-500 bg-background p-2.5 text-sm focus:outline-none">
                          <option value="">Select new severity…</option>
                          <option value="Low">Low</option>
                          <option value="Moderate">Moderate</option>
                          <option value="High">High</option>
                          <option value="Critical">Critical</option>
                        </select>
                      ) : amendField === "entry_date" ? (
                        <input type="date" value={amendValue} onChange={(e) => setAmendValue(e.target.value)} className="w-full border-2 border-amber-500 bg-background p-2.5 text-sm focus:outline-none" />
                      ) : amendField === "entry_time" ? (
                        <input type="time" value={amendValue} onChange={(e) => setAmendValue(e.target.value)} className="w-full border-2 border-amber-500 bg-background p-2.5 text-sm focus:outline-none" />
                      ) : (
                        <input type="text" value={amendValue} onChange={(e) => setAmendValue(e.target.value)} placeholder="New category" className="w-full border-2 border-amber-500 bg-background p-2.5 text-sm focus:outline-none" />
                      )}
                    </div>
                    <input value={amendReason} onChange={(e) => setAmendReason(e.target.value)}
                      placeholder="Reason for this amendment (required)"
                      className="w-full mt-2 border-2 border-amber-300 bg-background p-2.5 text-sm focus:outline-none" />
                    <div className="flex justify-end gap-2 mt-2">
                      <button onClick={() => setAmending(false)} className="px-4 py-2 border-2 border-border text-sm hover:bg-muted">Cancel</button>
                      <button onClick={saveAmendment} disabled={savingAmendment} className="px-4 py-2 bg-amber-600 text-white text-sm hover:bg-amber-700 disabled:opacity-50">{savingAmendment ? "Saving…" : "Save amendment"}</button>
                    </div>
                  </div>
                )}
                {signal.amendments && signal.amendments.length > 0 && (
                  <div className="mt-3">
                    <button onClick={() => setShowAmendmentHistory((o) => !o)} className="text-[11px] text-amber-700 font-medium hover:underline">
                      {showAmendmentHistory ? "Hide amendment history" : `View amendment history (${signal.amendments.length})`}
                    </button>
                    {showAmendmentHistory && (
                      <div className="mt-2 space-y-2">
                        {signal.amendments.map((a) => (
                          <div key={a.id} className="bg-amber-50/60 dark:bg-amber-950/10 p-3 border-l-4 border-amber-300 rounded-r text-sm">
                            <p className="text-foreground"><span className="font-medium">{a.field.replace(/_/g, ' ')}: </span><span className="line-through decoration-muted-foreground/40 text-muted-foreground">{a.original_value}</span> → {a.new_value}</p>
                            <p className="text-xs text-muted-foreground mt-1">Reason: {a.reason}</p>
                            <p className="text-[10px] text-muted-foreground mt-1">{a.amended_by_name} · {new Date(a.created_at).toLocaleString('en-GB')}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {signal.immediate_action && (
                <div className="bg-card border-2 border-border p-6">
                    <h2 className="text-xl  flex items-center gap-2 mb-4">
                        <AlertTriangle className="w-5 h-5 text-warning" />
                        Immediate Action Taken
                    </h2>
                    <p className="text-foreground">{signal.immediate_action}</p>
                </div>
            )}

            <div className="bg-card border-2 border-border p-6 flex justify-between">
               <div>
                  <h3 className="text-sm  text-muted-foreground uppercase">Pattern Concern</h3>
                  {(signal as any).cluster_promoted_risk_id ? (
                    // The pattern has already been promoted — this signal is now evidence on a live
                    // risk, not a pattern still awaiting a decision. Point to the risk, don't imply
                    // it still needs promoting.
                    <button
                      onClick={() => navigate(`/risks/${(signal as any).cluster_promoted_risk_id}`)}
                      className="text-lg text-primary font-semibold underline underline-offset-2 text-left"
                    >
                      Already a registered risk — view it →
                    </button>
                  ) : (signal.cluster_signal_count ?? 0) >= 2 ? (
                    <p className="text-lg text-amber-600 font-semibold">Part of a {signal.cluster_signal_count}-signal pattern{signal.pattern_concern && signal.pattern_concern !== "None" ? ` · ${signal.pattern_concern}` : ""}</p>
                  ) : signal.evaluation_status === "FAILED" ? (
                    // Evaluation recovery (17 Oct v3 findings) — a failed/incomplete automated
                    // evaluation must never read the same as a genuine "no pattern found".
                    <p className="text-lg text-red-600 font-semibold">Automated pattern evaluation failed — not yet checked</p>
                  ) : signal.evaluation_status === "PENDING" || signal.evaluation_status === "PROCESSING" ? (
                    <p className="text-lg text-muted-foreground">Pattern evaluation in progress…</p>
                  ) : (
                    <p className="text-lg ">{signal.pattern_concern && signal.pattern_concern !== "None" ? signal.pattern_concern : "Not yet part of a pattern"}</p>
                  )}
               </div>
               <div>
                  <h3 className="text-sm  text-muted-foreground uppercase">Happened Before</h3>
                  {(signal.prior_occurrences ?? 0) > 0 ? (
                    <p className="text-lg text-amber-600 font-semibold">Yes — {signal.prior_occurrences} prior signal{signal.prior_occurrences === 1 ? "" : "s"}</p>
                  ) : (
                    <p className="text-lg ">{signal.has_happened_before || "No"}<span className="text-xs text-muted-foreground ml-1">(no earlier signals on record)</span></p>
                  )}
               </div>
               <div>
                  <h3 className="text-sm  text-muted-foreground uppercase">Risk Domains</h3>
                  <p className="text-lg ">{Array.isArray(signal.risk_domain) ? signal.risk_domain.join(', ') : signal.risk_domain}</p>
               </div>
            </div>
            
            {/* P2 correction (23 Oct 2026 developer corrections): "Hidden promotion control" --
                this was gated on review_status === 'New' only, so a Critical/Safeguarding signal
                that had already been through monitoring or a governance review (review_status
                'Monitoring' or 'Reviewed') lost access to direct promotion entirely, even though it
                was never promoted and remains eligible. 'Linked'/'Closed' stay excluded -- those
                mean it was already promoted (direct or via pattern) or closed without promotion,
                either of which needs its own reassessment flow, not this control. */}
            {['New', 'Monitoring', 'Reviewed'].includes(signal.review_status) && user?.role !== 'TEAM_LEADER' && (
              <div className="flex justify-end gap-4 mt-8">
                {/* Show Promote to Serious Incident only for critical signals */}
                {signal.severity && signal.severity.toLowerCase() === 'critical' && (
                  <button 
                  onClick={() => {
                    navigate('/incidents', { state: { 
                      fromSignal: true,
                      signalId: signal.id,
                      title: `Serious Incident: ${signal.signal_type} - ${signal.related_person}`,
                      description: signal.description,
                      immediate_action: signal.immediate_action,
                      // Use raw severity from database as it matches Incident Hub enum
                      severity: signal.severity,
                      signalType: signal.signal_type.toLowerCase() === 'behaviour' ? 'behavioral' : 
                            signal.signal_type.toLowerCase() === 'medication' ? 'medication' : 'other',
                      houseId: signal.house_id
                    }});
                    toast.info('Transitioning to Incident Case Hub for promotion...');
                  }}
                  className="bg-destructive text-destructive-foreground px-6 py-3  hover:bg-destructive/90 transition-colors flex items-center gap-2"
                >
                  <AlertTriangle className="w-4 h-4" />
                  Promote to Serious Incident
                  </button>
                )}

                {/* Promote to Risk — single serious signal (High/Critical/Safeguarding)
                    becomes a formal risk via the documented critical-exception path. The
                    signal is carried across as the risk's first evidence. Other signals
                    must build toward their pattern first (doctrine: Signal → Pattern → Risk). */}
                {promotable ? (
                  <button
                    disabled={promoting}
                    onClick={async () => {
                      setPromoting(true);
                      try {
                        const res = await apiClient.post('/risks/promote', {
                          source_pulse_id: signal.id,
                          title: `Risk: ${domainLabel || signal.signal_type}${signal.related_person ? ' — ' + signal.related_person : ''}`,
                          description: signal.description,
                          severity: ['High', 'Critical'].includes(signal.severity) ? signal.severity : 'High',
                        });
                        const newRisk = (res.data as any).data;
                        toast.success('Signal promoted to a formal risk — carried across as its first evidence');
                        if (newRisk?.id) navigate(`/risks/${newRisk.id}`); else navigate('/risk-register');
                      } catch (err: any) {
                        toast.error(err?.response?.data?.message || 'Failed to promote signal to risk');
                      } finally {
                        setPromoting(false);
                      }
                    }}
                    className="bg-primary text-primary-foreground px-6 py-3 hover:bg-primary/90 transition-colors disabled:opacity-50 flex items-center gap-2"
                  >
                    <Shield className="w-4 h-4" />
                    {promoting ? 'Promoting…' : 'Promote to Risk'}
                  </button>
                ) : (
                  <div className="text-right max-w-sm">
                    <p className="text-sm text-muted-foreground">
                      This signal builds toward its <span className="font-medium text-foreground">pattern</span>. Promote from the cluster once it reaches the threshold — only a <span className="font-medium text-foreground">Critical</span> signal or a <span className="font-medium text-foreground">Safeguarding</span> concern can become a risk on its own. A High signal must form a pattern first.
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* Evidence-validity correction (17 Oct 2026): shows a clear badge when this entry is
                excluded from qualifying counts, and the control to set/change it. VALID and
                PENDING_VALIDATION are not flagged here — they remain ordinary qualifying evidence. */}
            {signal?.validity_status && !['VALID', 'PENDING_VALIDATION'].includes(signal.validity_status) && (
              <div className="mt-6 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
                <p className="font-semibold text-amber-800">Excluded from qualifying counts — {signal.validity_status.replace(/_/g, ' ').toLowerCase()}</p>
                {signal.validity_reason && <p className="text-amber-800 mt-1">{signal.validity_reason}</p>}
                <p className="text-xs text-amber-700 mt-1">This record is never deleted and remains visible in full history. {signal.validity_set_at ? `Set ${new Date(signal.validity_set_at).toLocaleDateString('en-GB')}.` : ''}</p>
              </div>
            )}
            {signal?.validity_status === 'PENDING_VALIDATION' && (
              <div className="mt-6 rounded-lg border border-slate-300 bg-slate-50 p-3 text-sm">
                <p className="font-semibold text-slate-700">Pending validation</p>
                <p className="text-xs text-slate-600 mt-1">Still counts as qualifying evidence while this is unresolved — urgent review is not delayed by it.</p>
              </div>
            )}
            {canSetValidity && (
              <div className="mt-6">
                {!validityOpen ? (
                  <button onClick={() => setValidityOpen(true)} className="text-xs font-medium text-muted-foreground border border-border rounded-lg px-3 py-1.5 hover:bg-muted">
                    {signal?.validity_status && signal.validity_status !== 'VALID' ? 'Change validity' : 'Mark as duplicate / error / disproved'}
                  </button>
                ) : (
                  <div className="rounded-lg border border-border p-3 space-y-2">
                    <p className="text-xs text-muted-foreground">A workflow decision is not a decision about whether this happened — this only affects whether it counts as qualifying evidence. The entry is never deleted.</p>
                    <select value={validityForm.status} onChange={(e) => setValidityForm({ ...validityForm, status: e.target.value })} className="w-full rounded-lg border border-border p-2 text-sm bg-background">
                      <option value="DUPLICATE">Duplicate of another entry</option>
                      <option value="ENTERED_IN_ERROR">Entered in error</option>
                      <option value="DISPROVED">Disproved</option>
                      <option value="PENDING_VALIDATION">Pending validation</option>
                      <option value="VALID">Valid (restore as qualifying evidence)</option>
                    </select>
                    {validityForm.status === 'DUPLICATE' && (
                      <input value={validityForm.duplicate_of_id} onChange={(e) => setValidityForm({ ...validityForm, duplicate_of_id: e.target.value })} placeholder="ID of the canonical occurrence this duplicates" className="w-full rounded-lg border border-border p-2 text-sm bg-background" />
                    )}
                    {validityForm.status !== 'VALID' && validityForm.status !== 'PENDING_VALIDATION' && (
                      <textarea value={validityForm.reason} onChange={(e) => setValidityForm({ ...validityForm, reason: e.target.value })} placeholder="Reason (required)" className="w-full min-h-[60px] rounded-lg border border-border p-2 text-sm bg-background" />
                    )}
                    <div className="flex justify-end gap-2">
                      <button onClick={() => setValidityOpen(false)} className="px-3 py-1.5 rounded-lg border border-border text-xs">Cancel</button>
                      <button onClick={saveValidity} disabled={savingValidity} className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-semibold disabled:opacity-50">{savingValidity ? "Saving…" : "Save"}</button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Signal Monitoring correction (16 Oct 2026): the monitoring owner records factual
                updates here. Shown whenever the signal is under an active Monitor decision —
                the backend enforces that only the named owner (or RM/Admin oversight) can post. */}
            {signal?.review_status === 'Monitoring' && (
              <div className="mt-8 border-t border-border pt-6">
                <h3 className="text-lg font-semibold text-purple-700 mb-1">Monitoring Update</h3>
                <p className="text-xs text-muted-foreground mb-4">Record what you have observed while monitoring this signal. This is factual evidence — it does not close the signal or change the governance decision. The Registered Manager reviews this at the scheduled review point, or immediately if you flag it urgent.</p>
                {/* 5 Dec 2026: anyone opening the signal can see who holds the task now and every hand-over. */}
                {monitorOwner?.active && (
                  <div className="rounded-lg border border-purple-200 bg-purple-50/60 p-3 mb-4 text-sm">
                    <div className="text-foreground">
                      <span className="text-xs uppercase tracking-wide text-muted-foreground">Monitoring owner</span>{' '}
                      <strong>{monitorOwner.owner_name || 'Not named'}</strong>{monitorOwner.is_me ? ' (you)' : ''}
                      {monitorOwner.due_at && <span className="text-muted-foreground"> · review due {new Date(monitorOwner.due_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}</span>}
                    </div>
                    {Array.isArray(monitorOwner.changes) && monitorOwner.changes.length > 0 && (
                      <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                        {monitorOwner.changes.map((c: any) => (
                          <li key={c.id}>
                            Handed from {c.from_name || 'unassigned'} to <span className="text-foreground">{c.to_name || 'unknown'}</span> by {c.changed_by_name || 'unknown'} · {new Date(c.created_at).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })} — {c.reason}
                          </li>
                        ))}
                      </ul>
                    )}
                    {monitorOwner.can_reassign && (
                      <div className="mt-3 pt-3 border-t border-purple-200 space-y-2">
                        <div className="text-xs font-semibold text-purple-800">Owner not available? Hand over or pick up this task</div>
                        <input type="text" value={handoverReason} onChange={(e) => setHandoverReason(e.target.value)}
                          placeholder="Reason (required), e.g. Kuda on leave until 12 Dec"
                          className="w-full p-2 border border-border rounded bg-background text-sm" />
                        <div className="flex flex-wrap gap-2">
                          {!monitorOwner.is_me && Array.isArray(monitorOwner.eligible_owners) && monitorOwner.eligible_owners.some((u: any) => String(u.id) === String(user?.id)) && (
                            <button type="button" disabled={handoverBusy} onClick={() => saveHandover(String(user?.id))} className="px-3 py-1.5 rounded bg-purple-700 text-white text-sm disabled:opacity-50">Pick up — assign to me</button>
                          )}
                          <select value={handoverTo} onChange={(e) => setHandoverTo(e.target.value)} className="p-2 border border-border rounded bg-background text-sm">
                            <option value="">Hand over to…</option>
                            {(monitorOwner.eligible_owners || []).filter((u: any) => String(u.id) !== String(monitorOwner.owner_id)).map((u: any) => (
                              <option key={u.id} value={u.id}>{u.name || 'Unnamed'} ({String(u.role || '').replace(/_/g, ' ').toLowerCase()})</option>
                            ))}
                          </select>
                          <button type="button" disabled={handoverBusy || !handoverTo} onClick={() => saveHandover(handoverTo)} className="px-3 py-1.5 rounded border border-purple-300 text-purple-800 text-sm hover:bg-purple-100 disabled:opacity-50">{handoverBusy ? 'Saving…' : 'Hand over'}</button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {monitoringHistory.length > 0 && (
                  <div className="space-y-2 mb-4">
                    {monitoringHistory.map((u) => (
                      <div key={u.id} className={`rounded-lg border p-3 text-sm ${u.urgent ? 'border-amber-300 bg-amber-50' : 'border-border bg-muted/20'}`}>
                        {u.urgent && <div className="text-xs font-semibold text-amber-700 mb-1">Urgent — {u.urgent_reason || 'flagged for RM attention'}</div>}
                        <div className="text-foreground">{u.note}</div>
                        <div className="text-xs text-muted-foreground mt-1">{u.author_name || 'Unknown'} · {new Date(u.created_at).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</div>
                      </div>
                    ))}
                  </div>
                )}
                <textarea
                  value={monitoringNote}
                  onChange={(e) => setMonitoringNote(e.target.value)}
                  placeholder="What did you observe? (factual update)"
                  className="w-full min-h-[80px] rounded-lg border border-border p-3 text-sm bg-background placeholder:text-slate-500 placeholder:opacity-100 dark:placeholder:text-slate-400"
                />
                <label className="flex items-center gap-2 mt-3 text-sm">
                  <input type="checkbox" checked={monitoringUrgent} onChange={(e) => setMonitoringUrgent(e.target.checked)} />
                  This needs the Registered Manager's attention now, before the scheduled review
                </label>
                {monitoringUrgent && (
                  <input
                    value={monitoringUrgentReason}
                    onChange={(e) => setMonitoringUrgentReason(e.target.value)}
                    placeholder="Briefly, why does this need attention now?"
                    className="w-full mt-2 rounded-lg border border-amber-300 p-2.5 text-sm bg-background"
                  />
                )}
                <button
                  onClick={saveMonitoringUpdate}
                  disabled={savingMonitoringUpdate}
                  className="mt-3 bg-primary text-primary-foreground px-5 py-2.5 rounded-lg text-sm font-medium hover:bg-primary/90 disabled:opacity-50"
                >
                  {savingMonitoringUpdate ? 'Saving…' : monitoringUrgent ? 'Record update & notify RM' : 'Record monitoring update'}
                </button>
              </div>
            )}

            {/* Chapter 4 — leadership attention marker + Linked Governance Activity */}
            <div className="mt-8 border-t border-border pt-6">
              <div className="flex items-center justify-between gap-3 mb-4">
                <div className="flex items-center gap-2">
                  <h3 className="text-lg font-semibold text-foreground">Direct Governance History</h3>
                  {(signal as any).leadership_attention && (
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 font-medium">Leadership attention</span>
                  )}
                </div>
                {canMarkAttention && !(signal as any).leadership_attention && (
                  <button onClick={markAttention} disabled={markingAttention}
                    className="text-sm text-amber-700 border border-amber-300 rounded-lg px-3 py-1.5 hover:bg-amber-50 disabled:opacity-50">
                    {markingAttention ? "Flagging…" : "Flag for leadership attention"}
                  </button>
                )}
              </div>
              <p className="text-xs text-muted-foreground mb-4">This is the direct history of this signal only. Wider pattern/risk context is not mixed into this timeline. Downstream actions, effectiveness reviews and escalations appear only when directly linked to this signal.</p>
              {activity.length === 0 ? (
                <p className="text-sm text-muted-foreground">No direct governance records yet. A decision, action or escalation created directly from this signal will appear here.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead><tr className="text-left text-[11px] uppercase text-muted-foreground border-b border-border">
                      <th className="py-2 pr-3">Record</th><th className="pr-3">Relationship</th><th className="pr-3">Detail</th><th className="pr-3">Governance Decision</th><th>Date recorded</th>
                    </tr></thead>
                    <tbody>
                      {activity.map((a: any, i: number) => {
                        const isMonitor = a.record === 'Governance Decision' && a.governanceDecision === 'Monitor';
                        return (
                        <Fragment key={i}>
                        <tr className={`border-b border-border/50 ${a.link ? "cursor-pointer hover:bg-muted/40" : ""}`} onClick={() => a.link && navigate(a.link)}>
                          <td className="py-2.5 pr-3 font-medium text-foreground whitespace-nowrap">{a.record}</td>
                          <td className="pr-3 text-muted-foreground whitespace-nowrap">{a.relationship}</td>
                          <td className="pr-3 text-foreground align-top">
                            {a.record === 'Governance Decision' && editingDecisionId === a.id ? (
                              <div className="space-y-1.5 min-w-[260px]" onClick={(e) => e.stopPropagation()}>
                                <textarea value={decisionCorrectionDraft} onChange={(e) => setDecisionCorrectionDraft(e.target.value)} rows={3}
                                  className="w-full text-xs p-2 rounded-lg border border-border bg-background" />
                                <input value={decisionCorrectionReason} onChange={(e) => setDecisionCorrectionReason(e.target.value)}
                                  placeholder="Reason for correction (e.g. spelling)" className="w-full text-xs p-2 rounded-lg border border-border bg-background" />
                                <div className="flex gap-2">
                                  <button type="button" disabled={savingDecisionCorrection} onClick={() => saveDecisionCorrection(a.id)}
                                    className="text-[11px] font-semibold px-2.5 py-1 rounded-lg bg-primary text-primary-foreground disabled:opacity-50">
                                    {savingDecisionCorrection ? "Saving…" : "Save correction"}
                                  </button>
                                  <button type="button" onClick={() => { setEditingDecisionId(null); setDecisionCorrectionDraft(""); setDecisionCorrectionReason(""); }}
                                    className="text-[11px] px-2.5 py-1 rounded-lg border border-border">
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex items-start gap-2">
                                <span>{a.label}</span>
                                {a.record === 'Governance Decision' && canAmend && (
                                  <button type="button" onClick={(e) => { e.stopPropagation(); setEditingDecisionId(a.id); setDecisionCorrectionDraft(a.label || ""); setDecisionCorrectionReason(""); }}
                                    className="text-[10px] text-primary hover:underline shrink-0" title="Correct a spelling/typing mistake in this decision's text">
                                    Edit
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="pr-3 whitespace-nowrap">
                            {a.status}
                            {a.workflowState && a.workflowState !== a.status && (
                              <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground align-middle">{a.workflowState}</span>
                            )}
                          </td>
                          <td className="text-muted-foreground whitespace-nowrap">{a.at ? new Date(a.at).toLocaleDateString("en-GB", { day: "2-digit", month: "short" }) : "—"}</td>
                        </tr>
                        {isMonitor && (
                          <tr className="border-b border-border/50 bg-muted/20">
                            <td colSpan={5} className="px-3 py-2.5">
                              <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs">
                                {a.reason && (<><dt className="text-muted-foreground">Reason</dt><dd className="text-foreground">{a.reason}</dd></>)}
                                {a.monitoringOwner && (<><dt className="text-muted-foreground">Monitoring owner</dt><dd className="text-foreground">{a.monitoringOwner}</dd></>)}
                                {a.whatToWatch && (<><dt className="text-muted-foreground">What to watch</dt><dd className="text-foreground">{a.whatToWatch}</dd></>)}
                                {a.reviewDue && (<><dt className="text-muted-foreground">Review due</dt><dd className="text-foreground">{new Date(a.reviewDue).toLocaleDateString('en-GB')}</dd></>)}
                                {a.actSoonerIf && (<><dt className="text-muted-foreground">Act sooner if</dt><dd className="text-foreground">{a.actSoonerIf}</dd></>)}
                                {a.expectedReviewOutcome && (<><dt className="text-muted-foreground">Expected review outcome</dt><dd className="text-foreground">{a.expectedReviewOutcome}</dd></>)}
                                {a.author && (<><dt className="text-muted-foreground">Author</dt><dd className="text-foreground">{a.author}</dd></>)}
                              </dl>
                            </td>
                          </tr>
                        )}
                        </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
        </div>
      </div>
    </div>
  );
}

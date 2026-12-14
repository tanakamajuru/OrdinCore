import { useState, useEffect, useRef } from "react";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { ArrowLeft, Plus, TrendingUp, TrendingDown, ArrowRightCircle, Download } from "lucide-react";
import { toast } from "sonner";
import apiClient from "@/services/apiClient";
import { ActionCompletionModal } from "@/components/ActionCompletionModal";

// 9 Dec 2026, field request ("add the download button to this part"): same live-snapshot PDF
// pattern as Escalation Log / Learning Register — a blob fetched through the authenticated
// apiClient (a plain <a href> to the API would carry no auth token) and saved client-side.
async function downloadRiskPdf(id: string, fallbackName: string) {
  try {
    const res = await apiClient.get(`/risks/${id}/pdf`, { responseType: "blob" });
    const disposition = String(res.headers?.["content-disposition"] || "");
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(res.data);
    a.download = match?.[1] || fallbackName;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(a.href);
  } catch {
    toast.error("Could not download the PDF.");
  }
}


interface RiskDetail {
  id: string;
  house_id?: string | null;
  house_name: string;
  services_affected_count?: number;
  strategic_theme?: string | null;
  title: string;
  description: string;
  severity: string;
  initial_severity?: string;
  impact_rating?: string;
  status: string;
  created_at: string;
  created_by_name: string;
  category_name: string;
  review_due_date: string;
  trajectory: string;
  source_cluster_name?: string;
  source_cluster_id?: string;
  risk_score: number;
  metadata?: {
    mitigation?: string;
    rootCause?: string;
    source?: string;
    impact?: string;
  };
  escalated?: boolean;
  updated_at: string;
}

interface Action {
  id: string;
  title: string;
  description: string;
  status: string;
  created_at: string;
  created_by: string;
  created_by_name: string;
  verified_by_rm?: string;
  verified_by_rm_name?: string;
  verified_at_rm?: string;
  verified_by_ri?: string;
  verified_by_ri_name?: string;
  verified_at_ri?: string;
  verification_notes?: string;
  effectiveness?: string;
  effectiveness_outcome?: string;
  effectiveness_due_at?: string;
  review_requirement?: "COMPLETION_ONLY" | "EFFECTIVENESS_REQUIRED" | null;
  intended_outcome?: string;
  completion_outcome?: string;
  completion_rationale?: string;
  completion_note?: string;
  completion_evidence?: string;
  completed_at?: string;
  completed_by_name?: string;
  assigned_to_name?: string;
}

interface TimelineEntry {
  id: string;
  event_type: string;
  description: string;
  created_at: string;
  created_by_name: string;
  // Gap #5: entries merged in from the signal(s)' governance history (decisions, monitoring
  // updates, escalations) alongside the risk's own risk_events. `record` distinguishes the
  // kind of entry so it can be labelled/linked appropriately; risk_events rows carry
  // record: 'Risk Event'.
  record?: string;
  status?: string | null;
  link?: string | null;
  evidence?: string | null;
}

export function RiskDetail() {
  const navigate = useNavigate();
  const { id } = useParams();
  const userRole = (localStorage.getItem('userRole') || '').toUpperCase().replace(/-/g, '_');
  // A Team Leader reaches a risk only as context for one of their own actions — they don't oversee
  // the register. Send their back-link to My Actions, not the full oversight register list.
  const isTeamLeader = userRole === 'TEAM_LEADER';
  const backTo = isTeamLeader ? '/my-actions' : '/risk-register';
  const backLabel = isTeamLeader ? 'Back to My Actions' : 'Back to Oversight Register';
  
  const [showAddAction, setShowAddAction] = useState(false);
  const [risk, setRisk] = useState<RiskDetail | null>(null);
  const [actions, setActions] = useState<Action[]>([]);
  const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
  const [linkedEscalations, setLinkedEscalations] = useState<any[]>([]);
  const [linkedSignals, setLinkedSignals] = useState<any[]>([]);
  // Overdue-action count per staff member — powers the "prevent new work before old work" soft
  // advisory when assigning a new action to someone who already has a backlog.
  const [overdueByUser, setOverdueByUser] = useState<Record<string, number>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [newAction, setNewAction] = useState({
    title: "",
    action: "",
    due_date: "",
    assigned_to: "",
    review_requirement: "EFFECTIVENESS_REQUIRED" as "COMPLETION_ONLY" | "EFFECTIVENESS_REQUIRED",
    intended_outcome: ""
  });
  const [teamLeaders, setTeamLeaders] = useState<{ id: string; name?: string; first_name: string; last_name: string; role: string }[]>([]);
  const [actionTemplates, setActionTemplates] = useState<{ id: string; title: string; description: string; domain_name: string | null }[]>([]);
  
  const [showAddEvent, setShowAddEvent] = useState(false);
  const [isSubmittingEvent, setIsSubmittingEvent] = useState(false);
  const [newEvent, setNewEvent] = useState({
    event_type: "updated",
    description: ""
  });
  const [isEscalating, setIsEscalating] = useState(false);
  const [showEscalateModal, setShowEscalateModal] = useState(false);
  const [showCloseModal, setShowCloseModal] = useState(false);
  const [closeVerdict, setCloseVerdict] = useState("");
  const [closeReason, setCloseReason] = useState("");
  // "Continue monitoring" is a review DECISION that completes the RM risk-review obligation without
  // closing the risk — the way out when the closure gate (e.g. recent signals) is not yet satisfied.
  const [monitorDate, setMonitorDate] = useState("");
  const [closureReview, setClosureReview] = useState<any>(null);

  // Chapter 6 — closure reads the same canonical state enforced by the mutation endpoint.
  useEffect(() => {
    if (!showCloseModal || !id) { setClosureReview(null); return; }
    (async () => {
      try {
        const res: any = await apiClient.get(`/governance-state/risks/${id}`);
        const state = res?.data?.data ?? res?.data ?? null;
        const blockerRows = state?.closure?.blockers || [];
        setClosureReview(state ? {
          eligible: state.closure.eligible,
          questions: {
            actions_complete: state.actions.open === 0 && state.actions.total > 0,
            interventions_effective: state.effectiveness.latest_final_outcome === 'Effective',
            trajectory_improved: state.trajectory?.direction !== 'Deteriorating',
            no_recurring_signals: state.monitoring.reduction_evidenced,
          },
          detail: {
            actions_open: state.actions.open,
            effective_controls: state.effectiveness.latest_final_outcome === 'Effective' ? 1 : 0,
            trajectory_direction: state.trajectory?.direction,
            signals_last_14d: state.trajectory?.evidence?.current14DaySignals ?? 0,
            trajectory_calculation_version: state.trajectory?.evidence?.calculationVersion || 'trajectory-v3',
          },
          blockers: blockerRows.map((item: any) => item.message),
          blocking_records: {
            actions: blockerRows.filter((item: any) => item.record_type === 'ACTION').map((item: any) => ({ id: item.record_id, title: item.message, status: item.code, href: item.route })),
            escalations: blockerRows.filter((item: any) => item.record_type === 'ESCALATION').map((item: any) => ({ id: item.record_id, title: item.message, status: item.code, href: item.route })),
            effectiveness_reviews: blockerRows.filter((item: any) => item.record_type === 'EFFECTIVENESS').map((item: any) => ({ id: item.record_id, title: item.message, status: item.code, href: item.route })),
          },
        } : null);
      } catch { setClosureReview(null); }
    })();
  }, [showCloseModal, id]);
  const [isClosing, setIsClosing] = useState(false);
  const [escalationReason, setEscalationReason] = useState("");
  const [showVerifyAction, setShowVerifyAction] = useState<string | null>(null);
  const [verificationNotes, setVerificationNotes] = useState("");
  const [isVerifying, setIsVerifying] = useState(false);
  
  const [showEffectivenessAction, setShowEffectivenessAction] = useState<string | null>(null);
  const [effectivenessRating, setEffectivenessRating] = useState<"Effective" | "Partially Effective" | "Not Effective" | "Too Early To Assess">("Effective");
  const [effectivenessEvidence, setEffectivenessEvidence] = useState("");
  const [effectivenessIntendedOutcome, setEffectivenessIntendedOutcome] = useState("");
  const [effectivenessNextReviewDate, setEffectivenessNextReviewDate] = useState("");
  const [effectivenessEarlyReason, setEffectivenessEarlyReason] = useState("");
  const [effectivenessEvidenceStillNeeded, setEffectivenessEvidenceStillNeeded] = useState("");
  const [effectivenessFile, setEffectivenessFile] = useState<File | null>(null);
  const [isRating, setIsRating] = useState(false);
  const [showCompletionModal, setShowCompletionModal] = useState<{ id: string; title: string } | null>(null);


  const currentUserId = JSON.parse(localStorage.getItem('user') || '{}').id;
  const isStrategicRisk = !!risk && (Number(risk.services_affected_count || 0) > 1 || !!risk.strategic_theme || !risk.house_id);
  const eligibleActionOwners = teamLeaders.filter((u) => {
    const role = String(u.role || '').toUpperCase().replace(/-/g, '_');
    return isStrategicRisk
      ? ['REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN'].includes(role)
      : ['SUPPORT_WORKER', 'TEAM_LEADER', 'REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN'].includes(role);
  });

  const handleEscalate = async () => {
    if (!id || !escalationReason) return;
    setIsEscalating(true);
    try {
      await apiClient.post(`/risks/${id}/escalate`, {
        reason: escalationReason
      });
      toast.success('Risk escalated successfully');
      setShowEscalateModal(false);
      setEscalationReason("");
      loadRiskDetails(id);
    } catch (error: any) {
      toast.error(error.response?.data?.message || 'Failed to escalate risk');
    } finally {
      setIsEscalating(false);
    }
  };

  useEffect(() => {
    if (id) {
      loadRiskDetails(id);
    }
  }, [id]);

  useEffect(() => {
    const loadTeamLeaders = async () => {
      try {
        // Assignees include Registered Managers and Support Workers, not just Team Leaders — a
        // strategic / cross-service risk is often owned by an RM, so they must be assignable too.
        const res = await apiClient.get('/users/directory');
        const all = res.data?.data || (Array.isArray(res.data) ? res.data : []);
        const assignable = (Array.isArray(all) ? all : []).filter((u: any) =>
          ['TEAM_LEADER', 'REGISTERED_MANAGER', 'SUPPORT_WORKER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN'].includes(String(u.role || '').toUpperCase())
        );
        setTeamLeaders(assignable);
      } catch (err) {
        // Finding C parity (mirror SignalDetail/PulseHistory): surface the failure
        // instead of leaving the RM with an empty allocation menu and no explanation.
        console.error('Failed to load team leaders for assignment', err);
        toast.error("Couldn't load Team Leaders — check role/status.");
        setTeamLeaders([]);
      }
    };
    loadTeamLeaders();
    // Load reusable action templates (admin-configured) for the picker.
    apiClient.get('/governance-config/action-templates')
      .then((res) => setActionTemplates(res.data?.data || []))
      .catch(() => setActionTemplates([]));
  }, []);


  const loadRiskDetails = async (riskId: string) => {
    try {
      setIsLoading(true);
      // Clear any detail from a previously-viewed risk so stale data can never
      // bleed through while the new risk loads (or if a load fails).
      setRisk(null);
      setActions([]);
      setTimeline([]);
      setLinkedSignals([]);

      // Load risk details
      const riskRes = await apiClient.get(`/risks/${riskId}`);
      const riskData = (riskRes.data as any).data || (riskRes.data as any);
      // Guard: only accept the response if it is the risk we asked for — never
      // render a different risk than the one in the URL.
      if (riskData && riskData.id && String(riskData.id) !== String(riskId)) {
        console.error(`RiskDetail id mismatch: requested ${riskId}, got ${riskData.id}`);
        toast.error('Loaded the wrong risk — please retry.');
        setRisk(null);
        return;
      }
      setRisk(riskData);
      
      // Load actions for this risk
      try {
        const actionsRes = await apiClient.get(`/risks/${riskId}/actions`);
        const actionsData = (actionsRes.data as any).data || (actionsRes.data as any) || [];
        const actionsList = actionsData.actions || actionsData.items || (Array.isArray(actionsData) ? actionsData : []);
        setActions(actionsList);
      } catch (err) {
        console.log('Actions endpoint not available - using empty state');
        setActions([]);
      }
      
      // Load escalations opened against this risk, so the risk detail SHOWS the response the
      // organisation is running (status, days open, notes) instead of the RM re-typing it. This
      // is the Escalation → Risk Register feed: the register owns the risk, escalations manage
      // the response, and the risk reads that response here rather than duplicating notes.
      try {
        const escRes = await apiClient.get(`/escalations?risk_id=${riskId}`);
        const escData = (escRes.data as any).data || (escRes.data as any) || [];
        const escList = Array.isArray(escData) ? escData : (escData.escalations || escData.items || []);
        setLinkedEscalations(escList);
      } catch (err) {
        setLinkedEscalations([]);
      }

      // The actual signal evidence behind this risk — what was recorded, not just the risk's own
      // auto-generated one-line summary (user-reported, 6 Nov 2026: "the attached screenshot
      // should contain related information but its not appearing").
      try {
        const sigRes = await apiClient.get(`/risks/${riskId}/signals`);
        const sigData = (sigRes.data as any).data || (sigRes.data as any) || [];
        setLinkedSignals(Array.isArray(sigData) ? sigData : []);
      } catch (err) {
        setLinkedSignals([]);
      }

      // Load per-staff overdue counts for the assignment soft-gate (best-effort; RM/leadership
      // scope returns the whole team). Never blocks the page.
      try {
        const cRes = await apiClient.get(`/governance/compliance`);
        const people = ((cRes.data as any)?.data?.people ?? (cRes.data as any)?.people ?? []) as any[];
        const map: Record<string, number> = {};
        for (const p of people) map[p.id] = Number(p.overdue) || 0;
        setOverdueByUser(map);
      } catch { setOverdueByUser({}); }

      // Load timeline for this risk
      try {
        const timelineRes = await apiClient.get(`/risks/${riskId}/timeline`);
        const timelineData = (timelineRes.data as any).data || (timelineRes.data as any) || [];
        const timelineList = timelineData.timeline || timelineData.items || (Array.isArray(timelineData) ? timelineData : []);
        setTimeline(timelineList);
      } catch (err) {
        console.log('Timeline endpoint not available - creating basic timeline');
        // Create basic timeline from risk data
        if (riskData) {
          setTimeline([
            {
              id: '1',
              event_type: 'created',
              description: 'Risk identified and created',
              created_at: riskData.created_at,
              created_by_name: riskData.created_by_name || 'Unknown'
            }
          ]);
        }
      }

      // RM/Director/RI governance decisions bearing on this risk (recorded directly against it,
      // or against one of its linked source signals) — brought forward into the Leadership
      // Decision Log alongside risk_events, not just the risk's own promotion/status events
      // (user-reported, 7 Nov 2026: "RM decision ... needs it to be brought forward").
      try {
        const decRes = await apiClient.get(`/risks/${riskId}/decisions`);
        const decData = (decRes.data as any).data || (decRes.data as any) || [];
        const decisions = Array.isArray(decData) ? decData : [];
        if (decisions.length > 0) {
          setTimeline(prev => {
            const merged = [
              ...prev,
              ...decisions.map((d: any) => ({
                id: `decision-${d.id}`,
                event_type: d.event_type || 'Governance Decision',
                description: `${d.event_type || 'Decision'}: ${d.what_is_happening || ''}${d.decision_rationale ? ` — ${d.decision_rationale}` : ''}`.trim(),
                created_at: d.created_at,
                created_by_name: d.created_by_name || 'Unknown',
              })),
            ];
            merged.sort((a: any, b: any) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
            return merged;
          });
        }
      } catch { /* decisions optional */ }

    } catch (error) {
      console.error('Failed to load risk details:', error);
      toast.error('Failed to load risk details');
    } finally {
      setIsLoading(false);
    }
  };

  const handleCloseRisk = async () => {
    if (!id) return;
    if (!closeVerdict) { toast.error("Choose a resolution verdict."); return; }
    if (!closeReason.trim()) { toast.error("A closure rationale is required."); return; }
    setIsClosing(true);
    try {
      await apiClient.post(`/risks/${id}/close`, { verdict: closeVerdict, reason: closeReason.trim() });
      toast.success("Risk closed with a resolution verdict. Recurrence monitoring started (60 days).");
      setShowCloseModal(false); setCloseVerdict(""); setCloseReason("");
      loadRiskDetails(id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Failed to close risk");
    } finally { setIsClosing(false); }
  };

  // Record an RM risk-review decision of "continue monitoring" — this completes the RM_RISK_REVIEW
  // obligation (so Guided Work / weekly governance can proceed) and sets the next review date,
  // WITHOUT closing the risk. It is allowed even when the closure gate is not yet satisfied.
  const handleMonitorReview = async () => {
    if (!id) return;
    if (!closeReason.trim()) { toast.error("A review rationale is required."); return; }
    if (!monitorDate || new Date(`${monitorDate}T00:00:00`).getTime() <= Date.now()) { toast.error("Choose a future next-review date to keep monitoring this risk."); return; }
    setIsClosing(true);
    try {
      await apiClient.post(`/governance-reviews`, {
        risk_id: id, review_type: "RM_REVIEW", decision: "Monitor",
        what_is_happening: closeReason.trim(), next_review_date: monitorDate,
      });
      toast.success("Risk review recorded — continuing to monitor. Next review set.");
      setShowCloseModal(false); setCloseVerdict(""); setCloseReason(""); setMonitorDate("");
      loadRiskDetails(id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Failed to record the review");
    } finally { setIsClosing(false); }
  };

  // Reopen a closed/resolved risk (RM+). Puts it back to Open so its impact can be re-rated and it
  // can be re-closed — closed risks otherwise show no Close button or impact control by design.
  const [isReopening, setIsReopening] = useState(false);
  const handleReopenRisk = async () => {
    if (!id) return;
    setIsReopening(true);
    try {
      await apiClient.patch(`/risks/${id}/status`, { status: 'Open' });
      toast.success("Risk reopened — you can update its impact and close it again with a fresh verdict.");
      loadRiskDetails(id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Failed to reopen risk");
    } finally { setIsReopening(false); }
  };

  const [searchParams] = useSearchParams();
  // Deep-link deep-scroll: a /risk-register/:id?section=… link (or the /risks/:id redirect)
  // lands on the right sub-section instead of the top of the record (Migration-Map Phase 2).
  // Scroll ONCE per section link — NOT on every background refetch. `risk` gets a fresh object
  // reference each time useGovernanceRefresh reloads it (socket/poll/focus), and re-running the
  // scroll made the page jump to the section while the user was working. The ref pins it to a
  // single scroll per section value.
  const scrolledSectionRef = useRef<string | null>(null);
  // 20 Nov 2026 developer brief ("Risk Review guided steps"): pointer 3 ("Review the resolution
  // verdict") focuses/scrolls to this field rather than linking to a page anchor, since the verdict
  // lives inside this same modal.
  const verdictSelectRef = useRef<HTMLSelectElement | null>(null);
  useEffect(() => {
    const section = searchParams.get("section");
    if (!risk || !section) return;
    if (scrolledSectionRef.current === section) return;
    scrolledSectionRef.current = section;
    const map: Record<string, string> = { actions: "rd-actions", effectiveness: "rd-actions", origin: "rd-origin", reviews: "rd-reviews", escalations: "rd-reviews" };
    const el = document.getElementById(map[section] || `rd-${section}`);
    if (el) setTimeout(() => el.scrollIntoView({ behavior: "smooth", block: "start" }), 200);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [risk, searchParams]);

  // Guided Work RM_RISK_REVIEW deep-link (?review=1) opens the Risk Review decision directly, so
  // "Open required work" lands the RM on the actual review control (the four-question Risk Review +
  // verdict, which shows any remaining blockers), not just the top of the risk record.
  // Open the Risk Review modal ONCE for a ?review=1 deep-link — not on every background refetch,
  // which would otherwise re-open the modal after the user closed it.
  const openedReviewRef = useRef(false);
  useEffect(() => {
    if (risk && searchParams.get("review") === "1" && !openedReviewRef.current) {
      openedReviewRef.current = true;
      setShowCloseModal(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [risk, searchParams]);

  const reassignAction = async (actionId: string, assigned_to: string) => {
    if (!assigned_to || !id) return;
    try {
      await apiClient.patch(`/risks/${id}/actions/${actionId}/assignee`, { assigned_to });
      toast.success("Action reassigned — the Team Leader has been notified.");
      loadRiskDetails(id);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Failed to reassign action");
    }
  };

  const handleAddAction = async () => {
    if (!newAction.title) {
      toast.error('Please enter an action title');
      return;
    }
    if (!newAction.action) {
      toast.error('Please enter an action description');
      return;
    }
    if (!newAction.due_date) {
      toast.error('Please set a due date');
      return;
    }
    if (isStrategicRisk && !newAction.assigned_to) {
      toast.error('Choose a leadership owner for this strategic risk action');
      return;
    }
    if (newAction.review_requirement === 'EFFECTIVENESS_REQUIRED' && !newAction.intended_outcome.trim()) {
      toast.error('Record what should change if this action works');
      return;
    }
    
    setIsSubmitting(true);
    try {
      await apiClient.post(`/risks/${id}/action`, {
        title: newAction.title,
        description: newAction.action,
        assigned_to: newAction.assigned_to || undefined,
        due_date: newAction.due_date,
        review_requirement: newAction.review_requirement,
        intended_outcome: newAction.review_requirement === 'EFFECTIVENESS_REQUIRED'
          ? newAction.intended_outcome.trim()
          : undefined,
      });
      
      toast.success('Action added successfully');
      setShowAddAction(false);
      setNewAction({ title: "", action: "", due_date: "", assigned_to: "", review_requirement: "EFFECTIVENESS_REQUIRED", intended_outcome: "" });
      
      if (id) {
        loadRiskDetails(id);
      }
    } catch (error: any) {
      toast.error(error.response?.data?.message || 'Failed to add action');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAddEvent = async () => {
    if (!newEvent.description) {
      toast.error('Please enter an event description');
      return;
    }
    
    setIsSubmittingEvent(true);
    try {
      await apiClient.post(`/risks/${id}/event`, {
        event_type: newEvent.event_type.toLowerCase().replace(' ', '_'),
        description: newEvent.description
      });
      
      toast.success('Event added to timeline successfully');
      setShowAddEvent(false);
      setNewEvent({ event_type: "updated", description: "" });
      
      // Reload timeline
      if (id) {
        loadRiskDetails(id);
      }
    } catch (error: any) {
      toast.error(error.response?.data?.message || 'Failed to add event');
    } finally {
      setIsSubmittingEvent(false);
    }
  };

  const handleVerifyAction = async () => {
    if (!showVerifyAction) return;
    setIsVerifying(true);
    try {
      await apiClient.post(`/risks/${id}/actions/${showVerifyAction}/verify`, { 
        notes: verificationNotes 
      });
      toast.success('Action verified successfully');
      setShowVerifyAction(null);
      setVerificationNotes("");
      if (id) loadRiskDetails(id);
    } catch (error: any) {
      toast.error(error.response?.data?.message || 'Failed to verify action');
    } finally {
      setIsVerifying(false);
    }
  };

  const handleRateEffectiveness = async () => {
    if (!showEffectivenessAction) return;
    if (effectivenessRating !== 'Too Early To Assess' && !effectivenessEvidence.trim()) {
      toast.error('Please provide evidence.');
      return;
    }
    if (!effectivenessIntendedOutcome.trim()) { toast.error('Record the intended outcome before rating effectiveness.'); return; }
    // Too Early and Not Effective both require a scheduled re-review so the control returns to the
    // due queue (a negative verdict is not the end of oversight).
    if ((effectivenessRating === 'Too Early To Assess' || effectivenessRating === 'Not Effective') && (!effectivenessNextReviewDate || new Date(`${effectivenessNextReviewDate}T00:00:00`).getTime() <= Date.now())) {
      toast.error(effectivenessRating === 'Too Early To Assess' ? 'Choose a future effectiveness review date.' : 'Choose a future re-review date so the revised control is re-checked.'); return;
    }
    // Early review (before the scheduled date) must say why; Too Early must say what evidence is
    // still needed. Timing (early) and outcome (Too Early) are independent.
    const ratingAction = actions.find((x) => x.id === showEffectivenessAction);
    const schedAt = ratingAction?.effectiveness_due_at || null;
    const isEarly = !!schedAt && new Date(schedAt).getTime() > Date.now();
    if (isEarly && !effectivenessEarlyReason.trim()) { toast.error('Record why you are reviewing before the scheduled date.'); return; }
    if (effectivenessRating === 'Too Early To Assess' && !effectivenessEvidenceStillNeeded.trim()) { toast.error('Record what evidence is still needed.'); return; }
    setIsRating(true);
    try {
      await apiClient.patch(`/actions/${showEffectivenessAction}/effectiveness`, {
        outcome: effectivenessRating,
        evidence: effectivenessEvidence.trim(),
        intended_outcome: effectivenessIntendedOutcome.trim(),
        next_review_date: (['Too Early To Assess', 'Not Effective', 'Partially Effective'].includes(effectivenessRating) && effectivenessNextReviewDate) ? effectivenessNextReviewDate : undefined,
        early_review_reason: isEarly ? effectivenessEarlyReason.trim() : undefined,
        evidence_still_needed: effectivenessRating === 'Too Early To Assess' ? effectivenessEvidenceStillNeeded.trim() : undefined,
        scheduled_review_at_seen: schedAt || undefined,
      });
      // Optional supporting document (JPG/PDF) → stored as an evidence attachment on the risk.
      if (effectivenessFile) {
        try {
          const dataUrl: string = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = reject;
            reader.readAsDataURL(effectivenessFile);
          });
          await apiClient.post(`/risks/${id}/attachments`, {
            file_name: effectivenessFile.name,
            file_url: dataUrl,
            file_type: effectivenessFile.type,
            file_size: effectivenessFile.size,
          });
        } catch {
          toast.error('Rating saved, but the evidence file could not be attached.');
        }
      }
      toast.success('Effectiveness rated successfully');
      setShowEffectivenessAction(null);
      setEffectivenessEvidence("");
      setEffectivenessIntendedOutcome("");
      setEffectivenessNextReviewDate("");
      setEffectivenessEarlyReason("");
      setEffectivenessEvidenceStillNeeded("");
      setEffectivenessFile(null);
      if (id) loadRiskDetails(id);
    } catch (error: any) {
      toast.error(error.response?.data?.message || 'Failed to rate effectiveness');
    } finally {
      setIsRating(false);
    }
  };
  

  if (isLoading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-neutral-border mx-auto"></div>
          <p className="mt-2 text-muted-foreground">Loading risk details...</p>
        </div>
      </div>
    );
  }

  if (!risk) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <h2 className="text-xl  text-foreground mb-4">Risk not found</h2>
          <button
            onClick={() => navigate(backTo)}
            className="px-4 py-2 bg-primary text-primary-foreground hover:bg-[var(--oc-cta-hover)] transition-colors"
          >
            {backLabel}
          </button>
        </div>
      </div>
    );
  }


  // Impact (High/Medium/Low) is the compulsory human judgement of consequence. It drives S in
  // the Risk Index, and you cannot escalate or rate control effectiveness until it's recorded.
  const hasImpact = !!risk.impact_rating;
  const rateImpact = async (impact_rating: string) => {
    if (!id) return;
    try {
      await apiClient.patch(`/risks/${id}/impact-rating`, { impact_rating });
      toast.success(`Impact set to ${impact_rating}`);
      loadRiskDetails(id);
    } catch (e: any) { toast.error(e?.response?.data?.message || 'Failed to set impact'); }
  };

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="p-6 w-full pt-20">
        <div className="flex items-center justify-between mb-6">
          <button
            onClick={() => navigate(backTo)}
            className="flex items-center gap-2 text-foreground hover:text-muted-foreground transition-colors underline"
          >
            <ArrowLeft className="w-4 h-4" />
            {backLabel}
          </button>
          <button
            onClick={() => downloadRiskPdf(risk.id, `Risk_${risk.id}.pdf`)}
            title="Download this risk record as a PDF"
            className="flex items-center gap-2 px-3 py-1.5 border border-border rounded-lg text-sm font-medium text-foreground hover:bg-muted transition-colors"
          >
            <Download className="w-4 h-4" /> Download PDF
          </button>
        </div>

        <div className="mb-6">
          <div className="flex items-center gap-4 mb-2">
            <h1 className="text-3xl  text-foreground  uppercase tracking-tighter">{risk.title}</h1>
            {/* Authoritative grade — computed by the Risk Index engine (no manual scoring).
                Severity is kept in step with the computed grade, so this badge IS the model's
                current figure. */}
            <span
              title="Grade computed from the Risk Index — the system sets this, not a manager."
              className={`px-3 py-1 uppercase font-bold ${risk.severity === "High" || risk.severity === "Critical" ? "bg-destructive text-primary-foreground" : "border border-primary"}`}
            >
              {(risk as any).metrics?.grade || risk.severity}
            </span>
            {risk.initial_severity && risk.initial_severity !== ((risk as any).metrics?.grade || risk.severity) && (
              <span className="text-xs text-muted-foreground uppercase tracking-wide">initial: {risk.initial_severity}</span>
            )}
            <div className="flex items-center gap-2 px-3 py-1 border border-border " title={(risk as any).trajectory_v2?.basis || ''}>
                 {((risk as any).trajectory_v2?.direction || risk.trajectory) === 'Improving' ? <TrendingUp className="text-success" /> :
                  ['Deteriorating', 'Critical'].includes((risk as any).trajectory_v2?.direction || risk.trajectory) ? <TrendingDown className="text-destructive animate-pulse" /> :
                  <ArrowRightCircle className="text-muted-foreground" />}
                 {((risk as any).trajectory_v2?.direction || risk.trajectory) === 'Improving' ? 'Recorded evidence indicates improvement' : ['Deteriorating', 'Critical'].includes((risk as any).trajectory_v2?.direction || risk.trajectory) ? 'Recorded evidence indicates deterioration' : 'No material change detected'}
            </div>
            <span className="px-3 py-1 bg-primary text-primary-foreground ">
              RISK INDEX: {(risk as any).metrics?.riskIndex ?? risk.risk_score}
            </span>
            {risk.status?.toLowerCase() === 'escalated' && (
              <span className="px-3 py-1 bg-destructive text-primary-foreground">
                ESCALATED
              </span>
            )}
            {/* Make the closed state explicit — otherwise a closed risk just shows a stripped page
                with no Close button or impact control and looks broken. */}
            {['closed', 'resolved'].includes((risk.status || '').toLowerCase()) && (
              <span className="px-3 py-1 bg-[var(--oc-success-solid)] text-white uppercase font-bold">
                {risk.status?.toLowerCase() === 'resolved' ? 'RESOLVED' : 'CLOSED'}
              </span>
            )}
            {['REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'].includes(userRole) && ['closed', 'resolved'].includes((risk.status || '').toLowerCase()) && (
              <button
                onClick={handleReopenRisk}
                disabled={isReopening}
                title="Reopen this risk to update its impact and close it again"
                className="px-3 py-1 bg-card text-foreground border border-border hover:bg-muted transition-colors uppercase font-bold disabled:opacity-50"
              >
                {isReopening ? 'Reopening…' : 'Reopen Risk'}
              </button>
            )}
            {['REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'].includes(userRole) && risk.status?.toLowerCase() !== 'escalated' && (
              <button
                onClick={() => hasImpact ? setShowEscalateModal(true) : (document.getElementById('rd-actions')?.scrollIntoView({ behavior: 'smooth' }), toast.error('Set the risk Impact (High/Medium/Low) first — it sits above Controls & Effectiveness.'))}
                disabled={!hasImpact}
                title={hasImpact ? 'Escalate this risk' : 'Record the risk impact first'}
                className="px-3 py-1 bg-destructive text-primary-foreground hover:bg-destructive/80 transition-colors uppercase font-bold disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Escalate
              </button>
            )}
            {['REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL', 'ADMIN', 'SUPER_ADMIN'].includes(userRole) && !['closed', 'resolved'].includes((risk.status || '').toLowerCase()) && (
              <button
                onClick={() => setShowCloseModal(true)}
                className="px-3 py-1 bg-card text-foreground border border-border hover:bg-muted transition-colors uppercase font-bold"
              >
                Close Risk
              </button>
            )}
          </div>
          <p className="text-muted-foreground  uppercase tracking-widest text-sm">
            {risk.house_name} • Registered {new Date(risk.created_at).toLocaleDateString()} by {risk.created_by_name}
          </p>
        </div>

        {/* Computed governance metrics — mathematically-defensible, derived by the system
            (no manual scoring). Each answers a different governance question. */}
        {(risk as any).metrics && (() => {
          const m = (risk as any).metrics;
          const gradeTone: Record<string, string> = { Low: "text-success-ink", Medium: "text-warning-ink", High: "text-warning-ink", Critical: "text-danger" };
          // Trajectory is shown as a DIRECTION only (Improving / Stable / Deteriorating) — the
          // underlying week-on-week maths is deliberately not surfaced on the record.
          const trajDir = (risk as any).trajectory_v2?.direction || (risk as any).trajectory_direction || risk.trajectory || "Stable";
          const trajTone = ["Deteriorating", "Critical"].includes(trajDir) ? "text-danger" : trajDir === "Improving" ? "text-success-ink" : "text-warning-ink";
          const Metric = ({ label, value, sub, tone }: any) => (
            <div className="bg-card border border-border p-4 shadow-sm">
              <div className="text-xs uppercase tracking-widest text-muted-foreground mb-1">{label}</div>
              <div className={`text-2xl font-semibold ${tone || "text-foreground"}`}>{value}</div>
              {sub && <div className="text-xs text-muted-foreground mt-0.5">{sub}</div>}
            </div>
          );
          return (
            <div className="mb-6">
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-xs uppercase tracking-widest text-muted-foreground">Computed governance metrics</h2>
                <span className="text-xs text-muted-foreground" title={m.formula}>System-computed · {(m as any).calc_version || 'risk-index-v1'}{(m as any).as_at ? ` · as at ${new Date((m as any).as_at).toLocaleDateString("en-GB")}` : ''}</span>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-3">
                <Metric label="Risk Index" value={m.riskIndex} sub={`Grade: ${m.grade}`} tone={gradeTone[m.grade]} />
                <Metric label="Trajectory" value={trajDir} tone={trajTone} />
                <Metric label="Priority" value={m.priority} sub="of 100" />
                <Metric label="Overdue actions" value={`${m.overduePct}%`} />
                <Metric label="Confidence" value={`${m.confidence}%`} sub="evidence strength" />
              </div>
              {/* Governance summary — the "why" behind the numbers, so the page defends its own
                  conclusions to an inspector rather than showing bare figures. */}
              {m.narrative && (
                // Strip the exposed week-on-week trajectory percentage — trajectory is reported
                // as a direction, not a raw figure.
                <p className="text-sm text-foreground mt-3 bg-muted/40 border-l-4 border-primary/40 px-3 py-2">{String(m.narrative).replace(/\s*\(\d+%\s*week-on-week\)/gi, "")}</p>
              )}
              <details className="mt-2 text-xs text-muted-foreground">
                <summary className="cursor-pointer">How this is calculated</summary>
                <div className="mt-2 space-y-1">
                  <div><span className="font-medium">Formula:</span> {m.formula}</div>
                  {(m as any).priorityBasis?.reason && <div><span className="font-medium">Priority:</span> {(m as any).priorityBasis.reason}</div>}
                  {Array.isArray((m as any).assumptions) && (m as any).assumptions.length > 0 && (
                    <div><span className="font-medium">Assumptions:</span>
                      <ul className="list-disc pl-5 mt-0.5">{(m as any).assumptions.map((a: string, i: number) => <li key={i}>{a}</li>)}</ul>
                    </div>
                  )}
                  <div className="italic">The Risk Index and Priority are reproducible decision-support values, not validated clinical scores.</div>
                </div>
              </details>
            </div>
          );
        })()}

        <div className="space-y-6">
          {/* Recurrence banner — this risk continues a previously CLOSED risk. It leads the page
              because "we closed this and it came back" changes how the whole record is read. */}
          {(() => {
            const prev: any = (risk as any).previous_chapter;
            if (!prev) return null;
            const d = (v: any) => (v ? new Date(v).toLocaleDateString("en-GB") : "—");
            return (
              <div className="bg-warning-soft dark:bg-[var(--oc-warning-solid)]/30 border border-warning-border p-5">
                <div className="flex items-start justify-between gap-4 flex-wrap">
                  <div>
                    <p className="text-xs uppercase tracking-widest text-warning-ink dark:text-warning-ink font-semibold">
                      Recurrence · occurrence {prev.occurrence} of this concern
                    </p>
                    <p className="text-base mt-2 text-foreground">
                      This was raised before as <span className="font-semibold">“{prev.title}”</span>
                      {prev.house ? ` (${prev.house})` : ""} on {d(prev.created_at)} and closed on {d(prev.closed_on)}
                      {prev.resolution_outcome ? ` — ${prev.resolution_outcome}` : ""}.
                    </p>
                    {prev.resolution_reason && (
                      <p className="text-sm mt-1 text-muted-foreground">Closure rationale: {prev.resolution_reason}</p>
                    )}
                    <p className="text-sm mt-2 text-warning-ink dark:text-warning-ink">
                      The controls signed off then did not hold. The prior history is carried into the
                      governance description below — continue the story, do not start again.
                    </p>
                  </div>
                  <button
                    onClick={() => navigate(`/risks/${prev.risk_id}`)}
                    className="px-4 py-2 border border-warning-border text-warning-ink dark:text-warning-ink text-sm uppercase tracking-wider hover:bg-warning-soft dark:hover:bg-[var(--oc-warning-solid)]/40 whitespace-nowrap"
                  >
                    Previous chapter →
                  </button>
                </div>
              </div>
            );
          })()}

          {/* Description & Evidence */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
            <div className="lg:col-span-2 bg-card border border-border p-6 shadow-sm">
                <h2 className="text-xs  uppercase text-muted-foreground mb-4 tracking-widest">Governance Description</h2>
                {(() => {
                  const desc = risk.description || "";
                  const parts = desc.split(/\n\n+/).map((s) => s.trim()).filter(Boolean);
                  const notes = parts.filter((p) => p.startsWith("•"));
                  const header = parts.filter((p) => !p.startsWith("•"));
                  if (notes.length === 0) return <p className="text-base leading-relaxed whitespace-pre-line">{desc}</p>;
                  return (
                    <div className="space-y-3">
                      {header.map((h, i) => <p key={`h${i}`} className="text-sm text-muted-foreground">{h}</p>)}
                      {notes.map((n, i) => {
                        const body = n.replace(/^•\s*/, "");
                        const m = body.search(/—\s*Immediate action:/i);
                        const main = m >= 0 ? body.slice(0, m).trim() : body;
                        const ia = m >= 0 ? body.slice(m).replace(/^—\s*/, "").replace(/^Immediate action:\s*/i, "").trim() : "";
                        // Each signal note gets a blue highlight; the immediate action taken is bolded.
                        return (
                          <div key={`n${i}`} className="border-l-4 border-info-border bg-info-soft dark:bg-[var(--oc-info-solid)]/30 rounded-r-lg p-3">
                            <p className="text-sm text-foreground whitespace-pre-line">{main}</p>
                            {ia && <p className="text-sm text-foreground mt-2"><span className="font-bold">Immediate action taken:</span> <span className="font-bold">{ia}</span></p>}
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
            </div>
            <div className="bg-primary/5 border border-primary/20 p-6 shadow-sm">
                <h2 id="rd-origin" className="text-xs  uppercase text-primary mb-4 tracking-widest">Evidence Trail</h2>
                {/* Trajectory narration — the story of the direction of travel, straight from the
                    SSOT engine's basis, so the trail explains WHY the risk reads as it does. */}
                {/* Trajectory shown as a direction only — the raw signal-burden maths is not
                    surfaced on the record. */}
                <div className="mb-4 pb-4 border-b border-primary/20">
                  <div className="text-xs uppercase tracking-widest text-muted-foreground mb-1">Recorded Evidence Trajectory · {((risk as any).trajectory_direction || risk.trajectory) === 'Improving' ? 'Improvement indicated' : ['Deteriorating', 'Critical'].includes((risk as any).trajectory_direction || risk.trajectory) ? 'Deterioration indicated' : 'No material change detected'}</div>
                  <p className="text-xs text-muted-foreground mb-2">Based on linked signals during two equal 14-day periods. This is a governance indicator, not a clinical prediction or confirmation that the risk is controlled.</p>
                </div>
                {risk.source_cluster_id ? (
                    <div className="space-y-4">
                        <div className=" text-primary">Source Cluster: {risk.source_cluster_name}</div>
                        <p className="text-sm text-muted-foreground ">"Evidence promoted from Signal Cluster via RM Decision Protocol."</p>
                        <button onClick={() => navigate(`/rm5`)} className="text-xs  uppercase text-primary underline underline-offset-4">
                            View Source Pattern
                        </button>
                    </div>
                ) : (
                    <div className="text-muted-foreground  text-sm">
                        Manual entry risk – No automated pattern link available.
                    </div>
                )}
            </div>
          </div>

          {/* The actual recorded signals behind this risk — the auto-generated Governance
              Description above is a one-line summary; this is what staff actually wrote and
              observed, so opening a risk shows the real evidence, not just a count of signals. */}
          {linkedSignals.length > 0 && (
            <div className="bg-card border border-border p-6">
              <h2 className="text-xs uppercase text-muted-foreground mb-4 tracking-widest">Linked Signals ({linkedSignals.length})</h2>
              <div className="space-y-3">
                {linkedSignals.map((s: any) => (
                  <div key={s.id} className="p-4 bg-muted border-b-2 border-border cursor-pointer hover:bg-muted/70" onClick={() => navigate(`/signals/${s.id}`)}>
                    <div className="flex items-center justify-between gap-3 mb-1">
                      <span className="text-sm font-semibold text-foreground">{s.related_person || s.signal_type || 'Signal'}</span>
                      <div className="flex items-center gap-2 shrink-0">
                        {s.severity && <span className={`text-xs font-bold uppercase px-2 py-0.5 rounded ${s.severity === 'Critical' ? 'bg-danger-soft text-danger' : s.severity === 'High' ? 'bg-warning-soft text-warning-ink' : 'bg-muted-foreground/10 text-muted-foreground'}`}>{s.severity}</span>}
                        <span className="text-xs text-muted-foreground">{s.entry_date ? new Date(s.entry_date).toLocaleDateString('en-GB') : ''}</span>
                      </div>
                    </div>
                    <p className="text-sm text-foreground">{s.description}</p>
                    {s.immediate_action && <p className="text-xs text-muted-foreground mt-1"><span className="font-semibold">Immediate action:</span> {s.immediate_action}</p>}
                    {s.evidence_url && <p className="text-xs text-primary mt-1">Has attached evidence — open the signal to view it.</p>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Impact — compulsory human High/Medium/Low, sitting directly above Controls &
              Effectiveness (it is the consequence you're trying to control). Drives S in the
              Risk Index. Replaces the old free-text impact field. */}
          {!['closed', 'resolved'].includes((risk.status || '').toLowerCase()) && (
            <div className={`rounded-lg border p-4 flex flex-col sm:flex-row sm:items-center gap-3 ${hasImpact ? 'border-border bg-card' : 'border-warning-border bg-warning-soft'}`}>
              <div className="flex-1">
                <div className="text-sm font-semibold text-foreground">Impact {hasImpact ? '' : <span className="text-warning-ink">· required</span>}</div>
                <div className="text-xs text-muted-foreground">The consequence if this risk materialises — your clinical judgement. Drives the Risk Index.</div>
              </div>
              <div className="flex gap-2">
                {['High', 'Medium', 'Low'].map((lvl) => (
                  <button key={lvl} onClick={() => rateImpact(lvl)}
                    className={`px-4 py-2 rounded-lg text-sm font-bold uppercase border-2 transition-colors ${risk.impact_rating === lvl
                      ? (lvl === 'High' ? 'bg-[var(--oc-danger-solid)] text-white border-danger-border' : lvl === 'Medium' ? 'bg-[var(--oc-warning-solid)] text-white border-warning-border' : 'bg-[var(--oc-success-solid)] text-white border-success-border')
                      : 'bg-card border-border hover:border-primary text-foreground'}`}>
                    {lvl}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Closed risks: keep the recorded impact visible (read-only) rather than hiding the card
              entirely — the judgement still matters for the audit trail. Reopen to change it. */}
          {['closed', 'resolved'].includes((risk.status || '').toLowerCase()) && hasImpact && (
            <div className="rounded-lg border border-border bg-card p-4 flex items-center gap-3">
              <div className="flex-1">
                <div className="text-sm font-semibold text-foreground">Impact</div>
                <div className="text-xs text-muted-foreground">Recorded consequence judgement · Reopen the risk to change it.</div>
              </div>
              <span className={`px-4 py-2 rounded-lg text-sm font-bold uppercase text-white ${risk.impact_rating === 'High' ? 'bg-[var(--oc-danger-solid)]' : risk.impact_rating === 'Medium' ? 'bg-[var(--oc-warning-solid)]' : 'bg-[var(--oc-success-solid)]'}`}>
                {risk.impact_rating}
              </span>
            </div>
          )}

          {/* Actions */}
          <div className="bg-card border border-border p-6">
            <div className="flex justify-between items-center mb-4">
              <h2 id="rd-actions" className="text-xl  text-foreground">Controls &amp; Effectiveness</h2>
              <button
                onClick={() => setShowAddAction(true)}
                className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground hover:bg-[var(--oc-cta-hover)] transition-colors"
              >
                <Plus className="w-4 h-4" />
                Add Action
              </button>
            </div>
            <div className="space-y-3">
              {actions.length === 0 ? (
                <div className="text-center py-8 text-muted-foreground">
                  No actions recorded yet
                </div>
              ) : (
                actions.map((action, idx) => (
                  <div
                    key={action.id || idx}
                    className={`p-4 ${idx % 2 === 0 ? "bg-muted" : "bg-card"} border-b-2 border-border`}
                  >
                    <div className="flex justify-between items-start">
                      <div className="flex-1">
                        <div className="flex items-center gap-3 mb-1">
                            <p className=" text-lg">{action.title || action.description}</p>
                            <span
                            className={`inline-block px-2 py-0.5 text-xs  uppercase tracking-widest ${
                                action.status === "Complete" || action.status === "Completed"
                                ? "bg-primary text-primary-foreground"
                                : "border border-border"
                            }`}
                            >
                            {action.status}
                            </span>
                        </div>
                        <p className="text-sm text-muted-foreground mb-3">{action.description}</p>

                        {(action.status === 'Complete' || action.status === 'Completed') && (action.completed_by_name || action.completed_at || action.assigned_to_name) && (
                          <p className="text-xs text-muted-foreground mb-1 flex items-center gap-1">
                            <span className="font-medium text-foreground">Completed</span>
                            {(action.completed_by_name || action.assigned_to_name) ? ` by ${action.completed_by_name || action.assigned_to_name}` : ''}
                            {action.completed_at ? ` · ${new Date(action.completed_at).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}
                          </p>
                        )}
                        {/* Bug fix (7 Dec 2026, user-reported: "its just saying completed but we
                            can't see what work was actually done"): completion_evidence (the
                            factual account recorded when the action was marked complete — shown
                            on the incident timeline and reconstruction report) was captured but
                            never displayed here, so the card said "Completed" with no evidence of
                            what was actually done. */}
                        {(action.status === 'Complete' || action.status === 'Completed') && action.completion_evidence && (
                          <p className="text-xs text-foreground mb-3 bg-muted/60 border border-border rounded px-2 py-1.5">
                            <span className="font-medium">Evidence: </span>{action.completion_evidence}
                          </p>
                        )}

                        <div className="flex flex-wrap gap-2">
                            {action.verified_by_rm && (
                                <div className="flex items-center gap-1.5 px-2 py-1 bg-primary text-primary-foreground text-xs  uppercase ">
                                    RM VERIFIED
                                </div>
                            )}
                            {action.verified_by_ri && (
                                <div className="flex items-center gap-1.5 px-2 py-1 bg-destructive text-primary-foreground text-xs  uppercase  ">
                                    RI VERIFIED
                                </div>
                            )}
                            {(action.effectiveness_outcome || action.effectiveness) && (
                                <div className={`flex items-center gap-1.5 px-2 py-1 text-xs  uppercase   ${(() => {
                                    const e = (action.effectiveness_outcome || action.effectiveness || '').toLowerCase();
                                    return e === 'effective' ? 'bg-success text-primary-foreground'
                                      : (e.includes('partial') || e === 'neutral') ? 'bg-[var(--oc-warning-solid)] text-white'
                                      : 'bg-destructive text-primary-foreground';
                                })()}`}>
                                    {action.effectiveness_outcome || action.effectiveness}
                                </div>
                            )}
                        </div>
                      </div>

                      <div className="ml-4 text-right flex flex-col items-end gap-2">
                        <p className="text-xs  uppercase text-muted-foreground">
                            {new Date(action.created_at).toLocaleDateString('en-GB')}
                        </p>
                        
                        <div className="flex gap-2">
                            {(action.status !== 'Complete' && action.status !== 'Completed') && (
                                <button 
                                    onClick={() => setShowCompletionModal({ id: action.id, title: action.title || action.description })}
                                    className="text-xs  uppercase underline hover:text-primary transition-colors"
                                >
                                    Complete Action
                                </button>
                            )}

                            {/* Reassign an open action to a different Team Leader (RM/Admin) — Finding F */}
                            {['REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(userRole) && action.status !== 'Complete' && action.status !== 'Completed' && teamLeaders.length > 0 && (
                                <select
                                    value=""
                                    onChange={(e) => reassignAction(action.id, e.target.value)}
                                    title="Reassign to a Team Leader"
                                    className="text-xs uppercase border border-border bg-card px-1 py-1"
                                >
                                    <option value="">Reassign…</option>
                                    {teamLeaders.map((tl) => <option key={tl.id} value={tl.id}>{tl.name || `${tl.first_name || ''} ${tl.last_name || ''}`.trim()}</option>)}
                                </select>
                            )}

                            {/* No Team Leaders loaded — explain the empty control instead of hiding it silently (Finding C parity). */}
                            {['REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(userRole) && action.status !== 'Complete' && action.status !== 'Completed' && teamLeaders.length === 0 && (
                                <span
                                    className="text-xs uppercase text-warning-ink self-center"
                                    title="No active Team Leaders found to reassign to — ensure a TL is granted the role, active, and mapped to this service (Admin → Users)."
                                >
                                    No TLs to reassign
                                </span>
                            )}

                            {/* Verification Button: RM/RI only + Four Eyes */}
                            {(['REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'].includes(userRole) && 
                              action.created_by !== currentUserId && 
                              !((userRole === 'REGISTERED_MANAGER' && action.verified_by_rm) || (['DIRECTOR', 'ADMIN', 'SUPER_ADMIN'].includes(userRole) && action.verified_by_ri))) && (
                                <button 
                                    onClick={() => setShowVerifyAction(action.id)}
                                    className="text-xs  uppercase bg-primary text-primary-foreground px-2 py-1 hover:bg-primary transition-all"
                                >
                                    Verify Action
                                </button>
                            )}

                            {(action.status === 'Complete' || action.status === 'Completed')
                              && action.review_requirement === 'EFFECTIVENESS_REQUIRED'
                              && !['Effective', 'Partially Effective', 'Not Effective', 'Neutral', 'Ineffective'].includes(String(action.effectiveness_outcome || action.effectiveness || ''))
                              && (action.effectiveness_outcome !== 'Too Early To Assess' || !action.effectiveness_due_at || new Date(action.effectiveness_due_at).getTime() <= Date.now())
                              && ['REGISTERED_MANAGER', 'DIRECTOR', 'SUPER_ADMIN'].includes(userRole) && (
                                <button
                                    onClick={() => hasImpact ? (setShowEffectivenessAction(action.id), setEffectivenessIntendedOutcome(action.intended_outcome || ''), setEffectivenessNextReviewDate('')) : (document.getElementById('rd-actions')?.scrollIntoView({ behavior: 'smooth' }), toast.error('Set the risk Impact (High/Medium/Low) first — it sits above Controls & Effectiveness.'))}
                                    disabled={!hasImpact}
                                    title={hasImpact ? 'Rate this control’s effectiveness' : 'Record the risk impact first'}
                                    className="text-xs  uppercase font-bold bg-primary text-primary-foreground px-2 py-1 hover:bg-primary transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    {action.effectiveness_outcome === 'Too Early To Assess' ? 'Complete Final Review' : 'Rate Effectiveness'}
                                </button>
                            )}
                            {(action.status === 'Complete' || action.status === 'Completed') && action.review_requirement === 'COMPLETION_ONLY' && (
                              <span className="text-xs uppercase text-muted-foreground">Completion confirmed · no effectiveness review required</span>
                            )}
                            {action.effectiveness_outcome === 'Too Early To Assess' && action.effectiveness_due_at && new Date(action.effectiveness_due_at).getTime() > Date.now() && (
                              <span className="text-xs uppercase text-info">Interim review complete · final review due {new Date(action.effectiveness_due_at).toLocaleDateString('en-GB')}</span>
                            )}
                        </div>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Response — Escalations opened against this risk. The escalation manages the response;
              the risk reads it here so leadership never writes the same note in two places.
              (Escalation → Risk Register feed.) */}
          {linkedEscalations.length > 0 && (
            <div className="bg-card border border-border p-6">
              <h2 className="text-xl text-foreground mb-1">Response — Escalations</h2>
              <p className="text-sm text-muted-foreground mb-4">
                What leadership is doing about this risk. Manage actions and notes on the escalation —
                they surface here, so you never write them twice.
              </p>
              <div className="space-y-3">
                {linkedEscalations.map((e: any) => {
                  const status = (e.lifecycle_status || e.status || 'Open') as string;
                  const isClosed = /resolved|closed/i.test(status);
                  const daysOpen = e.created_at
                    ? Math.max(0, Math.floor((Date.now() - new Date(e.created_at).getTime()) / 86400000))
                    : null;
                  return (
                    <button
                      key={e.id}
                      onClick={() => navigate(`/escalation-log?focus=${e.id}`)}
                      className="w-full text-left border border-border rounded-lg p-4 hover:border-primary transition-colors"
                    >
                      <div className="flex items-center justify-between gap-3 flex-wrap">
                        <span className={`text-xs uppercase tracking-widest font-semibold px-2 py-0.5 rounded ${isClosed ? 'bg-success-soft text-success-ink' : 'bg-warning-soft text-warning-ink'}`}>{status}</span>
                        {daysOpen !== null && !isClosed && <span className="text-xs text-muted-foreground">{daysOpen} day{daysOpen === 1 ? '' : 's'} open</span>}
                      </div>
                      <p className="text-sm text-foreground mt-2">{e.reason || e.risk_title || 'Escalation'}</p>
                      {(e.resolution_notes || e.latest_note) && (
                        <p className="text-xs text-muted-foreground mt-1">Latest: {e.resolution_notes || e.latest_note}</p>
                      )}
                      <p className="text-xs text-muted-foreground mt-1">
                        Escalated by {e.escalated_by_name || '—'}{e.created_at ? ` · ${new Date(e.created_at).toLocaleDateString('en-GB')}` : ''}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Timeline */}
          <div className="bg-card border border-border p-6">
            <div className="flex justify-between items-center mb-4">
              <h2 id="rd-reviews" className="text-xl  text-foreground">Leadership Decision Log</h2>
              <button
                onClick={() => setShowAddEvent(true)}
                className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground hover:bg-[var(--oc-cta-hover)] transition-colors"
              >
                <Plus className="w-4 h-4" />
                Add Event
              </button>
            </div>
            <div className="space-y-4">
              {timeline.length === 0 ? (
                <div className="text-center py-8 text-muted-foreground">
                  No timeline events available
                </div>
              ) : (
                timeline.map((entry, idx) => (
                  <div key={entry.id || idx} className="flex gap-4">
                    <div className="relative">
                      <div className="w-3 h-3 bg-primary mt-1.5" />
                      {idx < timeline.length - 1 && (
                        <div className="absolute top-6 left-1/2 -translate-x-1/2 w-0.5 h-12 bg-[var(--oc-neutral-solid)]" />
                      )}
                    </div>
                    <div className="flex-1 pb-6">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm text-muted-foreground">
                          {entry.created_at ? new Date(entry.created_at).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'N/A'}
                        </p>
                        {entry.record && entry.record !== 'Risk Event' && (
                          <span className="text-xs px-2 py-0.5 border border-border bg-muted text-muted-foreground">
                            {entry.record}{entry.status ? ` · ${entry.status}` : ''}
                          </span>
                        )}
                      </div>
                      <p className="text-foreground">
                        {entry.link ? (
                          <a href={entry.link} className="hover:underline">
                            {(entry.description || '')
                              .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
                              .replace(/signal cluster/i, 'signal pattern')
                              .replace(/\s{2,}/g, ' ')
                              .trim()}
                          </a>
                        ) : (entry.description || '')
                          .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
                          .replace(/signal cluster/i, 'signal pattern')
                          .replace(/\s{2,}/g, ' ')
                          .trim()}
                      </p>
                      {entry.evidence && (
                        <p className="text-sm text-muted-foreground italic">Evidence: {entry.evidence}</p>
                      )}
                      <p className="text-sm text-muted-foreground">{entry.created_by_name || 'Unknown'}</p>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Risk Details */}
          <div className="bg-card border border-border p-6">
            <h2 className="text-xl  mb-4 text-foreground">Risk Details</h2>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <p className="text-sm text-muted-foreground mb-1">Category</p>
                <p className="text-foreground">{risk.category_name || 'General'}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground mb-1">Review Due Date</p>
                <p className="text-foreground">
                  {risk.review_due_date ? new Date(risk.review_due_date).toLocaleDateString('en-GB') : 'Not set'}
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground mb-1">Last Updated</p>
                <p className="text-foreground">
                  {risk.updated_at ? new Date(risk.updated_at).toLocaleDateString('en-GB') : 'N/A'}
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground mb-1">Source</p>
                <p className="text-foreground">{risk.metadata?.source || 'Manual'}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
      
      {/* Add Action Modal */}
      {showAddAction && (
        <div className="fixed inset-0 backdrop-blur-md bg-primary/30 flex items-center justify-center z-50">
          <div className="bg-card border border-border p-6 w-full max-w-md max-h-[90vh] overflow-y-auto">
            <h2 className="text-xl  mb-4 text-foreground">Add New Action</h2>
            
            <div className="space-y-4">
              {actionTemplates.length > 0 && (
                <div>
                  <label className="block mb-2 text-foreground">Start from a template <span className="text-muted-foreground text-sm">(optional)</span></label>
                  <select
                    defaultValue=""
                    onChange={(e) => {
                      const t = actionTemplates.find((x) => x.id === e.target.value);
                      if (t) setNewAction({ ...newAction, title: t.title, action: t.description || newAction.action });
                    }}
                    className="w-full px-4 py-2 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
                  >
                    <option value="">— Choose an action template —</option>
                    {actionTemplates.map((t) => <option key={t.id} value={t.id}>{t.domain_name ? `[${t.domain_name}] ` : ""}{t.title}</option>)}
                  </select>
                </div>
              )}
              <div>
                <label className="block mb-2 text-foreground ">Action Title</label>
                <input
                  type="text"
                  value={newAction.title}
                  onChange={(e) => setNewAction({...newAction, title: e.target.value})}
                  className="w-full px-4 py-2 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
                  placeholder="e.g. Update Care Plan"
                />
              </div>

              <div>
                <label className="block mb-2 text-foreground ">Action Description</label>
                <textarea
                  value={newAction.action}
                  onChange={(e) => setNewAction({...newAction, action: e.target.value})}
                  className="w-full h-20 px-4 py-3 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground resize-none"
                  placeholder="Describe the action to be taken..."
                />
              </div>
              
              <div>
                <label className="block mb-2 text-foreground ">Assign To</label>
                <select
                  value={newAction.assigned_to}
                  onChange={(e) => setNewAction({...newAction, assigned_to: e.target.value})}
                  className="w-full px-4 py-2 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
                >
                  <option value="">{isStrategicRisk ? 'Select leadership owner…' : 'Auto-assign to service Team Leader'}</option>
                  {eligibleActionOwners.map((tl) => (
                    <option key={tl.id} value={tl.id}>
                      {tl.name || `${tl.first_name || ''} ${tl.last_name || ''}`.trim()}{tl.role ? ` (${tl.role.replace(/_/g, ' ').toLowerCase()})` : ''}
                    </option>
                  ))}
                </select>
                {eligibleActionOwners.length === 0 && !isStrategicRisk && (
                  <p className="mt-2 text-xs text-warning-ink">No named Team Leaders available — the action will auto-assign to the service Team Leader. To pick a specific person, ensure a TL is granted the role, active, and mapped to this service (Admin → Users).</p>
                )}
                {eligibleActionOwners.length === 0 && isStrategicRisk && (
                  <p className="mt-2 text-xs text-danger">No eligible leadership owner is available. Add or activate an RM, Director or Responsible Individual before creating this action.</p>
                )}
                {isStrategicRisk && (
                  <p className="mt-2 text-xs text-info">Strategic and cross-service actions require an explicitly selected leadership owner; they are never auto-assigned to an arbitrary service Team Leader.</p>
                )}
                {/* Prevent new work before old work — soft advisory, never a hard block. */}
                {newAction.assigned_to && (overdueByUser[newAction.assigned_to] ?? 0) >= 3 && (
                  <p className="mt-2 text-xs text-warning-ink bg-warning-soft border border-warning-border rounded px-2 py-1.5">
                    ⚠ This person already has {overdueByUser[newAction.assigned_to]} overdue action(s). Consider clearing or reassigning that backlog before adding more routine work.
                  </p>
                )}
              </div>

              <div>
                <label className="block mb-2 text-foreground ">Review requirement</label>
                <select
                  value={newAction.review_requirement}
                  onChange={(e) => setNewAction({...newAction, review_requirement: e.target.value as any, intended_outcome: e.target.value === 'COMPLETION_ONLY' ? '' : newAction.intended_outcome})}
                  className="w-full px-4 py-2 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
                >
                  <option value="EFFECTIVENESS_REQUIRED">Review whether this worked</option>
                  <option value="COMPLETION_ONLY">Confirm completion only</option>
                </select>
              </div>

              {newAction.review_requirement === 'EFFECTIVENESS_REQUIRED' && (
                <div>
                  <label className="block mb-2 text-foreground">Intended outcome</label>
                  <textarea
                    value={newAction.intended_outcome}
                    onChange={(e) => setNewAction({...newAction, intended_outcome: e.target.value})}
                    className="w-full h-20 px-4 py-3 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground resize-none"
                    placeholder="What should change if this action works?"
                  />
                  <p className="mt-1 text-xs text-muted-foreground">This becomes the benchmark for the later effectiveness review.</p>
                </div>
              )}
              
              <div>
                <label className="block mb-2 text-foreground ">Due date</label>
                <input
                  type="date"
                  value={newAction.due_date}
                  min={new Date().toISOString().split('T')[0]}
                  onChange={(e) => setNewAction({...newAction, due_date: e.target.value})}
                  className="w-full px-4 py-2 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
                />
              </div>

              {actions.some((a) => !['Complete', 'Completed', 'Cancelled'].includes(a.status)) && (
                <div className="rounded border border-warning-border bg-warning-soft p-3 text-xs text-warning-ink">
                  <p className="font-semibold">Existing open actions for this risk</p>
                  <ul className="mt-1 list-disc pl-4">
                    {actions.filter((a) => !['Complete', 'Completed', 'Cancelled'].includes(a.status)).slice(0, 5).map((a) => (
                      <li key={a.id}>{a.title || a.description}{a.assigned_to_name ? ` — ${a.assigned_to_name}` : ''}</li>
                    ))}
                  </ul>
                  <p className="mt-2">Check that this is additional work rather than a duplicate.</p>
                </div>
              )}
            </div>
            
            <div className="flex justify-end gap-3 mt-6">
              <button
                onClick={() => {
                  setShowAddAction(false);
                  setNewAction({ title: "", action: "", due_date: "", assigned_to: "", review_requirement: "EFFECTIVENESS_REQUIRED", intended_outcome: "" });
                }}
                className="px-4 py-2 bg-card text-foreground border border-border hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleAddAction}
                disabled={isSubmitting}
                className="px-4 py-2 bg-primary text-primary-foreground hover:bg-[var(--oc-cta-hover)] transition-colors disabled:opacity-50"
              >
                {isSubmitting ? 'Adding...' : 'Add Action'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Event Modal */}
      {showAddEvent && (
        <div className="fixed inset-0 backdrop-blur-md bg-primary/30 flex items-center justify-center z-50">
          <div className="bg-card border border-border p-6 w-full max-w-md max-h-[90vh] overflow-y-auto">
            <h2 className="text-xl  mb-4 text-foreground">Add Timeline Event</h2>
            
            <div className="space-y-4">
              <div>
                <label className="block mb-2 text-foreground ">Event Type</label>
                <select
                  value={newEvent.event_type}
                  onChange={(e) => setNewEvent({...newEvent, event_type: e.target.value as any})}
                  className="w-full px-4 py-2 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
                >
                  <option value="updated">Updated</option>
                  <option value="review">Review</option>
                  <option value="escalation">Escalation</option>
                  <option value="mitigation">Mitigation</option>
                  <option value="other">Other</option>
                </select>
              </div>

              <div>
                <label className="block mb-2 text-foreground ">Description</label>
                <textarea
                  value={newEvent.description}
                  onChange={(e) => setNewEvent({...newEvent, description: e.target.value})}
                  className="w-full h-24 px-4 py-3 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground resize-none"
                  placeholder="Describe what happened..."
                />
              </div>
            </div>
            
            <div className="flex justify-end gap-3 mt-6">
              <button
                onClick={() => {
                  setShowAddEvent(false);
                  setNewEvent({ event_type: "updated", description: "" });
                }}
                className="px-4 py-2 bg-card text-foreground border border-border hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleAddEvent}
                disabled={isSubmittingEvent}
                className="px-4 py-2 bg-primary text-primary-foreground hover:bg-[var(--oc-cta-hover)] transition-colors disabled:opacity-50"
              >
                {isSubmittingEvent ? 'Adding...' : 'Add Event'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Verification Modal */}
      {showVerifyAction && (
        <div className="fixed inset-0 backdrop-blur-md bg-primary/30 flex items-center justify-center z-50">
          <div className="bg-card border border-border p-8 w-full max-w-lg ">
            <div className="flex items-center gap-3 mb-6">
                <div className="w-12 h-12 bg-primary flex items-center justify-center text-primary-foreground  text-2xl">V</div>
                <div>
                    <h2 className="text-2xl  uppercase  tracking-tighter">Independent Verification</h2>
                    <p className="text-xs  text-muted-foreground uppercase tracking-widest leading-none">Four-Eyes Governance Protocol</p>
                </div>
            </div>
            
            <p className="text-sm  mb-6 p-4 border-l-4 border-primary bg-primary/5">
                I confirm that I have reviewed the evidence for this action and verified it has been implemented correctly in accordance with company policy.
            </p>

            {(() => { const a = actions.find(x => x.id === showVerifyAction); return a && (a.completion_rationale || a.completion_note) ? (
              <div className="mb-6 p-4 bg-muted/40 border border-border rounded-lg">
                <p className="text-xs uppercase text-muted-foreground mb-1.5 tracking-widest">Team leader's account{a.completion_outcome ? ` · ${a.completion_outcome}` : ''}{a.completed_at ? ` · ${new Date(a.completed_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}` : ''}</p>
                {a.completion_rationale && <p className="text-sm text-foreground whitespace-pre-line">{a.completion_rationale}</p>}
                {a.completion_note && <p className="text-sm text-muted-foreground mt-2 whitespace-pre-line">{a.completion_note}</p>}
              </div>
            ) : null; })()}

            <div className="space-y-4">
              <div>
                <label className="block text-xs  uppercase text-muted-foreground mb-1 tracking-widest">Verification Notes</label>
                <textarea
                  value={verificationNotes}
                  onChange={(e) => setVerificationNotes(e.target.value)}
                  className="w-full h-32 px-4 py-3 bg-card border border-input focus:outline-none focus:ring-0 text-lg  resize-none"
                  placeholder="Summarize the verification evidence..."
                />
              </div>
            </div>
            
            <div className="flex justify-end gap-3 mt-8">
              <button
                onClick={() => {
                  setShowVerifyAction(null);
                  setVerificationNotes("");
                }}
                className="px-6 py-2 bg-card text-foreground  uppercase tracking-widest border border-border hover:bg-muted transition-all"
              >
                Cancel
              </button>
              <button
                onClick={handleVerifyAction}
                disabled={isVerifying || !verificationNotes}
                className="px-6 py-2 bg-primary text-primary-foreground  uppercase tracking-widest hover:bg-primary transition-all disabled:opacity-50"
              >
                {isVerifying ? 'Signing Off...' : 'Confirm Sign-Off'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Effectiveness Modal */}
      {showEffectivenessAction && (
        <div className="fixed inset-0 backdrop-blur-md bg-primary/30 flex items-center justify-center z-50">
          <div className="bg-card border border-border p-8 w-full max-w-lg ">
            <h2 className="text-2xl  uppercase  tracking-tighter mb-4">Rate Effectiveness</h2>
            <p className="text-sm  mb-6">
                Did this action effectively mitigate the risk or prevent recurrence?
            </p>

            {(() => { const a = actions.find(x => x.id === showEffectivenessAction); return a && (a.completion_rationale || a.completion_note) ? (
              <div className="mb-6 p-4 bg-muted/40 border border-border rounded-lg">
                <p className="text-xs uppercase text-muted-foreground mb-1.5 tracking-widest">Team leader's account{a.completion_outcome ? ` · ${a.completion_outcome}` : ''}{a.completed_at ? ` · ${new Date(a.completed_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}` : ''}</p>
                {a.completion_rationale && <p className="text-sm text-foreground whitespace-pre-line">{a.completion_rationale}</p>}
                {a.completion_note && <p className="text-sm text-muted-foreground mt-2 whitespace-pre-line">{a.completion_note}</p>}
              </div>
            ) : null; })()}

            <label className="block text-xs uppercase tracking-widest text-muted-foreground mb-2">Intended outcome</label>
            <textarea value={effectivenessIntendedOutcome} onChange={(e) => setEffectivenessIntendedOutcome(e.target.value)} rows={2} placeholder="What should have changed if this action worked?" className="w-full border border-input bg-card p-3 text-sm mb-4 focus:outline-none focus:border-primary" />

            <div className="flex gap-3 mb-8">
                <button
                    onClick={() => setEffectivenessRating('Effective')}
                    className={`flex-1 py-3 text-sm uppercase tracking-wide border-2 transition-all ${
                        effectivenessRating === 'Effective' ? 'bg-success text-primary-foreground border-success' : 'bg-card text-foreground border-border hover:bg-muted'
                    }`}
                >
                    Effective
                </button>
                <button
                    onClick={() => setEffectivenessRating('Partially Effective')}
                    className={`flex-1 py-3 text-sm uppercase tracking-wide border-2 transition-all ${
                        effectivenessRating === 'Partially Effective' ? 'bg-[var(--oc-warning-solid)] text-white border-warning-border' : 'bg-card text-foreground border-border hover:bg-muted'
                    }`}
                >
                    Partially
                </button>
                <button
                    onClick={() => setEffectivenessRating('Not Effective')}
                    className={`flex-1 py-3 text-sm uppercase tracking-wide border-2 transition-all ${
                        effectivenessRating === 'Not Effective' ? 'bg-destructive text-primary-foreground border-destructive' : 'bg-card text-foreground border-border hover:bg-muted'
                    }`}
                >
                    Not Effective
                </button>
                <button
                    onClick={() => setEffectivenessRating('Too Early To Assess')}
                    className={`flex-1 py-3 text-sm uppercase tracking-wide border-2 transition-all ${effectivenessRating === 'Too Early To Assess' ? 'bg-[var(--oc-info-solid)] text-white border-info-border' : 'bg-card text-foreground border-border hover:bg-muted'}`}
                >
                    Too Early
                </button>
            </div>

            <label className="block text-xs uppercase tracking-widest text-muted-foreground mb-2">Evidence {effectivenessRating !== 'Too Early To Assess' && <span className="text-destructive">*</span>}</label>
            <textarea
              value={effectivenessEvidence}
              onChange={(e) => setEffectivenessEvidence(e.target.value)}
              rows={4}
              placeholder="What evidence shows this control worked (or didn't)? e.g. MAR audit over 7 days, zero recurrences."
              className="w-full border border-input bg-card p-3 text-sm mb-1 focus:outline-none focus:border-primary"
            />
            {(() => { const ra = actions.find((x) => x.id === showEffectivenessAction); const sched = ra?.effectiveness_due_at; return !!sched && new Date(sched).getTime() > Date.now(); })() && <div className="mb-4">
              <div className="text-xs font-semibold text-warning-ink bg-warning-soft border border-warning-border rounded px-2 py-1 mb-2 inline-block">Reviewing before scheduled date</div>
              <label className="block text-xs uppercase tracking-widest text-muted-foreground mb-2">Why are you reviewing before the scheduled date?</label>
              <textarea value={effectivenessEarlyReason} onChange={(e) => setEffectivenessEarlyReason(e.target.value)} rows={2} className="w-full border border-input bg-card p-3 text-sm" placeholder="Explain what has changed or why an assessment is needed now." />
            </div>}
            {(effectivenessRating === 'Too Early To Assess' || effectivenessRating === 'Not Effective' || effectivenessRating === 'Partially Effective') && <div className="mb-4"><label className="block text-xs uppercase tracking-widest text-muted-foreground mb-2">{effectivenessRating === 'Too Early To Assess' ? 'Next review date' : effectivenessRating === 'Not Effective' ? 'Re-review date (required)' : 'Re-review date (optional)'}</label><input type="date" min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)} value={effectivenessNextReviewDate} onChange={(e) => setEffectivenessNextReviewDate(e.target.value)} className="w-full border border-input bg-card p-3 text-sm" /></div>}
            {effectivenessRating === 'Too Early To Assess' && <div className="mb-4"><label className="block text-xs uppercase tracking-widest text-muted-foreground mb-2">What evidence is still needed?</label><textarea value={effectivenessEvidenceStillNeeded} onChange={(e) => setEffectivenessEvidenceStillNeeded(e.target.value)} rows={2} className="w-full border border-input bg-card p-3 text-sm" placeholder="What would let you reach a final judgement next time?" /></div>}

            <label className="block text-xs uppercase tracking-widest text-muted-foreground mb-2">Supporting document <span className="text-muted-foreground normal-case tracking-normal">(optional · JPG or PDF)</span></label>
            <input
              type="file"
              accept=".jpg,.jpeg,.pdf,image/jpeg,application/pdf"
              onChange={(e) => setEffectivenessFile(e.target.files?.[0] || null)}
              className="w-full text-sm mb-1 file:mr-3 file:py-2 file:px-4 file:border-0 file:bg-primary file:text-primary-foreground file:uppercase file:tracking-widest file:text-xs hover:file:bg-primary/90"
            />
            {effectivenessFile && <p className="text-xs text-muted-foreground mb-6">{effectivenessFile.name} · {(effectivenessFile.size / 1024).toFixed(0)} KB</p>}

            <div className="flex justify-end gap-3">
              <button
                onClick={() => { setShowEffectivenessAction(null); setEffectivenessEvidence(""); setEffectivenessIntendedOutcome(""); setEffectivenessNextReviewDate(""); setEffectivenessEarlyReason(""); setEffectivenessEvidenceStillNeeded(""); setEffectivenessFile(null); }}
                className="px-6 py-2 bg-card text-foreground  uppercase tracking-widest border border-border hover:bg-muted transition-all"
              >
                Cancel
              </button>
              <button
                onClick={handleRateEffectiveness}
                disabled={isRating || !effectivenessIntendedOutcome.trim() || (effectivenessRating !== 'Too Early To Assess' && !effectivenessEvidence.trim()) || ((effectivenessRating === 'Too Early To Assess' || effectivenessRating === 'Not Effective') && !effectivenessNextReviewDate)}
                className="px-6 py-2 bg-primary text-primary-foreground  uppercase tracking-widest hover:bg-primary transition-all disabled:opacity-50"
              >
                {isRating ? 'Saving...' : 'Submit Rating'}
              </button>
            </div>
          </div>
        </div>
      )}
      {showCompletionModal && (
        <ActionCompletionModal
          actionId={showCompletionModal.id}
          actionTitle={showCompletionModal.title}
          onClose={() => setShowCompletionModal(null)}
          onSuccess={() => id && loadRiskDetails(id)}
        />
      )}

      {/* Escalate Modal */}
      {showEscalateModal && (
        <div className="fixed inset-0 backdrop-blur-md bg-primary/30 flex items-center justify-center z-50">
          <div className="bg-card border border-border p-6 w-full max-w-md max-h-[90vh] overflow-y-auto">
            <h2 className="text-xl mb-4 text-foreground font-semibold">Escalate Risk</h2>
            
            <div className="space-y-4">
              <div>
                <label className="block mb-2 text-foreground">Escalation Reason</label>
                <textarea
                  name="reason"
                  value={escalationReason}
                  onChange={(e) => setEscalationReason(e.target.value)}
                  className="w-full h-24 px-4 py-3 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground resize-none"
                  placeholder="Summarize the reason for escalation..."
                />
              </div>
            </div>
            
            <div className="flex justify-end gap-3 mt-6">
              <button
                onClick={() => {
                  setShowEscalateModal(false);
                  setEscalationReason("");
                }}
                className="px-4 py-2 bg-card text-foreground border border-border hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleEscalate}
                disabled={isEscalating || !escalationReason}
                className="px-4 py-2 bg-primary text-primary-foreground hover:bg-[var(--oc-cta-hover)] transition-colors disabled:opacity-50"
              >
                {isEscalating ? 'Escalating...' : 'Submit'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showCloseModal && (
        <div className="fixed inset-0 backdrop-blur-md bg-primary/30 flex items-center justify-center z-50 p-4">
          <div className="bg-card border border-border p-6 w-full max-w-md max-h-[90vh] overflow-y-auto">
            <h2 className="text-xl mb-1 text-foreground font-semibold">Close Risk</h2>
            <p className="text-xs text-muted-foreground mb-4">Task completion does not close a risk. Closure requires a Risk Review confirming the underlying risk has genuinely reduced, then a verdict. A 60-day recurrence window opens automatically.</p>

            {/* Chapter 6 — the four-question Risk Review, derived from evidence. */}
            {closureReview && (
              <div className="mb-4 rounded-lg border border-border p-3">
                <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">Risk Review</div>
                {[
                  ["Are all required actions complete?", closureReview.questions?.actions_complete, `${closureReview.detail?.actions_open ?? 0} open`],
                  ["Have interventions been effective?", closureReview.questions?.interventions_effective, `${closureReview.detail?.effective_controls ?? 0} rated effective`],
                  ["Is the linked-risk trajectory non-deteriorating?", closureReview.questions?.trajectory_improved, `${closureReview.detail?.trajectory_direction ?? "Pending"}`],
                  ["Are genuine linked signals no longer being received?", closureReview.questions?.no_recurring_signals, `${closureReview.detail?.signals_last_14d ?? 0} governance_pulses signal(s) in last 14d`],
                ].map(([q, ok, detail]: any, i: number) => (
                  <div key={i} className="flex items-center justify-between gap-2 py-1 text-sm">
                    <span className="text-foreground">{q}</span>
                    <span className={`text-xs font-medium whitespace-nowrap ${ok ? "text-success-ink" : "text-warning-ink"}`}>{ok ? "✓" : "!"} {detail}</span>
                  </div>
                ))}
                <p className="text-xs text-muted-foreground mt-2">
                  Evidence scope: signals linked to this risk/source pattern · canonical trajectory {closureReview.detail?.trajectory_calculation_version || "trajectory-v3"}
                </p>
                {closureReview.eligible && (
                  <p className="text-xs text-success-ink mt-2 border-t border-border pt-2">Canonical linked-risk evidence passed the closure gate. The RM may now record a verdict and rationale.</p>
                )}
              </div>
            )}

            {/* 20 Nov 2026 developer brief ("Risk Review guided steps"): "What to check before
                closing the risk" — up to 3 numbered pointers, each shown only while its own check
                still needs attention, hidden entirely once every closure check has passed. Replaces
                the old flat list of blocking records with the brief's guided-steps panel. */}
            {closureReview && !closureReview.eligible && (() => {
              const openActions: any[] = closureReview.blocking_records?.actions || [];
              const openEffectiveness: any[] = closureReview.blocking_records?.effectiveness_reviews || [];
              const openEscalations: any[] = closureReview.blocking_records?.escalations || [];
              const controlsNeedWork = !closureReview.questions?.interventions_effective;
              const steps: Array<{ text: string; onClick?: () => void; records?: any[] }> = [];
              if (openActions.length > 0) {
                steps.push({ text: "Check the open action on the Risk Assessment.", records: openActions });
              }
              if (controlsNeedWork || openEffectiveness.length > 0) {
                steps.push({ text: "Review whether the controls are working.", records: openEffectiveness });
              }
              if (openEscalations.length > 0) {
                steps.push({ text: "Check what is outstanding on the linked escalation.", records: openEscalations });
              }
              steps.push({ text: "Review the resolution verdict.", onClick: () => verdictSelectRef.current?.focus() });
              return (
                <div className="mb-4 rounded-lg border bg-teal-50 border-teal-200 p-3">
                  <div className="text-xs font-semibold uppercase tracking-wide text-teal-800 mb-2">What to check before closing the risk</div>
                  <ol className="list-decimal list-inside space-y-1.5 text-sm text-foreground">
                    {steps.map((step, i) => (
                      <li key={i}>
                        {step.onClick ? (
                          <button type="button" onClick={step.onClick} className="font-semibold text-left underline underline-offset-2 hover:text-teal-800">{step.text}</button>
                        ) : (
                          <span className="font-semibold">{step.text}</span>
                        )}
                        {step.records?.map((record: any) => (
                          <button key={record.id} type="button" onClick={() => navigate(record.href)}
                            className="block mt-0.5 ml-0.5 text-left text-xs underline underline-offset-2 text-teal-700 hover:text-teal-900">
                            {record.title} · {record.status || record.current_rating}
                          </button>
                        ))}
                      </li>
                    ))}
                  </ol>
                </div>
              );
            })()}

            <div className="space-y-4">
              <div>
                <label className="block mb-2 text-foreground text-sm">Resolution verdict</label>
                <select
                  ref={verdictSelectRef}
                  value={closeVerdict}
                  onChange={(e) => setCloseVerdict(e.target.value)}
                  className="w-full px-3 py-2 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
                >
                  <option value="">Choose a verdict…</option>
                  <option value="__monitor__">Continue monitoring — keep risk open</option>
                  {/* 20 Nov 2026 developer brief ("Risk Review guided steps"): these three verdicts
                      should be blocked, not just the submit button, while closure checks are
                      outstanding — the picker itself should show what's actually available. */}
                  <option value="Resolved — controls effective" disabled={closureReview && !closureReview.eligible}>Resolved — controls effective</option>
                  <option value="Resolved — no longer applicable" disabled={closureReview && !closureReview.eligible}>Resolved — no longer applicable</option>
                  <option value="Tolerated — risk accepted" disabled={closureReview && !closureReview.eligible}>Tolerated — risk accepted</option>
                </select>
                {closeVerdict === "__monitor__" && (
                  <p className="text-xs text-muted-foreground mt-1">Records your review and keeps the risk open — use this when it is not yet ready to close (e.g. signals still within the recurrence window). It completes the risk-review obligation so weekly governance can proceed.</p>
                )}
                {closeVerdict === "Resolved — controls effective" && (
                  <p className="text-xs text-warning-ink mt-1">Allowed only if a control on this risk has been rated Effective.</p>
                )}
              </div>
              {closeVerdict === "__monitor__" && (
                <div>
                  <label className="block mb-2 text-foreground text-sm">Next review date</label>
                  <input type="date" min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)}
                    value={monitorDate} onChange={(e) => setMonitorDate(e.target.value)}
                    className="w-full px-3 py-2 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground" />
                </div>
              )}
              <div>
                <label className="block mb-2 text-foreground text-sm">Rationale</label>
                <textarea
                  value={closeReason}
                  onChange={(e) => setCloseReason(e.target.value)}
                  className="w-full h-24 px-4 py-3 bg-card border border-input focus:outline-none focus:ring-2 focus:ring-ring text-foreground resize-none"
                  placeholder="Why is this risk being closed, and how do you know it is resolved?"
                />
              </div>
            </div>
            <div className="flex justify-end gap-3 mt-6">
              <button
                onClick={() => { setShowCloseModal(false); setCloseVerdict(""); setCloseReason(""); setMonitorDate(""); }}
                className="px-4 py-2 bg-card text-foreground border border-border hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              {closeVerdict === "__monitor__" ? (
                <button
                  onClick={handleMonitorReview}
                  disabled={isClosing || !closeReason.trim() || !monitorDate}
                  className="px-4 py-2 bg-primary text-primary-foreground hover:opacity-90 transition-colors disabled:opacity-50"
                >
                  {isClosing ? 'Saving…' : 'Record review · keep monitoring'}
                </button>
              ) : (
                <button
                  onClick={handleCloseRisk}
                  disabled={isClosing || !closeVerdict || !closeReason.trim() || (closureReview && !closureReview.eligible)}
                  title={closureReview && !closureReview.eligible ? closureReview.blockers?.join(" ") : undefined}
                  className="px-4 py-2 bg-success text-primary-foreground hover:opacity-90 transition-colors disabled:opacity-50"
                >
                  {isClosing ? 'Closing…' : 'Close with verdict'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );

}

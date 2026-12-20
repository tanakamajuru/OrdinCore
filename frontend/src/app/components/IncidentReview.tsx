import { useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import { ArrowLeft, Clock, Shield, AlertTriangle, Download, CheckCircle2, Circle } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { Button } from "./ui/button";
import { LearningCapture } from "./LearningCapture";
import apiClient from "@/services/apiClient";

// 22 Nov 2026 brief -> Serious Incident workflow, Steps 3-4. Assign/track/complete a serious
// incident review, backed by incident_reviews (migration 216) via incidentReviews.service.ts.
// Draft fields follow guidedWork.service.ts's own NEEDS_YOU/WAITING split: this screen only ever
// toggles is_waiting explicitly (never inferred), and "Complete" is a distinct action from
// "Save draft" so an in-progress review keeps showing in My Work until it is genuinely finished.
//
// Case Management Review directive (19-20 Dec 2026), Stage B: reorganised into a 6-tab workspace
// (Overview / Findings / Actions / External / Learning / Decision) with free navigation and
// per-tab completion indicators, instead of one long scrolling form. Every state variable, API
// call and validation rule below is unchanged from the single-form version -- only the JSX layout
// changed, so nothing about what gets saved, when, or under what conditions, was touched.

const OUTCOMES = [
  "Further investigation required",
  "Actions or checks outstanding",
  "Ready for resolution",
  "Refer for leadership oversight",
] as const;
const TERMINAL_OUTCOMES = new Set<string>(["Ready for resolution", "Refer for leadership oversight"]);
const MANAGER_ROLES = ["REGISTERED_MANAGER", "DIRECTOR", "ADMIN", "SUPER_ADMIN"];

type TabKey = "overview" | "findings" | "actions" | "external" | "learning" | "decision";
const TABS: { key: TabKey; label: string }[] = [
  { key: "overview", label: "Case overview" },
  { key: "findings", label: "Review findings" },
  { key: "actions", label: "Actions & effectiveness" },
  { key: "external", label: "External involvement" },
  { key: "learning", label: "Learning" },
  { key: "decision", label: "Decision" },
];

function fmtDate(v?: string | null): string {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}
function fmtDateTime(v?: string | null): string {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("en-GB");
}
function toDateInput(v?: string | null): string {
  if (!v) return "";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

const DRAFT_KEYS = [
  "facts", "impact", "warning_signs", "contributing_factors", "evidence_gaps",
  "timeliness_notes", "response_evaluation", "effectiveness_notes", "effectiveness_evidence_needed",
  "effectiveness_recheck_at", "external_reference_notes",
] as const;

// Governance Case Management (29 Nov 2026 brief, Case Review PDF §3/§4/§6). Internal investigation,
// progress-since-previous-review and professionals'-discussion/meeting sections, saved as draft
// fields on the same incident_reviews round (migration 220).
const INVESTIGATION_KEYS = ["investigation_remit", "checks_undertaken", "investigation_findings"] as const;
const FOLLOWUP_KEYS = ["meeting_referral_details", "latest_instructions"] as const;
const PROGRESS_DIRECTIONS = ["Improving", "Stable", "Deteriorating", "No material change", "Unclear"] as const;

const FIELD_LABELS: Record<string, string> = {
  facts: "Facts",
  impact: "Impact",
  warning_signs: "Warning signs",
  contributing_factors: "Contributing factors",
  evidence_gaps: "Evidence gaps",
  timeliness_notes: "Timeliness",
  response_evaluation: "Response",
  effectiveness_notes: "Effectiveness",
  investigation_remit: "Issue to investigate and questions to answer",
  checks_undertaken: "Checks undertaken, evidence secured and accounts obtained",
  investigation_findings: "Investigation findings and unresolved questions",
  meeting_referral_details: "Meeting or referral details / reference / status",
  latest_instructions: "Latest instructions, outstanding outcome and interim measures",
};

// 2 Dec 2026: Case Management spec asks to open and review a case "from the same screen" rather
// than a click-through to a separate route. IncidentDetail.tsx now embeds this panel inline;
// the standalone /incidents/:id/review route (used by My Work links, review PDFs' back-link, and
// deep links with ?reviewId=) stays working via the thin IncidentReview wrapper below, which
// renders this same panel with the page chrome (nav + back link) around it.
export function IncidentReviewPanel({ incidentId, embedded }: { incidentId?: string; embedded?: boolean }) {
  const [searchParams] = useSearchParams();
  const reviewIdParam = searchParams.get("reviewId");
  const navigate = useNavigate();
  const { user } = useAuth();
  const userRole = (user?.role || localStorage.getItem("userRole") || "").toUpperCase().replace(/-/g, "_");
  const canManage = MANAGER_ROLES.includes(userRole);

  const [loading, setLoading] = useState(true);
  const [caseSummary, setCaseSummary] = useState<any>(null);
  const [active, setActive] = useState<any>(null);
  const [completedReviews, setCompletedReviews] = useState<any[]>([]);
  const [assignmentHistory, setAssignmentHistory] = useState<any[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [reviewers, setReviewers] = useState<any[]>([]);
  const [owners, setOwners] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [activeTab, setActiveTab] = useState<TabKey>("overview");

  const [showAssign, setShowAssign] = useState(false);
  const [assignTo, setAssignTo] = useState("");
  const [assignDue, setAssignDue] = useState("");

  const [draft, setDraft] = useState<Record<string, string>>({});
  const [progressDirection, setProgressDirection] = useState("");
  const [personViews, setPersonViews] = useState("");
  // Proposed design ("Case Detail / View completed review"): read-only lookup of one immutable
  // historical round via ?reviewId=:reviewId, instead of the live editable "active" round.
  const [historicalReview, setHistoricalReview] = useState<any>(null);
  const [isWaiting, setIsWaiting] = useState(false);
  const [waitingReason, setWaitingReason] = useState("");
  const [outcome, setOutcome] = useState("");
  const [rationale, setRationale] = useState("");
  const [nextReviewAt, setNextReviewAt] = useState("");
  // Stage 2, Governance Timeline / Case Review dev plan (15 Dec 2026): show only the pathway
  // section(s) the case's initial_route actually calls for, instead of all three "if applicable"
  // sections on every round. A reviewer can still reveal a section manually (initial_route is a
  // single value, but a case can genuinely need more than one pathway as it develops) — revealing
  // one never clears its fields, and a section already holding saved text always shows regardless
  // of initial_route, so switching routes can never silently hide or drop prior answers.
  const [revealedSections, setRevealedSections] = useState<Set<string>>(new Set());

  const [actionTitle, setActionTitle] = useState("");
  const [actionOwner, setActionOwner] = useState("");
  const [actionDue, setActionDue] = useState("");
  const [actionRationale, setActionRationale] = useState("");
  const [addingAction, setAddingAction] = useState(false);
  const [showLearning, setShowLearning] = useState(false);
  const [resolutionEligibility, setResolutionEligibility] = useState<{ eligible: boolean; blockers: string[] } | null>(null);

  const load = async () => {
    if (!incidentId) return;
    try {
      setLoading(true);
      const [caseRes, activeRes] = await Promise.all([
        apiClient.get(`/incidents/${incidentId}/review/case-summary`),
        apiClient.get(`/incidents/${incidentId}/review`),
      ]);
      const cs = (caseRes.data as any).data;
      const av = (activeRes.data as any).data;
      setCaseSummary(cs);
      setActive(av.active);
      setCompletedReviews(av.completedReviews || []);
      setAssignmentHistory(av.assignmentHistory || []);
      if (av.active) {
        setDraft({
          facts: av.active.facts || "", impact: av.active.impact || "", warning_signs: av.active.warning_signs || "",
          contributing_factors: av.active.contributing_factors || "", evidence_gaps: av.active.evidence_gaps || "",
          timeliness_notes: av.active.timeliness_notes || "", response_evaluation: av.active.response_evaluation || "",
          effectiveness_notes: av.active.effectiveness_notes || "", effectiveness_evidence_needed: av.active.effectiveness_evidence_needed || "",
          effectiveness_recheck_at: toDateInput(av.active.effectiveness_recheck_at),
          external_reference_notes: av.active.external_reference_notes || "",
          investigation_remit: av.active.investigation_remit || "", checks_undertaken: av.active.checks_undertaken || "",
          investigation_findings: av.active.investigation_findings || "",
          meeting_referral_details: av.active.meeting_referral_details || "", latest_instructions: av.active.latest_instructions || "",
        });
        setIsWaiting(!!av.active.is_waiting);
        setWaitingReason(av.active.waiting_reason || "");
        setOutcome(av.active.decision_outcome || "");
        setRationale(av.active.decision_rationale || "");
        setNextReviewAt(toDateInput(av.active.next_review_at));
        setProgressDirection(av.active.progress_direction || "");
        setPersonViews(av.active.person_views || "");
      }
      if (reviewIdParam) {
        try {
          const histRes = await apiClient.get(`/incidents/${incidentId}/review/${reviewIdParam}`);
          setHistoricalReview((histRes.data as any).data);
        } catch (err) {
          console.error("Failed to load historical review:", err);
          toast.error("Could not load that review round.");
          setHistoricalReview(null);
        }
      } else {
        setHistoricalReview(null);
      }
    } catch (err) {
      console.error("Failed to load incident review:", err);
      toast.error("Failed to load incident review.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [incidentId, reviewIdParam]);

  useEffect(() => {
    if (!incidentId) return;
    apiClient.get("/users/directory").then((r) => setOwners((r.data as any)?.data || (r.data as any) || [])).catch(() => setOwners([]));
    if (!canManage) return;
    apiClient.get(`/incidents/${incidentId}/review/eligible-reviewers`).then((r) => setReviewers((r.data as any)?.data || [])).catch(() => setReviewers([]));
  }, [incidentId, canManage]);

  // Stage A resolution-eligibility gate (incidents.service.ts getResolutionEligibility): surfaced
  // here so a reviewer sees *why* a case can't yet move to Resolved while completing this round,
  // not just a rejected PATCH later on the Incident Detail page.
  useEffect(() => {
    if (!incidentId) return;
    apiClient.get(`/incidents/${incidentId}/resolution-eligibility`)
      .then((r) => setResolutionEligibility((r.data as any)?.data || null))
      .catch(() => setResolutionEligibility(null));
  }, [incidentId, active?.status]);

  const isOwner = !!(active && user && active.assigned_to === user.id);
  const canEditActive = !!active && active.status !== "Completed" && (isOwner || ["ADMIN", "SUPER_ADMIN"].includes(userRole));

  const initialRoute: string = caseSummary?.incident?.initial_route || "";
  const hasValues = (keys: readonly string[]) => keys.some((k) => String(draft[k] || "").trim().length > 0);
  const showInvestigation = initialRoute === "Internal investigation" || hasValues(INVESTIGATION_KEYS) || revealedSections.has("investigation");
  const showFollowup = initialRoute === "Professionals' discussion" || initialRoute === "Safeguarding referral" || initialRoute === "Other"
    || hasValues(FOLLOWUP_KEYS) || revealedSections.has("followup");
  // Progress-since-previous-review only applies once there's a previous round to progress from.
  const showProgress = completedReviews.length > 0 || !!progressDirection || !!personViews.trim() || revealedSections.has("progress");
  const revealSection = (key: string) => setRevealedSections((s) => new Set(s).add(key));

  const submitAssign = async () => {
    if (!assignTo) { toast.error("Choose a reviewer."); return; }
    setBusy(true);
    try {
      await apiClient.post(`/incidents/${incidentId}/review/assign`, { assigned_to: assignTo, due_at: assignDue || null });
      toast.success("Review assigned.");
      setShowAssign(false);
      setAssignTo(""); setAssignDue("");
      await load();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || "Failed to assign review.");
    } finally { setBusy(false); }
  };

  const saveDraft = async (extra: Record<string, unknown> = {}) => {
    if (!active) return;
    setBusy(true);
    try {
      const body: Record<string, unknown> = { ...draft, ...extra };
      if (!("decision_outcome" in extra)) body.decision_outcome = outcome || null;
      if (!("decision_rationale" in extra)) body.decision_rationale = rationale || null;
      if (!("next_review_at" in extra)) body.next_review_at = nextReviewAt || null;
      if (!("progress_direction" in extra)) body.progress_direction = progressDirection || null;
      if (!("person_views" in extra)) body.person_views = personViews || null;
      const res = await apiClient.patch(`/incident-reviews/${active.id}`, body);
      const saved = (res.data as any).data;
      setActive(saved);
      toast.success("Draft saved.");
      // Governance Timeline dev brief (15 Dec 2026), Stage 1 "Protect the signed record first":
      // completeReview() awaited this call but never checked whether it actually succeeded, so a
      // failed PATCH (network error, stale version, validation) still let the POST /complete go
      // ahead against whatever the draft's typed fields already were in memory -- signing a round
      // whose findings were never actually persisted. Return the saved row so the caller can tell
      // success from failure.
      return saved;
    } catch (err: any) {
      toast.error(err?.response?.data?.message || "Failed to save draft.");
      return null;
    } finally { setBusy(false); }
  };

  const saveWaiting = async (next: boolean) => {
    if (!active) return;
    if (next && !waitingReason.trim()) { toast.error("Explain what evidence this review is waiting on."); return; }
    setBusy(true);
    try {
      const res = await apiClient.post(`/incident-reviews/${active.id}/waiting`, { is_waiting: next, reason: waitingReason });
      setActive((res.data as any).data);
      setIsWaiting(next);
      toast.success(next ? "Marked as waiting." : "No longer waiting.");
    } catch (err: any) {
      toast.error(err?.response?.data?.message || "Failed to update waiting state.");
    } finally { setBusy(false); }
  };

  const addAction = async () => {
    if (!active) return;
    if (!actionOwner) { toast.error("Choose who is responsible for this action."); return; }
    if (!actionRationale.trim()) { toast.error("Explain what this review found and why this action is needed."); return; }
    setAddingAction(true);
    try {
      await apiClient.post(`/incident-reviews/${active.id}/actions`, {
        title: actionTitle || undefined, assigned_to: actionOwner, due_date: actionDue || undefined, rationale: actionRationale,
      });
      toast.success("Action added.");
      setActionTitle(""); setActionOwner(""); setActionDue(""); setActionRationale("");
      await load();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || "Failed to add action.");
    } finally { setAddingAction(false); }
  };

  const linkLearning = async (learningId?: string) => {
    if (!active || !learningId) { setShowLearning(false); return; }
    try {
      await apiClient.post(`/incident-reviews/${active.id}/link-learning`, { learning_record_id: learningId });
      toast.success("Learning linked to this review.");
    } catch (err: any) {
      toast.error(err?.response?.data?.message || "Failed to link learning record.");
    } finally {
      setShowLearning(false);
    }
  };

  const isTerminal = TERMINAL_OUTCOMES.has(outcome);
  const openActionsCount = (caseSummary?.actions || []).filter((a: any) => !a.completed_at).length;

  const completeReview = async () => {
    if (!active) return;
    if (!outcome) { toast.error("Choose a decision outcome."); return; }
    if (!rationale.trim()) { toast.error("A rationale is required to complete this review."); return; }
    if (!isTerminal && !nextReviewAt) { toast.error("A next review date is required when another review round is needed."); return; }
    setBusy(true);
    try {
      const saved = await saveDraft({ decision_outcome: outcome, decision_rationale: rationale, next_review_at: nextReviewAt || null });
      // saveDraft already surfaced its own error toast and reset busy; stop here rather than
      // signing a completion against a draft that was never actually saved.
      if (!saved) return;
      setBusy(true);
      const res = await apiClient.post(`/incident-reviews/${active.id}/complete`, {
        decision_outcome: outcome, decision_rationale: rationale, next_review_at: isTerminal ? null : (nextReviewAt || null),
      });
      toast.success("Review completed.");
      void res;
      await load();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || "Failed to complete review.");
    } finally { setBusy(false); }
  };

  const downloadPdf = async (reviewId: string, version?: number) => {
    try {
      const res = await apiClient.get(`/incident-reviews/${reviewId}/pdf`, { responseType: "blob" });
      const url = URL.createObjectURL(res.data as Blob);
      // 3 Dec 2026 field report: the filename was just a truncated review UUID, meaningless once
      // downloaded alongside other PDFs -- use the case reference (e.g. SI-2026-0004) instead, the
      // same identifier shown everywhere else in the app for this case.
      const reference = caseSummary?.incident?.reference || reviewId;
      const safeRef = String(reference).replace(/[^a-zA-Z0-9_-]/g, "_");
      const a = document.createElement("a");
      a.href = url;
      a.download = `${safeRef}_Review${version ? `_v${version}` : ""}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error("Could not download the review PDF.");
    }
  };

  if (loading) {
    return embedded ? (
      <p className="text-sm text-muted-foreground">Loading review…</p>
    ) : (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900 mx-auto"></div>
          <p className="mt-2 text-muted-foreground">Loading incident review...</p>
        </div>
      </div>
    );
  }

  if (!caseSummary) {
    return embedded ? (
      <p className="text-sm text-muted-foreground">Review could not be loaded.</p>
    ) : (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <h2 className="text-xl text-foreground">Incident not found</h2>
      </div>
    );
  }

  const incident = caseSummary.incident;

  // Per-tab completion state (not assessed / in progress / complete), derived from the same
  // fields the tab itself edits -- a quick glance at the left nav, nothing it stores separately.
  const tabStatus = (key: TabKey): "complete" | "in-progress" | "none" => {
    if (!active) return "none";
    switch (key) {
      case "overview": return "complete";
      case "findings": {
        const core = ["facts", "impact", "warning_signs", "contributing_factors"].filter((k) => draft[k]?.trim()).length;
        return core === 4 ? "complete" : core > 0 ? "in-progress" : "none";
      }
      case "actions": return openActionsCount === 0 && (caseSummary.actions?.length || 0) > 0 ? "complete" : (caseSummary.actions?.length || 0) > 0 ? "in-progress" : "none";
      case "external": return showFollowup && hasValues(FOLLOWUP_KEYS) ? "complete" : showFollowup ? "in-progress" : "none";
      case "learning": return active.learning_record_id ? "complete" : "none";
      case "decision": return active.status === "Completed" ? "complete" : outcome ? "in-progress" : "none";
    }
  };
  const TabDot = ({ status }: { status: "complete" | "in-progress" | "none" }) =>
    status === "complete" ? <CheckCircle2 className="w-3.5 h-3.5 text-green-600" /> : status === "in-progress" ? <Circle className="w-3.5 h-3.5 text-amber-500 fill-amber-200" /> : <Circle className="w-3.5 h-3.5 text-muted-foreground/40" />;

  // ── Persistent case header + right-hand case evidence panel (visible from every tab) ──
  const caseHeader = (
    <div className="bg-card border-2 border-border p-4 space-y-2">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <p className="text-sm font-semibold text-foreground">
            {incident.reference ? `${incident.reference} — ` : ""}{incident.title}
          </p>
          <p className="text-xs text-muted-foreground">{incident.house_name} · {incident.severity} severity · {incident.initial_route || "No pathway recorded"}</p>
        </div>
        {active && (
          <div className="text-xs text-muted-foreground text-right">
            <p>Case lead: <span className="text-foreground font-medium">{active.assigned_to_name}</span>{active.version > 1 && ` · Round ${active.version}`}</p>
            <p>Due {fmtDate(active.due_at)}{active.is_waiting && <span className="ml-1 text-amber-700 font-medium">· Waiting on evidence</span>}</p>
          </div>
        )}
      </div>
    </div>
  );

  const evidencePanel = (
    <div className="space-y-4">
      {/* Assignment panel */}
      <div className="bg-card border-2 border-border p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h2 className="text-sm font-semibold text-foreground">Assignment</h2>
          {canManage && !["Resolved", "Closed"].includes(incident.status) && (
            <Button size="sm" onClick={() => { setShowAssign(true); setAssignTo(active?.assigned_to || ""); setAssignDue(toDateInput(active?.due_at)); }}>
              {active ? "Reassign" : "Assign reviewer"}
            </Button>
          )}
        </div>
        {!active && <p className="text-sm text-muted-foreground">No active review assigned for this incident.</p>}
        {showAssign && (
          <div className="border border-border rounded-lg p-3 space-y-3 bg-muted/30">
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Reviewer *</label>
              <select value={assignTo} onChange={(e) => setAssignTo(e.target.value)} className="w-full text-sm p-2 border border-border rounded-lg bg-background">
                <option value="">Choose a reviewer…</option>
                {reviewers.map((u: any) => (
                  <option key={u.id} value={u.id}>
                    {[u.first_name, u.last_name].filter(Boolean).join(" ")} ({String(u.role || "").replace(/_/g, " ")})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-muted-foreground mb-1">Due date</label>
              <input type="date" value={assignDue} onChange={(e) => setAssignDue(e.target.value)} className="p-2 border border-border rounded-lg bg-background text-sm" />
            </div>
            <div className="flex gap-2">
              <Button size="sm" onClick={submitAssign} disabled={busy}>{busy ? "Saving…" : "Save assignment"}</Button>
              <Button size="sm" variant="outline" onClick={() => setShowAssign(false)}>Cancel</Button>
            </div>
          </div>
        )}
        {assignmentHistory.length > 0 && (
          <div>
            <button className="text-xs text-primary underline" onClick={() => setShowHistory((s) => !s)}>
              {showHistory ? "Hide" : "Show"} assignment history ({assignmentHistory.length})
            </button>
            {showHistory && (
              <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                {assignmentHistory.map((h: any) => (
                  <li key={h.id}>
                    {fmtDateTime(h.assigned_at)} — {h.assigned_by_name || "Unknown"} assigned {h.assigned_to_name || "Unassigned"}
                    {h.due_at ? `, due ${fmtDate(h.due_at)}` : ""}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {completedReviews.length > 0 && (
        <div className="bg-card border-2 border-border p-4 space-y-2">
          <h2 className="text-sm font-semibold text-foreground">Completed review record{completedReviews.length > 1 ? "s" : ""}</h2>
          {completedReviews.map((r: any) => (
            <div key={r.id} className="border border-border rounded-lg p-3 text-xs space-y-1">
              <p className="font-medium text-foreground">Version {r.version} — {r.decision_outcome}</p>
              <p className="text-muted-foreground">
                {fmtDateTime(r.completed_at)} by {r.completed_by_name || "Unknown"}
                {r.next_review_at ? ` · Next review ${fmtDate(r.next_review_at)}` : ""}
              </p>
              <div className="flex items-center gap-3">
                <button onClick={() => navigate(`/incidents/${incidentId}/review?reviewId=${r.id}`)} className="text-primary underline">View</button>
                <button onClick={() => downloadPdf(r.id, r.version)} className="text-primary underline inline-flex items-center gap-1"><Download className="w-3 h-3" /> PDF</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  // ── Tab 1: Case overview ──
  const overviewTab = (
    <div className="space-y-4">
      <div className="bg-card border-2 border-border p-6 space-y-4">
        <h2 className="text-lg text-foreground">Case & evidence summary</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
          <div><span className="text-muted-foreground">Occurred:</span> {fmtDateTime(incident.occurred_at)}</div>
          <div><span className="text-muted-foreground">Location:</span> {incident.location || "Not specified"}</div>
          <div className="md:col-span-2">
            <span className="text-muted-foreground">People involved:</span>{" "}
            {Array.isArray(incident.persons_involved) && incident.persons_involved.length
              ? incident.persons_involved.map((p: any, i: number) => (
                  <span key={i}>{i > 0 ? "; " : ""}{typeof p === "string" ? p : `${p.name}${p.roles?.length ? ` (${p.roles.join(", ")})` : ""}`}</span>
                ))
              : "None recorded"}
          </div>
          <div className="md:col-span-2"><span className="text-muted-foreground">Immediate response:</span> {incident.immediate_action || "Not recorded"}</div>
          {incident.warning_signals && (
            <div className="md:col-span-2"><span className="text-muted-foreground">Warning signals (as reported):</span> {incident.warning_signals}</div>
          )}
        </div>

        <div>
          <h3 className="text-sm font-semibold text-foreground mb-2">Attachments</h3>
          {caseSummary.attachments?.length ? (
            <ul className="space-y-1 text-sm">
              {caseSummary.attachments.map((a: any) => (
                <li key={a.id} className="flex items-center justify-between border border-border rounded px-3 py-2">
                  <span>{a.file_name} <span className="text-xs text-muted-foreground">({a.predates_incident ? "before incident" : "recorded afterward"})</span></span>
                  <a href={a.file_url} target="_blank" rel="noreferrer" className="text-primary underline text-xs">Open</a>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted-foreground">No attachments recorded.</p>}
        </div>
      </div>

      {/* Previous review and outstanding work — Case Review PDF §3/§7. Carry forward context from
          the last signed round without copying its answers into this one. */}
      {(completedReviews.length > 0 || incident.external_contact_date) && (
        <div className="bg-card border-2 border-border p-6 space-y-3">
          <h2 className="text-lg text-foreground">Previous review and outstanding work</h2>
          {completedReviews.length > 0 ? (
            <div className="text-sm space-y-1">
              <p>
                <span className="text-muted-foreground">Last signed decision (version {completedReviews[0].version}):</span>{" "}
                <span className="font-medium text-foreground">{completedReviews[0].decision_outcome || "Unknown"}</span>
                {" · "}{fmtDateTime(completedReviews[0].completed_at)} by {completedReviews[0].completed_by_name || "Unknown"}
              </p>
              <p><span className="text-muted-foreground">Reason given:</span> {completedReviews[0].decision_rationale || "Not recorded"}</p>
              <p><span className="text-muted-foreground">Next review set for:</span> {completedReviews[0].next_review_at ? fmtDate(completedReviews[0].next_review_at) : "Unknown"}</p>
              <button onClick={() => navigate(`/incidents/${incidentId}/review?reviewId=${completedReviews[0].id}`)} className="text-xs text-primary underline">
                View full previous round
              </button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No previous signed review round for this case.</p>
          )}
          <div className="text-sm space-y-1 border-t border-border pt-3">
            <p className="text-xs font-semibold text-muted-foreground uppercase">Outstanding actions</p>
            {caseSummary.actions?.length ? (
              caseSummary.actions.filter((a: any) => !a.completed_at && a.status !== "Completed").length ? (
                caseSummary.actions.filter((a: any) => !a.completed_at && a.status !== "Completed").map((a: any) => (
                  <p key={a.id}>{a.title} — {a.status || "Open"}{a.due_date ? `, due ${fmtDate(a.due_date)}` : ""}, {a.assigned_to_name || "Unassigned"}</p>
                ))
              ) : <p className="text-muted-foreground">No open actions.</p>
            ) : <p className="text-muted-foreground">Unknown — no actions recorded on this case.</p>}
          </div>
          <div className="text-sm space-y-1 border-t border-border pt-3">
            <p className="text-xs font-semibold text-muted-foreground uppercase">Known external commitment</p>
            {incident.external_contact_date ? (
              <p>
                Chase due {fmtDate(incident.external_contact_date)}
                {incident.external_outcome_status ? ` · ${incident.external_outcome_status}` : ""}
                {incident.follow_up_owner_name ? ` · ${incident.follow_up_owner_name}` : ""}
              </p>
            ) : <p className="text-muted-foreground">Unknown — no external chase date recorded on this case.</p>}
          </div>
        </div>
      )}
    </div>
  );

  // ── Tab 2: Review findings ──
  const findingsTab = active && (
    <div className="bg-card border-2 border-border p-6 space-y-4">
      {DRAFT_KEYS.filter((k) => !["effectiveness_evidence_needed", "effectiveness_recheck_at", "external_reference_notes"].includes(k)).map((key) => (
        <div key={key}>
          <label className="block text-xs text-muted-foreground mb-1">{FIELD_LABELS[key] || key}</label>
          <textarea
            value={draft[key] || ""}
            disabled={!canEditActive}
            onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
            rows={2}
            className="w-full text-sm p-2 border border-border rounded-lg bg-background disabled:opacity-60"
          />
        </div>
      ))}

      <div className="border border-border rounded-lg p-3 space-y-2 bg-muted/20">
        <p className="text-xs font-semibold text-foreground">Where effectiveness is still unknown</p>
        <textarea
          placeholder="What evidence is needed?"
          value={draft.effectiveness_evidence_needed || ""}
          disabled={!canEditActive}
          onChange={(e) => setDraft((d) => ({ ...d, effectiveness_evidence_needed: e.target.value }))}
          rows={2}
          className="w-full text-sm p-2 border border-border rounded-lg bg-background disabled:opacity-60"
        />
        <div className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">Check by:</span>
          <input type="date" value={draft.effectiveness_recheck_at || ""} disabled={!canEditActive}
            onChange={(e) => setDraft((d) => ({ ...d, effectiveness_recheck_at: e.target.value }))}
            className="p-2 border border-border rounded-lg bg-background text-sm disabled:opacity-60" />
        </div>
      </div>

      <div>
        <label className="block text-xs text-muted-foreground mb-1">External reference follow-up</label>
        <textarea
          value={draft.external_reference_notes || ""}
          disabled={!canEditActive}
          onChange={(e) => setDraft((d) => ({ ...d, external_reference_notes: e.target.value }))}
          rows={2}
          className="w-full text-sm p-2 border border-border rounded-lg bg-background disabled:opacity-60"
        />
      </div>

      {/* Internal investigation — Case Review PDF §3. */}
      {showInvestigation ? (
        <div className="border-t border-border pt-4">
          <p className="text-sm font-semibold text-foreground mb-2">Internal investigation</p>
          {INVESTIGATION_KEYS.map((key) => (
            <div key={key} className="mb-3">
              <label className="block text-xs text-muted-foreground mb-1">{FIELD_LABELS[key]}</label>
              <textarea
                value={draft[key] || ""}
                disabled={!canEditActive}
                onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
                rows={2}
                className="w-full text-sm p-2 border border-border rounded-lg bg-background disabled:opacity-60"
              />
            </div>
          ))}
        </div>
      ) : canEditActive && (
        <div className="border-t border-border pt-4">
          <button type="button" onClick={() => revealSection("investigation")} className="text-xs text-primary underline">
            + Add internal investigation details
          </button>
        </div>
      )}

      {/* Progress since previous review — Case Review PDF §4, relevant from round 2 onwards. */}
      {showProgress ? (
        <div className="border-t border-border pt-4">
          <p className="text-sm font-semibold text-foreground mb-2">Progress since the previous review</p>
          <div className="mb-3">
            <label className="block text-xs text-muted-foreground mb-1">What changed? Confirm direction and impact.</label>
            <select
              value={progressDirection}
              disabled={!canEditActive}
              onChange={(e) => setProgressDirection(e.target.value)}
              className="w-full text-sm p-2 border border-border rounded-lg bg-background disabled:opacity-60"
            >
              <option value="">Not assessed</option>
              {PROGRESS_DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs text-muted-foreground mb-1">Person's views and desired outcomes, where relevant</label>
            <textarea
              value={personViews}
              disabled={!canEditActive}
              onChange={(e) => setPersonViews(e.target.value)}
              rows={2}
              className="w-full text-sm p-2 border border-border rounded-lg bg-background disabled:opacity-60"
            />
          </div>
        </div>
      ) : canEditActive && (
        <div className="border-t border-border pt-4">
          <button type="button" onClick={() => revealSection("progress")} className="text-xs text-primary underline">
            + Add progress since the previous review
          </button>
        </div>
      )}

      {canEditActive && (
        <Button onClick={() => saveDraft()} disabled={busy}>{busy ? "Saving…" : "Save draft"}</Button>
      )}
    </div>
  );

  // ── Tab 3: Actions & effectiveness ──
  const actionsTab = active && (
    <div className="bg-card border-2 border-border p-6 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-foreground mb-2">Existing actions & effectiveness</h3>
        {caseSummary.actions?.length ? (
          <ul className="space-y-1 text-sm">
            {caseSummary.actions.map((a: any) => (
              <li key={a.id} className="border border-border rounded px-3 py-2">
                <span className="font-medium">{a.title}</span> — {a.completed_at ? `Completed ${fmtDate(a.completed_at)}` : (a.status || "Open")}
                {" · "}{a.assigned_to_name}
                {a.due_date ? ` · Due ${fmtDate(a.due_date)}` : ""}
                {a.effectiveness_outcome ? ` · Effectiveness: ${a.effectiveness_outcome}` : " · Effectiveness: not yet reviewed"}
              </li>
            ))}
          </ul>
        ) : <p className="text-sm text-muted-foreground">No actions linked to this incident yet.</p>}
      </div>

      <div className="border-t border-border pt-4">
        <p className="text-sm font-semibold text-foreground mb-2">Add an action</p>
        {canEditActive ? (
          <div className="space-y-2">
            <input placeholder="Action title (optional)" value={actionTitle} onChange={(e) => setActionTitle(e.target.value)} className="w-full text-sm p-2 border border-border rounded-lg bg-background" />
            <div className="flex gap-2 flex-wrap">
              <select value={actionOwner} onChange={(e) => setActionOwner(e.target.value)} className="flex-1 min-w-[200px] text-sm p-2 border border-border rounded-lg bg-background">
                <option value="">Choose who is responsible…</option>
                {owners.map((u: any) => <option key={u.id} value={u.id}>{u.name || `${u.first_name || ""} ${u.last_name || ""}`.trim()}</option>)}
              </select>
              <input type="date" value={actionDue} onChange={(e) => setActionDue(e.target.value)} className="p-2 border border-border rounded-lg bg-background text-sm" />
            </div>
            <textarea placeholder="What did this review find, and why is this action needed? *" value={actionRationale} onChange={(e) => setActionRationale(e.target.value)} rows={2} className="w-full text-sm p-2 border border-border rounded-lg bg-background" />
            <Button onClick={addAction} disabled={addingAction}>{addingAction ? "Adding…" : "Add action"}</Button>
          </div>
        ) : <p className="text-sm text-muted-foreground">Only the assigned reviewer can add actions.</p>}
      </div>
    </div>
  );

  // ── Tab 4: External involvement ──
  const externalTab = active && (
    <div className="bg-card border-2 border-border p-6 space-y-4">
      {showFollowup ? (
        <div>
          <p className="text-sm font-semibold text-foreground mb-2">Professionals' discussion or external follow-up</p>
          {FOLLOWUP_KEYS.map((key) => (
            <div key={key} className="mb-3">
              <label className="block text-xs text-muted-foreground mb-1">{FIELD_LABELS[key]}</label>
              <textarea
                value={draft[key] || ""}
                disabled={!canEditActive}
                onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
                rows={2}
                className="w-full text-sm p-2 border border-border rounded-lg bg-background disabled:opacity-60"
              />
            </div>
          ))}
          <p className="text-[11px] text-muted-foreground">The next external contact date and follow-up owner are tracked on the case itself (Incident Detail), separately from this review's own next review date.</p>
        </div>
      ) : canEditActive ? (
        <button type="button" onClick={() => revealSection("followup")} className="text-xs text-primary underline">
          + Add professionals' discussion or external follow-up
        </button>
      ) : (
        <p className="text-sm text-muted-foreground">Not applicable for this case's pathway.</p>
      )}
      {canEditActive && (showFollowup || revealedSections.has("followup")) && (
        <Button onClick={() => saveDraft()} disabled={busy}>{busy ? "Saving…" : "Save draft"}</Button>
      )}
    </div>
  );

  // ── Tab 5: Learning ──
  const learningTab = active && (
    <div className="bg-card border-2 border-border p-6 space-y-4">
      {active.learning_record_id ? (
        <p className="text-sm text-muted-foreground">A learning record is linked to this review.</p>
      ) : canEditActive ? (
        showLearning ? (
          <LearningCapture sourceType="INCIDENT" sourceId={incident.id} houseId={incident.house_id} onDone={linkLearning} />
        ) : (
          <Button variant="outline" onClick={() => setShowLearning(true)}>Create linked learning</Button>
        )
      ) : <p className="text-sm text-muted-foreground">No learning linked yet.</p>}
    </div>
  );

  // ── Tab 6: Decision ──
  const decisionTab = active && (
    <div className="bg-card border-2 border-border p-6 space-y-4">
      {/* Waiting toggle */}
      <div>
        <p className="text-sm font-semibold text-foreground mb-2">Waiting state</p>
        {isWaiting ? (
          <div className="flex items-center gap-3 flex-wrap">
            <span className="text-sm text-amber-700">Waiting on: {active.waiting_reason}</span>
            {canEditActive && <Button variant="outline" onClick={() => saveWaiting(false)} disabled={busy}>No longer waiting</Button>}
          </div>
        ) : canEditActive ? (
          <div className="flex gap-2 items-start flex-wrap">
            <input
              placeholder="What evidence is this waiting on?"
              value={waitingReason}
              onChange={(e) => setWaitingReason(e.target.value)}
              className="flex-1 min-w-[240px] text-sm p-2 border border-border rounded-lg bg-background"
            />
            <Button variant="outline" onClick={() => saveWaiting(true)} disabled={busy}>Mark as waiting</Button>
          </div>
        ) : <p className="text-sm text-muted-foreground">Not waiting.</p>}
      </div>

      <div className="border-t border-border pt-4 space-y-3">
        <p className="text-sm font-semibold text-foreground">Decision</p>
        <div>
          <label className="block text-xs text-muted-foreground mb-1">Outcome *</label>
          <select value={outcome} disabled={!canEditActive} onChange={(e) => setOutcome(e.target.value)} className="w-full text-sm p-2 border border-border rounded-lg bg-background disabled:opacity-60">
            <option value="">Choose an outcome…</option>
            {OUTCOMES.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs text-muted-foreground mb-1">Rationale *</label>
          <textarea value={rationale} disabled={!canEditActive} onChange={(e) => setRationale(e.target.value)} rows={3} className="w-full text-sm p-2 border border-border rounded-lg bg-background disabled:opacity-60" />
        </div>
        {outcome && !isTerminal && (
          <div>
            <label className="block text-xs text-muted-foreground mb-1">Next review date *</label>
            <input type="date" value={nextReviewAt} disabled={!canEditActive} onChange={(e) => setNextReviewAt(e.target.value)} className="p-2 border border-border rounded-lg bg-background text-sm disabled:opacity-60" />
          </div>
        )}

        {canEditActive && (
          <div className="bg-muted/30 border border-border rounded-lg p-3 text-sm space-y-1">
            <p className="font-semibold text-foreground">Before you complete this review</p>
            <p>Outcome: {outcome || "Not chosen yet"}</p>
            <p>Open actions remaining: {openActionsCount}</p>
            <p>Evidence gaps: {draft.evidence_gaps?.trim() ? draft.evidence_gaps : "None recorded"}</p>
            {outcome === "Ready for resolution" && (
              <p className="flex items-center gap-1 text-amber-700"><AlertTriangle className="w-4 h-4" /> This signs the review off, but does not close the case automatically — once completed, resolve the case from the Incident Detail page.</p>
            )}
            {outcome === "Ready for resolution" && resolutionEligibility && !resolutionEligibility.eligible && (
              <div className="flex items-start gap-1 text-red-700">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                <div>
                  <p className="font-medium">Resolution blocked:</p>
                  <ul className="list-disc list-inside">
                    {resolutionEligibility.blockers.map((b, i) => <li key={i}>{b}</li>)}
                  </ul>
                </div>
              </div>
            )}
            {outcome === "Refer for leadership oversight" && (
              <p className="flex items-center gap-1 text-amber-700"><AlertTriangle className="w-4 h-4" /> Leadership (Director / Responsible Individual) will be notified on completion.</p>
            )}
          </div>
        )}

        {canEditActive && (
          <Button onClick={completeReview} disabled={busy} className="bg-primary text-primary-foreground">
            {busy ? "Completing…" : "Complete review"}
          </Button>
        )}
      </div>
    </div>
  );

  const tabContent: Record<TabKey, React.ReactNode> = {
    overview: overviewTab, findings: findingsTab, actions: actionsTab,
    external: externalTab, learning: learningTab, decision: decisionTab,
  };

  const content = (
    <div className="space-y-6">
        {!embedded && (
          <>
            <button
              onClick={() => navigate(`/incidents/${incidentId}`)}
              className="flex items-center gap-2 text-foreground hover:text-muted-foreground transition-colors underline"
            >
              <ArrowLeft className="w-4 h-4" /> Back to Incident
            </button>

            <div>
              <h1 className="text-2xl text-foreground flex items-center gap-2">
                <Shield className="w-6 h-6" /> Case Management Review
              </h1>
              <p className="text-muted-foreground">
                {incident.reference ? `${incident.reference} — ` : ""}{incident.title} · {incident.house_name} · {incident.severity} severity
              </p>
            </div>
          </>
        )}

        {/* Read-only historical review round — ?reviewId=:reviewId. Shown instead of the tabbed
            live-editing workspace. */}
        {reviewIdParam ? (
          <div className="bg-card border-2 border-border p-6 space-y-3">
            <h2 className="text-lg text-foreground">Review round {historicalReview?.version ? `${historicalReview.version}` : ""} (read-only)</h2>
            {!historicalReview ? (
              <p className="text-sm text-muted-foreground">This review round could not be loaded, or does not belong to this case.</p>
            ) : (
              <div className="space-y-3 text-sm">
                <p className="text-muted-foreground">
                  Completed {fmtDateTime(historicalReview.completed_at)} by {historicalReview.completed_by_name || "Unknown"}
                  {" · "}Outcome: <span className="font-medium text-foreground">{historicalReview.decision_outcome}</span>
                </p>
                <p><span className="text-muted-foreground">Rationale:</span> {historicalReview.decision_rationale || "—"}</p>
                {[...DRAFT_KEYS, ...INVESTIGATION_KEYS, ...FOLLOWUP_KEYS].filter((k) => historicalReview[k]).map((k) => (
                  <p key={k}><span className="text-muted-foreground">{FIELD_LABELS[k] || k}:</span> {historicalReview[k]}</p>
                ))}
                {historicalReview.progress_direction && <p><span className="text-muted-foreground">Direction:</span> {historicalReview.progress_direction}</p>}
                {historicalReview.person_views && <p><span className="text-muted-foreground">Person's views:</span> {historicalReview.person_views}</p>}
                {historicalReview.next_review_at && <p><span className="text-muted-foreground">Next review:</span> {fmtDate(historicalReview.next_review_at)}</p>}
              </div>
            )}
            <button onClick={() => navigate(`/incidents/${incidentId}/review`)} className="text-sm text-primary underline">Back to review history</button>
          </div>
        ) : !active ? (
          <>
            {caseHeader}
            {evidencePanel}
            <div className="bg-card border-2 border-border p-6">
              <p className="text-sm text-muted-foreground flex items-center gap-2"><Clock className="w-4 h-4" /> Assign a reviewer above to begin the serious incident review.</p>
            </div>
          </>
        ) : (
          <>
            {caseHeader}
            <div className="grid grid-cols-1 lg:grid-cols-[2fr_1fr] gap-6 items-start">
              <div className="space-y-4">
                {/* Tab nav */}
                <div className="flex flex-wrap gap-1 border-b border-border">
                  {TABS.map((t) => (
                    <button
                      key={t.key}
                      onClick={() => setActiveTab(t.key)}
                      className={`flex items-center gap-1.5 px-3 py-2 text-sm border-b-2 -mb-px transition-colors ${
                        activeTab === t.key ? "border-primary text-foreground font-semibold" : "border-transparent text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <TabDot status={tabStatus(t.key)} /> {t.label}
                    </button>
                  ))}
                </div>
                {tabContent[activeTab]}
              </div>
              <div className="lg:sticky lg:top-20">{evidencePanel}</div>
            </div>
          </>
        )}
    </div>
  );

  if (embedded) return content;

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="p-6 w-full pt-20 max-w-6xl mx-auto">{content}</div>
    </div>
  );
}

// Standalone page wrapper for the /incidents/:id/review route (My Work links, review PDF
// back-links, ?reviewId= deep links) -- renders the same panel IncidentDetail now embeds inline.
export function IncidentReview() {
  const { id: incidentId } = useParams();
  return <IncidentReviewPanel incidentId={incidentId} />;
}

import { useState, useEffect, useRef } from "react";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { useNavigate, useParams } from "react-router";
import { ArrowLeft, Calendar, MapPin, AlertTriangle, User, Clock, Shield } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/useAuth";
import { Button } from "./ui/button";
import apiClient from "@/services/apiClient";
import { IncidentReviewPanel } from "./IncidentReview";

interface IncidentDetail {
  id: string;
  house_id: string;
  house_name: string;
  title: string;
  description: string;
  severity: string;
  status: string;
  occurred_at: string;
  created_at: string;
  created_by_name: string;
  category_name: string;
  location: string;
  immediate_action: string;
  persons_involved: (string | { name: string; type: string; roles: string[] })[];
  follow_up_required: boolean;
  updated_at: string;
  linked_risks?: any[];
  linked_escalations?: any[];
  la_referral?: string;
  cqc_notification?: string;
  police_reference?: string;
  other_references?: string;
  is_foreseeable?: string;
  risk_factors?: string;
  preventive_measures?: string;
  leadership_commentary?: string;
  lessons_learned?: string;
  learning_shared?: boolean;
  warning_signals?: string;
  warning_signals_reason?: string;
  reference?: string;
  case_lead_id?: string;
  external_outcome_status?: string;
  external_contact_date?: string;
  follow_up_owner_id?: string;
  follow_up_owner_name?: string;
  open_actions?: number;
  overdue_actions?: number;
}

interface ActiveReview {
  status: string;
  assigned_to_name: string;
  due_at?: string;
}

interface CompletedReview {
  version: number;
  decision?: string;
  completed_by_name?: string;
}

interface TimelineEvent {
  id: string;
  event_type: string;
  description: string;
  created_at: string;
  created_by_name: string;
}

interface Attachment {
  id: string;
  file_name: string;
  file_url: string;
  file_type?: string;
  file_size?: number;
  uploaded_by_name?: string;
  created_at: string;
}


export function IncidentDetail() {
  const navigate = useNavigate();
  const { id } = useParams();
  
  const { user } = useAuth();
  const userRole = (user?.role || localStorage.getItem('userRole') || '').toUpperCase().replace(/-/g, '_');
  
  const [incident, setIncident] = useState<IncidentDetail | null>(null);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [showReview, setShowReview] = useState(false);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [activeReview, setActiveReview] = useState<ActiveReview | null>(null);
  const [latestCompletedReview, setLatestCompletedReview] = useState<CompletedReview | null>(null);
  const [resolutionBlockers, setResolutionBlockers] = useState<string[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (id) {
      loadIncidentDetails(id);
    }
  }, [id]);

  const loadIncidentDetails = async (incidentId: string) => {
    try {
      setIsLoading(true);
      
      // Load incident details
      const incidentRes = await apiClient.get(`/incidents/${incidentId}`);
      const incidentData = (incidentRes.data as any).data || (incidentRes.data as any);
      setIncident(incidentData);
      
      // Load timeline for this incident
      try {
        const timelineRes = await apiClient.get(`/incidents/${incidentId}/timeline`);
        const timelineData = (timelineRes.data as any).data || (timelineRes.data as any) || [];
        const timelineList = timelineData.timeline || timelineData.items || (Array.isArray(timelineData) ? timelineData : []);
        setTimeline(timelineList);
      } catch (err) {
        setTimeline([]);
      }

      // D2 correction: load existing attachments so evidence already stored for this case
      // (previously unreachable from any screen) is visible here.
      try {
        const attRes = await apiClient.get(`/incidents/${incidentId}/attachments`);
        const attData = (attRes.data as any).data || [];
        setAttachments(Array.isArray(attData) ? attData : []);
      } catch (err) {
        setAttachments([]);
      }

      // Case Detail "at a glance" (29 Nov 2026 brief): review status/owner/next review date.
      try {
        const reviewRes = await apiClient.get(`/incidents/${incidentId}/review`);
        const reviewData = (reviewRes.data as any).data || (reviewRes.data as any);
        setActiveReview(reviewData?.active || null);
        // Bug fix (7 Dec 2026, user-reported: "reviewer isn't pulling info but was assigned"):
        // the "Reviewer / review status" card only ever read `active` (non-completed) reviews,
        // so a case whose review had already been completed — reviewer assigned, findings
        // recorded, decision made — showed "Review unassigned" at a glance, as if no one had
        // ever reviewed it. Fall back to the latest completed version so a finished review still
        // shows who did it.
        const completed = Array.isArray(reviewData?.completedReviews) ? reviewData.completedReviews : [];
        setLatestCompletedReview(completed[0] || null);
      } catch (err) {
        setActiveReview(null);
        setLatestCompletedReview(null);
      }

      // Case Management Review directive, defect #2/#3: surface WHY resolution is blocked
      // (if it is) rather than only rejecting the attempt after the fact.
      try {
        const eligRes = await apiClient.get(`/incidents/${incidentId}/resolution-eligibility`);
        const eligData = (eligRes.data as any).data || (eligRes.data as any);
        setResolutionBlockers(Array.isArray(eligData?.blockers) ? eligData.blockers : []);
      } catch (err) {
        setResolutionBlockers([]);
      }

    } catch (error) {
      console.error('Failed to load incident details:', error);
      toast.error('Failed to load incident details');
    } finally {
      setIsLoading(false);
    }
  };

  const updateStatus = async (newStatus: string) => {
    if (!id || !incident) return;
    
    try {
      setIsUpdating(true);
      await apiClient.patch(`/incidents/${id}`, { status: newStatus });
      toast.success(`Incident status updated to ${newStatus}`);
      loadIncidentDetails(id);
    } catch (err) {
      console.error('Failed to update incident status:', err);
      toast.error('Failed to update incident status');
    } finally {
      setIsUpdating(false);
    }
  };

  // C2 correction: "Surface/retry failed required tasks or reconstruction creation without
  // duplicating the case." A follow_up_incomplete event with no later follow_up_retried event
  // means the required investigation/notification tasks and/or reconstruction never got created --
  // surface that plainly instead of leaving it only in backend logs, and let the user retry
  // (the backend dedupes by incident_id so this can never create a duplicate).
  const lastIncomplete = [...timeline].reverse().find(e => e.event_type === 'follow_up_incomplete');
  const resolvedAfter = lastIncomplete
    ? timeline.some(e => e.event_type === 'follow_up_retried' && new Date(e.created_at) > new Date(lastIncomplete.created_at))
    : false;
  const needsFollowUpRetry = !!lastIncomplete && !resolvedAfter;

  const retryFollowUp = async () => {
    if (!id) return;
    try {
      setIsRetrying(true);
      const res = await apiClient.post(`/incidents/${id}/retry-followup`, {});
      const data = (res.data as any).data || {};
      if (data.failures && data.failures.length) {
        toast.error(`Still failed: ${data.failures.join(', ')}`);
      } else {
        toast.success('Required follow-up work created successfully');
      }
      loadIncidentDetails(id);
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Failed to retry follow-up work');
    } finally {
      setIsRetrying(false);
    }
  };

  // D2 correction: "Storage, retrieval." Attachments had a full backend API (upload/list/remove)
  // but no screen ever called it, and the only authenticated file-serving endpoint only checked
  // signal evidence, so a stored attachment could never actually be downloaded either (now fixed
  // server-side too). Upload reuses the same base64 media endpoint signals already use.
  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !id) return;
    const mime = file.type || '';
    if (!['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'].includes(mime)) {
      toast.error('Only JPG, PNG, WEBP or PDF files can be attached.');
      return;
    }
    if (file.size > 6 * 1024 * 1024) {
      toast.error('File is too large (max 6MB).');
      return;
    }
    try {
      setIsUploading(true);
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const mediaRes = await apiClient.post('/pulses/media', { data: base64, mime });
      const { url } = (mediaRes.data as any).data || {};
      if (!url) throw new Error('Upload did not return a file URL.');
      await apiClient.post(`/incidents/${id}/attachments`, {
        file_name: file.name, file_url: url, file_type: mime, file_size: file.size,
      });
      toast.success('Attachment uploaded.');
      loadIncidentDetails(id);
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Failed to upload attachment.');
    } finally {
      setIsUploading(false);
    }
  };

  const downloadAttachment = async (att: Attachment) => {
    try {
      const res = await apiClient.get(att.file_url.replace(/^https?:\/\/[^/]+\/api\/v1/, ''), { responseType: 'blob' });
      const url = URL.createObjectURL(res.data as Blob);
      const a = document.createElement('a');
      a.href = url; a.download = att.file_name || 'attachment'; a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('Could not download this attachment.');
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case "In Progress": return "bg-primary text-primary-foreground";
      case "Closed": return "bg-[var(--oc-neutral-solid)] text-foreground";
      case "Archived": return "bg-muted text-muted-foreground";
      default: return "bg-[var(--oc-neutral-solid)] text-foreground";
    }
  };

  const getSeverityColor = (severity: string) => {
    switch (severity?.toLowerCase()) {
      case "critical": return "bg-primary text-primary-foreground";
      case "serious": return "bg-[var(--oc-neutral-solid)] text-primary-foreground";
      case "moderate": return "border border-border";
      case "low": return "bg-[var(--oc-neutral-solid)]";
      default: return "bg-[var(--oc-neutral-solid)]";
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-neutral-border mx-auto"></div>
          <p className="mt-2 text-muted-foreground">Loading incident details...</p>
        </div>
      </div>
    );
  }

  if (!incident) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <h2 className="text-xl  text-foreground mb-4">Incident not found</h2>
          <button
            onClick={() => navigate("/incidents")}
            className="px-4 py-2 bg-primary text-primary-foreground hover:bg-[var(--oc-cta-hover)] transition-colors"
          >
            Back to Incidents
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="p-6 w-full pt-20">
        <button
          onClick={() => navigate("/incidents")}
          className="flex items-center gap-2 text-foreground hover:text-muted-foreground transition-colors mb-6 underline"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Incidents
        </button>

        <div className="mb-6">
          <div className="flex items-center gap-4 mb-2">
            <h1 className="text-3xl  text-foreground">{incident.title}</h1>
            <span
              className={`px-3 py-1 ${getSeverityColor(incident.severity)}`}
            >
              {incident.severity?.charAt(0).toUpperCase() + incident.severity?.slice(1)} Severity
            </span>
            <span className={`px-3 py-1 ${getStatusColor(incident.status)}`}>
              {incident.status}
            </span>
          </div>
          <p className="text-muted-foreground">
            {incident.house_name} • Occurred {incident.occurred_at ? new Date(incident.occurred_at).toLocaleDateString('en-GB') : 'N/A'} • Reported by {incident.created_by_name || 'Unknown'}
          </p>
        </div>

        {/* At a glance (29 Nov 2026 brief, "Case Detail page"): case lead, reviewer, review
            status, next internal review date and open/overdue action count, with the external
            outcome status/owner/contact date shown only when applicable and always under its
            own separate label so it is never confused with the internal review date. */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
          <div className="bg-card border border-border p-4">
            <p className="text-xs text-muted-foreground uppercase font-semibold mb-1">Case lead</p>
            <p className="text-sm font-medium text-foreground">{incident.assigned_to_name || 'Unassigned'}</p>
          </div>
          <div className="bg-card border border-border p-4">
            <p className="text-xs text-muted-foreground uppercase font-semibold mb-1">Reviewer / review status</p>
            <p className="text-sm font-medium text-foreground">
              {activeReview
                ? `${activeReview.assigned_to_name} • ${activeReview.status}`
                : latestCompletedReview
                  ? `${latestCompletedReview.completed_by_name || 'Unknown'} • Completed (v${latestCompletedReview.version}${latestCompletedReview.decision ? ` — ${latestCompletedReview.decision}` : ''})`
                  : 'Review unassigned'}
            </p>
          </div>
          <div className="bg-card border border-border p-4">
            <p className="text-xs text-muted-foreground uppercase font-semibold mb-1">Next internal review</p>
            <p className="text-sm font-medium text-foreground">
              {activeReview?.due_at ? new Date(activeReview.due_at).toLocaleDateString('en-GB') : 'Not set'}
            </p>
          </div>
          <div className="bg-card border border-border p-4">
            <p className="text-xs text-muted-foreground uppercase font-semibold mb-1">Open / overdue actions</p>
            <p className="text-sm font-medium text-foreground">
              {incident.open_actions ?? 0} open{(incident.overdue_actions ?? 0) > 0 ? ` • ${incident.overdue_actions} overdue` : ''}
            </p>
          </div>
          {incident.external_outcome_status && (
            <>
              <div className="bg-card border border-border p-4">
                <p className="text-xs text-muted-foreground uppercase font-semibold mb-1">External outcome status</p>
                <p className="text-sm font-medium text-foreground">{incident.external_outcome_status}</p>
              </div>
              <div className="bg-card border border-border p-4">
                <p className="text-xs text-muted-foreground uppercase font-semibold mb-1">Follow-up owner</p>
                <p className="text-sm font-medium text-foreground">{incident.follow_up_owner_name || 'Not assigned'}</p>
              </div>
              <div className="bg-card border border-border p-4">
                <p className="text-xs text-muted-foreground uppercase font-semibold mb-1">Next external contact</p>
                <p className="text-sm font-medium text-foreground">
                  {incident.external_contact_date ? new Date(incident.external_contact_date).toLocaleDateString('en-GB') : 'Not set'}
                </p>
              </div>
            </>
          )}
        </div>

        {needsFollowUpRetry && (
          <div className="bg-warning-soft border border-warning-border p-4 mb-6 rounded-lg flex flex-wrap gap-4 items-center justify-between">
            <div>
              <h3 className="text-base text-foreground flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-warning-ink" />
                Required follow-up work could not be created
              </h3>
              <p className="text-sm text-muted-foreground">{lastIncomplete?.description}</p>
            </div>
            <Button onClick={retryFollowUp} disabled={isRetrying}>
              {isRetrying ? 'Retrying…' : 'Retry follow-up work'}
            </Button>
          </div>
        )}

        {/* 22 Nov 2026 brief -> Serious Incident workflow: assign/track/complete a proper
            serious incident review (replaces the purely status-derived My Work item). Shown for
            the same authorised roles named in that brief (RM/Director/Admin/Super Admin).
            23 Nov 2026 field-test fix: incidents are routinely Resolved before their governance
            review is even assigned -- restricting this to Open/In Progress made every Resolved
            incident's review permanently unreachable. Matches incidentReviews.service.ts's
            OPEN_INCIDENT_STATUSES: only Closed excludes it. */}
        {['REGISTERED_MANAGER', 'DIRECTOR', 'ADMIN', 'SUPER_ADMIN'].includes(userRole) && ['Open', 'In Progress', 'Resolved'].includes(incident.status) && (
          <div className="bg-card border border-border p-4 mb-6 rounded-lg">
            <div className="flex flex-wrap gap-4 items-center justify-between">
              <div>
                <h3 className="text-base text-foreground flex items-center gap-2">
                  <Shield className="w-5 h-5" />
                  Case Review &amp; Decision
                </h3>
                <p className="text-sm text-muted-foreground">Assign a reviewer, capture findings and record a decision — same case record.</p>
              </div>
              <div className="flex gap-2">
                <Button onClick={() => setShowReview((s) => !s)} variant="outline" className="hover:bg-primary hover:text-primary-foreground">
                  {showReview ? "Hide review" : "Review this case"}
                </Button>
                <Button onClick={() => navigate(`/incidents/${id}/review`)} variant="ghost" className="hover:bg-primary/10 hover:text-primary">
                  Open full page
                </Button>
              </div>
            </div>
            {showReview && (
              <div className="mt-4 pt-4 border-t border-border">
                <IncidentReviewPanel incidentId={id} embedded />
              </div>
            )}
          </div>
        )}

        {resolutionBlockers.length > 0 && String(incident.status || '').toLowerCase() !== 'resolved' && String(incident.status || '').toLowerCase() !== 'closed' && (
          <div className="bg-warning-soft border border-warning-border p-4 mb-6 rounded-lg">
            <h3 className="text-sm text-warning-ink flex items-center gap-2 mb-1">
              <AlertTriangle className="w-4 h-4" /> Resolution blocked
            </h3>
            <ul className="text-sm text-muted-foreground list-disc pl-5 space-y-0.5">
              {resolutionBlockers.map((b, i) => <li key={i}>{b}</li>)}
            </ul>
          </div>
        )}

        {/* Governance Moderation Actions */}
        {/* 5 Dec 2026 fix list #1: the role is RESPONSIBLE_INDIVIDUAL (never "RI"), and the saved status is
            "Closed" — compare case-insensitively. Status buttons below are shown only to roles the server
            accepts on PATCH /incidents/:id (RM/TL); RI/Director sign off via /ri-governance instead. */}
        {['REGISTERED_MANAGER', 'RESPONSIBLE_INDIVIDUAL', 'DIRECTOR'].includes(userRole) && String(incident.status || '').toLowerCase() !== 'closed' && (
          <div className="bg-primary/5 border border-primary/20 p-6 mb-6 rounded-lg flex flex-wrap gap-4 items-center justify-between">
            <div>
              <h3 className="text-lg  text-foreground flex items-center gap-2">
                <Shield className="w-5 h-5" />
                Governance Moderation
              </h3>
              <p className="text-sm text-muted-foreground ">Update the incident status following investigation</p>
            </div>
            <div className="flex gap-3">
              {userRole === 'REGISTERED_MANAGER' && incident.status === 'Open' && (
                <Button 
                  onClick={() => updateStatus('In Progress')}
                  disabled={isUpdating}
                  className="bg-primary text-primary-foreground hover:bg-primary/90  shadow-sm"
                >
                  {isUpdating ? 'Updating...' : 'Start Investigation'}
                </Button>
              )}
              {/* Case Management Review directive, defect #2: resolution is no longer an
                  independent status button -- it runs the server-side resolution gate
                  (resolutionBlockers, fetched above) and only unlocks once a review has signed
                  the case off as "Ready for resolution". */}
              {userRole === 'REGISTERED_MANAGER' && incident.status !== 'Resolved' && incident.status !== 'Closed' && (
                resolutionBlockers.length === 0 ? (
                  <Button
                    onClick={async () => {
                      try {
                        setIsUpdating(true);
                        await apiClient.patch(`/incidents/${id}/resolve`, { resolution_notes: 'Resolved following a signed case review.' });
                        toast.success('Incident resolved.');
                        loadIncidentDetails(id!);
                      } catch (err: any) {
                        toast.error(err?.response?.data?.message || 'Failed to resolve incident');
                      } finally {
                        setIsUpdating(false);
                      }
                    }}
                    disabled={isUpdating}
                    variant="outline"
                    className="border-success text-success hover:bg-success/10"
                  >
                    {isUpdating ? 'Resolving...' : 'Resolve case'}
                  </Button>
                ) : (
                  <Button
                    onClick={() => navigate(`/incidents/${id}/review`)}
                    variant="outline"
                    className="hover:bg-primary hover:text-primary-foreground"
                  >
                    Open case review to resolve
                  </Button>
                )
              )}
              {userRole === 'REGISTERED_MANAGER' && incident.status === 'Resolved' && (
                <Button
                  onClick={() => updateStatus('Closed')}
                  disabled={isUpdating}
                  variant="destructive"
                  className="shadow-md"
                >
                  {isUpdating ? 'Updating...' : 'Close & Archive Case'}
                </Button>
              )}
              {['RESPONSIBLE_INDIVIDUAL', 'DIRECTOR'].includes(userRole) && (
                <Button 
                  onClick={async () => {
                    try {
                      setIsUpdating(true);
                      await apiClient.post(`/ri-governance/incidents/${id}/acknowledge`, {
                        acknowledgement_text: "Reviewed and accepted RM mitigation plan.",
                        is_statutory_notification: true
                      });
                      toast.success("Incident acknowledged and signed off");
                      loadIncidentDetails(id!);
                    } catch (err) {
                      toast.error("Failed to acknowledge incident");
                    } finally {
                      setIsUpdating(false);
                    }
                  }}
                  disabled={isUpdating}
                  className="bg-primary text-primary-foreground hover:bg-success hover:text-primary-foreground "
                >
                  {isUpdating ? 'Acknowledging...' : 'Acknowledge Sign-Off'}
                </Button>
              )}
            </div>
          </div>
        )}

        <div className="space-y-6">
          {/* Description */}
          <div className="bg-card border border-border p-6">
            <h2 className="text-xl  mb-3 text-foreground">Incident Description</h2>
            <p className="text-foreground">{incident.description}</p>
          </div>

          {/* Incident Details Grid */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-6">
            <div className="bg-card border border-border p-6">
              <div className="flex items-center gap-2 mb-2">
                <MapPin className="w-4 h-4 text-muted-foreground" />
                <h3 className=" text-foreground">Location</h3>
              </div>
              <p className="text-foreground">{incident.location || 'Not specified'}</p>
            </div>
            
            <div className="bg-card border border-border p-6">
              <div className="flex items-center gap-2 mb-2">
                <AlertTriangle className="w-4 h-4 text-muted-foreground" />
                <h3 className=" text-foreground">Category</h3>
              </div>
              <p className="text-foreground">{incident.category_name || 'General'}</p>
            </div>
            
            <div className="bg-card border border-border p-6">
              <div className="flex items-center gap-2 mb-2">
                <Calendar className="w-4 h-4 text-muted-foreground" />
                <h3 className=" text-foreground">Date & Time</h3>
              </div>
              <p className="text-foreground">
                {incident.occurred_at ? new Date(incident.occurred_at).toLocaleString('en-GB') : 'N/A'}
              </p>
            </div>
            
            <div className="bg-card border border-border p-6">
              <div className="flex items-center gap-2 mb-2">
                <User className="w-4 h-4 text-muted-foreground" />
                <h3 className=" text-foreground">Persons Involved</h3>
              </div>
              {/* C1 correction (21 Oct 2026): persons_involved is now structured
                  {name,type,roles} objects, not plain name strings -- handle both so existing
                  incidents (plain strings) still render correctly. */}
              {incident.persons_involved?.length > 0 ? (
                <ul className="space-y-1">
                  {(incident.persons_involved as any[]).map((p: any, i: number) => (
                    <li key={i} className="text-foreground text-sm">
                      {typeof p === 'string' ? p : `${p.name}${p.type ? ` · ${p.type}` : ''}${Array.isArray(p.roles) && p.roles.length ? ` · ${p.roles.join(', ')}` : ''}`}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-foreground">None specified</p>
              )}
            </div>
          </div>

          {/* Immediate Actions */}
          {incident.immediate_action && (
            <div className="bg-card border border-border p-6">
              <h2 className="text-xl  mb-3 text-foreground">Immediate Actions Taken</h2>
              <p className="text-foreground">{incident.immediate_action}</p>
            </div>
          )}

          {/* Linked Risks & Escalations */}
          {((incident.linked_risks?.length ?? 0) > 0 || (incident.linked_escalations?.length ?? 0) > 0) && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="bg-card border border-border p-6">
                <h2 className="text-xl  mb-4 text-foreground flex items-center gap-2">
                  < Shield className="w-5 h-5 text-primary" />
                  Linked Risks
                </h2>
                <div className="space-y-3">
                  {incident.linked_risks?.map((risk: any) => (
                    <div 
                      key={risk.id} 
                      className="p-3 bg-muted/50 border border-border rounded hover:border-primary/50 cursor-pointer transition-colors"
                      onClick={() => navigate(`/risk-register/${risk.id}`)}
                    >
                      <p className="font-bold text-foreground text-sm">{risk.title}</p>
                      <p className="text-xs text-muted-foreground mt-1">{risk.severity} • {risk.status}</p>
                    </div>
                  ))}
                  {(!incident.linked_risks || incident.linked_risks.length === 0) && (
                    <p className="text-sm text-muted-foreground italic">No risks linked to this incident.</p>
                  )}
                </div>
              </div>

              <div className="bg-card border border-border p-6">
                <h2 className="text-xl  mb-4 text-foreground flex items-center gap-2">
                  <AlertTriangle className="w-5 h-5 text-warning" />
                  Linked Escalations
                </h2>
                <div className="space-y-3">
                  {incident.linked_escalations?.map((esc: any) => (
                    <div 
                      key={esc.id} 
                      className="p-3 bg-muted/50 border border-border rounded hover:border-warning/50 cursor-pointer transition-colors"
                      onClick={() => navigate(`/escalations/${esc.id}`)}
                    >
                      <p className="font-bold text-foreground text-sm">{esc.reason || 'Formal Escalation'}</p>
                      <p className="text-xs text-muted-foreground mt-1">Level: {esc.level} • {esc.status}</p>
                    </div>
                  ))}
                  {(!incident.linked_escalations || incident.linked_escalations.length === 0) && (
                    <p className="text-sm text-muted-foreground italic">No escalations linked to this incident.</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* External References & Leadership Assessment */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {(incident.la_referral || incident.cqc_notification || incident.police_reference || incident.other_references) && (
              <div className="bg-card border border-border p-6">
                <h2 className="text-xl  mb-4 text-foreground flex items-center gap-2">
                  <Clock className="w-5 h-5 text-muted-foreground" />
                  External References
                </h2>
                <div className="space-y-4">
                  {incident.la_referral && (
                    <div>
                      <p className="text-xs text-muted-foreground uppercase font-semibold">LA Referral</p>
                      <p className="text-sm font-medium">{incident.la_referral}</p>
                    </div>
                  )}
                  {incident.cqc_notification && (
                    <div>
                      <p className="text-xs text-muted-foreground uppercase font-semibold">CQC Notification</p>
                      <p className="text-sm font-medium">{incident.cqc_notification}</p>
                    </div>
                  )}
                  {incident.police_reference && (
                    <div>
                      <p className="text-xs text-muted-foreground uppercase font-semibold">Police Reference</p>
                      <p className="text-sm font-medium">{incident.police_reference}</p>
                    </div>
                  )}
                  {incident.other_references && (
                    <div>
                      <p className="text-xs text-muted-foreground uppercase font-semibold">Other References</p>
                      <p className="text-sm font-medium">{incident.other_references}</p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {(incident.is_foreseeable || incident.risk_factors || incident.preventive_measures || incident.leadership_commentary) && (
              <div className="bg-card border border-border p-6">
                <h2 className="text-xl  mb-4 text-foreground flex items-center gap-2">
                  <Shield className="w-5 h-5 text-primary" />
                  Leadership Assessment
                </h2>
                <div className="space-y-4">
                  {incident.is_foreseeable && (
                    <div>
                      <p className="text-xs text-muted-foreground uppercase font-semibold">Foreseeable?</p>
                      <p className="text-sm font-medium capitalize">{incident.is_foreseeable}</p>
                    </div>
                  )}
                  {incident.risk_factors && (
                    <div>
                      <p className="text-xs text-muted-foreground uppercase font-semibold">Contributing Factors</p>
                      <p className="text-sm">{incident.risk_factors}</p>
                    </div>
                  )}
                  {incident.preventive_measures && (
                    <div>
                      <p className="text-xs text-muted-foreground uppercase font-semibold">Preventive Measures</p>
                      <p className="text-sm">{incident.preventive_measures}</p>
                    </div>
                  )}
                  {incident.leadership_commentary && (
                    <div>
                      <p className="text-xs text-muted-foreground uppercase font-semibold">Leadership Commentary</p>
                      <p className="text-sm italic">"{incident.leadership_commentary}"</p>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Lessons Learned & Warning Signals. Field report (26 Nov 2026, "all information isn't
              being picked from here"): captured on the Report Serious Incident form but never
              rendered anywhere on this page. */}
          {(incident.lessons_learned || incident.warning_signals) && (
            <div className="bg-card border border-border p-6">
              <h2 className="text-xl  mb-4 text-foreground flex items-center gap-2">
                <Shield className="w-5 h-5 text-primary" />
                Lessons Learned
              </h2>
              <div className="space-y-4">
                {incident.warning_signals && (
                  <div>
                    <p className="text-xs text-muted-foreground uppercase font-semibold">Were there prior warning signals?</p>
                    <p className="text-sm font-medium capitalize">{incident.warning_signals}</p>
                    {incident.warning_signals_reason && (
                      <p className="text-sm mt-1">{incident.warning_signals_reason}</p>
                    )}
                  </div>
                )}
                {incident.lessons_learned && (
                  <div>
                    <p className="text-xs text-muted-foreground uppercase font-semibold">What was learnt</p>
                    <p className="text-sm">{incident.lessons_learned}</p>
                  </div>
                )}
                {incident.lessons_learned && (
                  <div>
                    <p className="text-xs text-muted-foreground uppercase font-semibold">Shared with the wider team</p>
                    <p className="text-sm font-medium">{incident.learning_shared ? 'Yes' : 'No'}</p>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Attachments */}
          <div className="bg-card border border-border p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-xl text-foreground">Evidence & Attachments</h2>
              {['SUPER_ADMIN', 'ADMIN', 'REGISTERED_MANAGER', 'TEAM_LEADER'].includes(userRole) && (
                <>
                  <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" className="hidden" onChange={handleFileSelected} disabled={isUploading} />
                  <Button disabled={isUploading} onClick={() => fileInputRef.current?.click()}>
                    {isUploading ? 'Uploading…' : 'Add attachment'}
                  </Button>
                </>
              )}
            </div>
            {attachments.length === 0 ? (
              <p className="text-sm text-muted-foreground">No attachments recorded for this incident.</p>
            ) : (
              <ul className="space-y-2">
                {attachments.map((att) => (
                  <li key={att.id} className="flex items-center justify-between border border-border p-3 rounded">
                    <div>
                      <p className="text-sm font-medium text-foreground">{att.file_name}</p>
                      <p className="text-xs text-muted-foreground">
                        Uploaded by {att.uploaded_by_name || 'Unknown'} • {att.created_at ? new Date(att.created_at).toLocaleDateString('en-GB') : 'N/A'}
                      </p>
                    </div>
                    <button onClick={() => downloadAttachment(att)} className="text-primary underline text-sm">Download</button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Timeline */}
          <div className="bg-card border border-border p-6">
            <div className="flex items-center gap-2 mb-4">
              <Clock className="w-5 h-5" />
              <h2 className="text-xl  text-foreground">Incident Timeline</h2>
            </div>
            <div className="space-y-4">
              {timeline.length === 0 ? (
                <div className="text-center py-8 text-muted-foreground">
                  No timeline events available
                </div>
              ) : (
                timeline.map((event, idx) => (
                  <div key={event.id || idx} className="flex gap-4">
                    <div className="relative">
                      <div className="w-3 h-3 bg-primary mt-2" />
                      {idx < timeline.length - 1 && (
                        <div className="absolute top-6 left-1/2 -translate-x-1/2 w-0.5 h-12 bg-[var(--oc-neutral-solid)]" />
                      )}
                    </div>
                    <div className="flex-1 pb-6">
                      <p className="text-sm text-muted-foreground">
                        {event.created_at ? new Date(event.created_at).toLocaleDateString('en-GB') : 'N/A'}
                      </p>
                      <p className="text-foreground">{event.description}</p>
                      <p className="text-sm text-muted-foreground">{event.created_by_name || 'Unknown'}</p>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Incident Metadata */}
          <div className="bg-card border border-border p-6">
            <h2 className="text-xl  mb-4 text-foreground">Incident Information</h2>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <p className="text-sm text-muted-foreground mb-1">Reference</p>
                <p className="text-foreground">{(incident as any).reference || (incident as any).case_number || '—'}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground mb-1">Service</p>
                <p className="text-foreground">{(incident as any).house_name || (incident as any).service_name || '—'}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground mb-1">Created Date</p>
                <p className="text-foreground">
                  {incident.created_at ? new Date(incident.created_at).toLocaleDateString('en-GB') : 'N/A'}
                </p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground mb-1">Last Updated</p>
                <p className="text-foreground">
                  {incident.updated_at ? new Date(incident.updated_at).toLocaleDateString('en-GB') : 'N/A'}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

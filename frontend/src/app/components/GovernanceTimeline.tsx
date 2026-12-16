import { useState, useEffect, useRef } from "react";
import { useNavigate, useParams } from "react-router";
import { ArrowLeft, Download, Clock, AlertTriangle, Users, FileText, Calendar, TrendingUp, MapPin } from "lucide-react";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { toast } from "sonner";
import apiClient from "@/services/apiClient";

interface TimelineEvent {
  id: string;
  timestamp: string;
  sourceType: "pulse" | "risk" | "escalation" | "weekly-review" | "incident" | "review";
  sourceId: string;
  label: string;
  detail: string;
  actor: string;
  actorRole: string;
  gapFlag?: boolean;
  intervalToNext?: number; // days
}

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
  updated_at: string;
  leadership_commentary?: string;
  persons_involved?: (string | { name: string; type: string; roles?: string[] })[];
  leadership_commentary_by_name?: string;
  leadership_commentary_at?: string;
}


export function GovernanceTimeline() {
  const navigate = useNavigate();
  const params = useParams();
  const incidentId = params.id || (() => {
    // Fallback: extract ID from URL path
    const pathParts = window.location.pathname.split('/');
    const incidentIndex = pathParts.indexOf('incidents');
    if (incidentIndex !== -1 && pathParts[incidentIndex + 1]) {
      return pathParts[incidentIndex + 1];
    }
    return null;
  })();
  
  console.log('GovernanceTimeline - params:', params, 'incidentId:', incidentId);
  
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [incident, setIncident] = useState<IncidentDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const eventsLoadedRef = useRef(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showCommentary, setShowCommentary] = useState(false);
  const [commentary, setCommentary] = useState("");
  const [savingCommentary, setSavingCommentary] = useState(false);
  // 25 Nov 2026 field report: an incident whose reconstruction was previously locked (status
  // Completed/Approved) always serves that FROZEN evidence_snapshot (doctrine §8.3 — once locked,
  // the record never silently re-derives), even if risks/escalations are linked to the incident
  // AFTER the freeze. This page never surfaced that at all, so a frozen-before-linking snapshot
  // (empty timeline) looked identical to "nothing happened" rather than "this view is locked to an
  // earlier point in time." ReconstructionReport.tsx already does this; mirrored here.
  const [frozenAt, setFrozenAt] = useState<string | null>(null);
  // Stage 04B/04C, Governance Timeline dev plan (15 Dec 2026): a person-scoped case with no
  // confirmed affected person returns only directly-linked evidence, flagged scope_unconfirmed.
  // Export must be blocked on it too -- a restricted view that can still be downloaded as if it
  // were the complete record is its own leak.
  const [scopeUnconfirmed, setScopeUnconfirmed] = useState(false);
  const [limitations, setLimitations] = useState<string[]>([]);

  useEffect(() => {
    console.log('GovernanceTimeline useEffect triggered');
    console.log('Current URL:', window.location.pathname);
    console.log('Full params object:', params);
    console.log('incidentId from params.id:', params.id);
    console.log('incidentId variable:', incidentId);
    
    if (incidentId) {
      loadTimelineData(incidentId);
    } else {
      console.log('No incidentId provided');
      setIsLoading(false);
    }
  }, [incidentId, params]);

  const loadTimelineData = async (id: string) => {
    console.log('Loading timeline data for incident:', id);
    try {
      setIsLoading(true);
      
      // Load incident details
      console.log('Fetching incident details...');
      const incidentRes = await apiClient.get(`/incidents/${id}`);
      const incidentData = (incidentRes.data as any).data || (incidentRes.data as any);
      console.log('Incident data loaded:', incidentData);
      setIncident(incidentData);
      
      // Load governance timeline events
      try {
        console.log('Fetching governance timeline...');
        const timelineRes = await apiClient.get(`/incidents/${id}/governance-timeline`);
        console.log('Timeline response:', timelineRes.data);
        
        const timelineData = (timelineRes.data as any).data || (timelineRes.data as any) || {};
        setFrozenAt(timelineData.frozen ? (timelineData.frozen_at || null) : null);
        setScopeUnconfirmed(!!timelineData.scope_unconfirmed);
        setLimitations(Array.isArray(timelineData.limitations) ? timelineData.limitations : []);
        let timelineList: any[] = [];
        
        if (Array.isArray(timelineData)) {
          timelineList = timelineData;
        } else if (timelineData.timeline && Array.isArray(timelineData.timeline)) {
          timelineList = timelineData.timeline;
        } else if (timelineData.items && Array.isArray(timelineData.items)) {
          timelineList = timelineData.items;
        }
        
        console.log('Final timeline list for mapping:', timelineList);
        
        // Calculate intervals between events
        const eventsWithIntervals = timelineList.map((event: any, index: number) => {
          if (index < timelineList.length - 1) {
            const nextEvent = timelineList[index + 1];
            const currentDate = new Date(event.timestamp);
            const nextDate = new Date(nextEvent.timestamp);
            const daysDiff = Math.floor((nextDate.getTime() - currentDate.getTime()) / (1000 * 60 * 60 * 24));
            return { ...event, intervalToNext: daysDiff };
          }
          return { ...event, intervalToNext: 0 };
        });
        
        console.log('Events with intervals:', eventsWithIntervals);
        setEvents(eventsWithIntervals);
        eventsLoadedRef.current = true;
      } catch (err) {
        // Governance integrity: never fabricate a timeline. Show empty + error.
        console.error('Governance timeline endpoint failed:', err);
        toast.error('Could not load the governance timeline.');
        setEvents([]);
        setFrozenAt(null);
        setScopeUnconfirmed(false);
        setLimitations([]);
        eventsLoadedRef.current = true;
      }
      
    } catch (error) {
      console.error('Failed to load timeline data:', error);
      toast.error('Failed to load timeline data');
      // Set empty events to prevent infinite loading
      setEvents([]);
      eventsLoadedRef.current = true;
    } finally {
      console.log('Setting loading to false');
      setIsLoading(false);
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    }
  };

  const getSourceIcon = (sourceType: string) => {
    switch (sourceType) {
      case "pulse": return <Clock className="w-4 h-4" />;
      case "risk": return <AlertTriangle className="w-4 h-4" />;
      case "escalation": return <Users className="w-4 h-4" />;
      case "weekly-review": return <FileText className="w-4 h-4" />;
      case "incident": return <AlertTriangle className="w-4 h-4" />;
      case "review": return <FileText className="w-4 h-4" />;
      default: return <Clock className="w-4 h-4" />;
    }
  };

  const getSourceColor = (sourceType: string) => {
    switch (sourceType) {
      case "pulse": return "bg-primary text-primary-foreground";
      case "review": return "bg-primary text-primary-foreground";
      case "risk": return "bg-[var(--oc-neutral-solid)] text-primary-foreground";
      case "escalation": return "bg-primary text-primary-foreground";
      case "weekly-review": return "bg-[var(--oc-neutral-solid)] text-primary-foreground";
      case "incident": return "bg-primary text-primary-foreground";
      default: return "bg-[var(--oc-neutral-solid)] text-primary-foreground";
    }
  };

  const formatDate = (timestamp: string) => {
    const date = new Date(timestamp);
    return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  };

  const formatTime = (timestamp: string) => {
    const date = new Date(timestamp);
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  };

  // Export the reconstructed timeline as a CSV the user can download and attach to a report.
  const exportTimeline = () => {
    if (scopeUnconfirmed) { toast.error('Export is blocked until this case\'s scope is confirmed.'); return; }
    if (!events.length) { toast.error('No timeline events to export.'); return; }
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Timestamp', 'Type', 'Event', 'Detail', 'Actor', 'Role', 'Gap'];
    const rows = events.map((e) => [e.timestamp, e.sourceType, e.label, e.detail, e.actor, e.actorRole, e.gapFlag ? 'GAP' : ''].map(esc).join(','));
    const csv = [header.map(esc).join(','), ...rows].join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    const a = document.createElement('a');
    a.href = url; a.download = `governance-timeline-${incidentId || 'incident'}.csv`; a.click();
    URL.revokeObjectURL(url);
    toast.success('Timeline exported.');
  };

  // Incident reconstruction brief, finding 03: each timeline event names its evidence source and
  // id but gave no way to actually open it -- a reviewer had to go find the record by hand. Build
  // the same URL the rest of the app already uses for that source type. The destination route
  // itself enforces sign-in and tenant/house-scope access (requireAuth + the same scope checks
  // every other page uses) -- this only ever constructs a link, it never bypasses them.
  const evidenceUrl = (sourceType: string, sourceId: string): string | null => {
    switch (sourceType) {
      case 'risk': return `/risk-register/${sourceId}`;
      case 'closure': return `/risk-register/${sourceId}`; // source_id is the closed risk's id
      case 'escalation': return `/escalation-log?focus=${sourceId}`;
      case 'pulse': return `/signals/${sourceId}`;
      case 'action': return `/my-actions?focus=${sourceId}`;
      case 'effectiveness': return `/effectiveness?focus=${sourceId}`;
      case 'pattern': return `/systemic-patterns?focus=${sourceId}`;
      case 'learning': return `/learning?focus=${sourceId}`;
      // Stage 05A: sourceId is the review_id -- link to the exact read-only historical round,
      // never the live editable draft (which is whatever round happens to be active now).
      case 'review': return `/incidents/${incidentId}/review?reviewId=${sourceId}`;
      default: return null;
    }
  };

  // Persist a Registered Manager / leadership commentary onto the incident record.
  const saveCommentary = async () => {
    if (!commentary.trim()) { toast.error('Please enter your commentary.'); return; }
    setSavingCommentary(true);
    try {
      const saved = commentary.trim();
      await apiClient.patch(`/incidents/${incidentId}`, { leadership_commentary: saved });
      toast.success('Leadership commentary saved.');
      // 27 Nov 2026 fix (developer brief §02, confirmed live): this reset the form to empty and
      // never stored the saved text anywhere, so reopening "Add Leadership Commentary" (and the
      // incident itself) never showed what was actually saved -- there was no way to confirm the
      // save had worked for this case.
      // Attribution (28 Nov 2026): the PATCH endpoint returns the raw row (no name join), so show
      // "You" and the save time immediately; the full named attribution appears on next load via
      // findById()'s leadership_commentary_by_name join.
      setIncident((prev) => prev ? {
        ...prev, leadership_commentary: saved,
        leadership_commentary_by_name: 'You',
        leadership_commentary_at: new Date().toISOString(),
      } : prev);
      setShowCommentary(false);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || 'Failed to save commentary.');
    } finally {
      setSavingCommentary(false);
    }
  };


  if (isLoading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-neutral-border mx-auto"></div>
          <p className="mt-2 text-muted-foreground">Loading governance timeline...</p>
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
            onClick={() => navigate('/incidents')}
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
        {/* Header */}
        <div className="flex items-center gap-4 mb-8">
          <Button
            variant="outline"
            onClick={() => navigate('/incidents')}
            className="border-border hover:bg-primary hover:text-primary-foreground"
          >
            <ArrowLeft className="w-4 h-4 mr-2" />
            Back to Incidents
          </Button>
          <div>
            <h1 className="text-3xl  text-foreground">Governance Timeline</h1>
            <p className="text-muted-foreground">Chronological oversight trail for {incident.title}</p>
          </div>
        </div>

        {/* 3 Dec 2026 field report: the header only ever showed the service, so two cases for the
            same house were indistinguishable -- the RM had to open the case itself to see who it
            was about. */}
        {(() => {
          const names = (Array.isArray(incident.persons_involved) ? incident.persons_involved : [])
            .filter((p: any) => typeof p === 'object' && p && (!Array.isArray(p.roles) || p.roles.length === 0 || p.roles.includes('affected')))
            .map((p: any) => p.name)
            .filter(Boolean);
          return names.length > 0 ? (
            <div className="mb-4 text-xl font-bold text-foreground">{names.join(", ")}</div>
          ) : null;
        })()}

        {/* Incident Summary */}
        <Card className="border border-border mb-6">
          <CardContent className="p-6">
            <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
              <div className="flex items-center gap-2">
                <MapPin className="w-4 h-4 text-muted-foreground" />
                <div>
                  <div className="text-sm text-muted-foreground">Service</div>
                  <div className="">{incident.house_name}</div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Calendar className="w-4 h-4 text-muted-foreground" />
                <div>
                  <div className="text-sm text-muted-foreground">Incident Date</div>
                  <div className="">{incident.occurred_at ? new Date(incident.occurred_at).toLocaleDateString('en-GB') : 'N/A'}</div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-muted-foreground" />
                <div>
                  <div className="text-sm text-muted-foreground">Type</div>
                  <div className="">{incident.category_name || 'General'}</div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-muted-foreground" />
                <div>
                  <div className="text-sm text-muted-foreground">Status</div>
                  <div className="">{incident.status?.replace('_', ' ').charAt(0).toUpperCase() + incident.status?.replace('_', ' ').slice(1)}</div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Clock className="w-4 h-4 text-muted-foreground" />
                <div>
                  <div className="text-sm text-muted-foreground">Response Time</div>
                  <div className="">{events.length > 0 ? 'Timeline Available' : 'N/A'}</div>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          {/* Timeline */}
          <div>
            <Card className="border border-border">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Clock className="w-5 h-5" />
                  Governance Timeline
                </CardTitle>
              </CardHeader>
              <CardContent className="p-6">
                {frozenAt && (
                  <div className="mb-4 p-3 bg-warning-soft border border-warning-border rounded text-sm text-warning-ink">
                    This timeline was locked as part of a completed reconstruction on {new Date(frozenAt).toLocaleString('en-GB')}. It shows the evidence as it stood at that point — any risk, escalation or signal linked to this incident afterwards will not appear here unless the reconstruction is redone.
                  </div>
                )}
                {scopeUnconfirmed && (
                  <div className="mb-4 p-3 bg-destructive/10 border border-destructive/40 rounded text-sm text-destructive">
                    Scope unconfirmed. This case has no confirmed affected person, so only evidence directly linked to it is shown below — wider related history, CSV export and the reconstruction report are withheld until an authorised reviewer confirms who this case is about.
                    {limitations.map((l, i) => <p key={i} className="mt-1 opacity-90">{l}</p>)}
                  </div>
                )}
                {events.length === 0 && (
                  <div className="text-center py-8 text-muted-foreground text-sm">
                    No governance timeline events are recorded for this incident.
                  </div>
                )}
                <div className="space-y-6">
                  {events.map((event, index) => (
                    <div key={event.id} className="flex gap-4">
                      <div className="flex flex-col items-center">
                        <div className={`w-8 h-8 rounded-full flex items-center justify-center ${getSourceColor(event.sourceType)}`}>
                          {getSourceIcon(event.sourceType)}
                        </div>
                        {index < events.length - 1 && (
                          <div className="w-0.5 h-16 bg-[var(--oc-neutral-solid)] mt-2"></div>
                        )}
                      </div>
                      
                      <div className="flex-1 pb-6">
                        <div className="flex items-start justify-between mb-2">
                          <div>
                            <h4 className=" text-foreground">{event.label}</h4>
                            <p className="text-sm text-muted-foreground mt-1">{event.detail}</p>
                          </div>
                          {event.gapFlag && (
                            <span className="px-2 py-1 bg-primary text-primary-foreground text-xs rounded">
                              GAP
                            </span>
                          )}
                        </div>
                        
                        <div className="flex items-center gap-4 text-sm text-muted-foreground mt-3">
                          <span>{formatDate(event.timestamp)}</span>
                          <span>{formatTime(event.timestamp)}</span>
                          <span>by {event.actor}</span>
                          <span>({event.actorRole})</span>
                          {event.intervalToNext && (
                            <span className="text-foreground ">→ {event.intervalToNext} days</span>
                          )}
                        </div>

                        {event.gapFlag && (
                          <div className="mt-2 p-2 bg-muted border border-border rounded text-sm text-foreground">
                            Gap detected: Extended period between oversight activities
                          </div>
                        )}

                        {evidenceUrl(event.sourceType, event.sourceId) && (
                          <button
                            onClick={() => navigate(evidenceUrl(event.sourceType, event.sourceId)!)}
                            className="mt-2 text-xs text-primary font-medium hover:underline"
                          >
                            View evidence →
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Side Panel */}
          <div className="space-y-6">
            {/* Evidence Summary — Stage 04C, Governance Timeline dev plan (15 Dec 2026): this
                card used to turn raw counts into judgements ("Documentation: Complete",
                "Leadership oversight present", "Escalation discipline: present") -- a single
                event or a zero count is not itself evidence that oversight was adequate, that
                documentation was complete, or that nothing happened. Show the sourced counts and
                say explicitly that this is not an adequacy assessment. */}
            <Card className="border border-border">
              <CardHeader>
                <CardTitle className="text-lg">Evidence Summary</CardTitle>
              </CardHeader>
              <CardContent className="p-6">
                <div className="space-y-3">
                  <div className="flex justify-between">
                    <span className="text-sm text-muted-foreground">Risk events recorded</span>
                    <span className="text-sm text-foreground">{events.filter(e => e.sourceType === 'risk').length}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-muted-foreground">Escalation events recorded</span>
                    <span className="text-sm text-foreground">{events.filter(e => e.sourceType === 'escalation').length}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-muted-foreground">Governance signals recorded</span>
                    <span className="text-sm text-foreground">{events.filter(e => e.sourceType === 'pulse').length}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-muted-foreground">Gaps flagged</span>
                    <span className="text-sm text-foreground">{events.filter(e => e.gapFlag).length}</span>
                  </div>
                </div>

                <div className="mt-4 p-3 bg-muted rounded border border-border">
                  <div className="text-sm  text-foreground mb-1">Note</div>
                  <div className="text-sm text-muted-foreground">
                    {frozenAt
                      ? `Based on evidence as it stood when this reconstruction was locked (${new Date(frozenAt).toLocaleDateString('en-GB')}) — not necessarily the current state.`
                      : 'Counts above reflect what was recorded and is attributable to this case. They are not an assessment of whether oversight, escalation or documentation was adequate — a low or zero count may mean nothing happened, or that a source was unavailable; see any limitation noted above.'}
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Cross-House Signals */}
            <Card className="border border-border">
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <TrendingUp className="w-5 h-5" />
                  Related Activities
                </CardTitle>
              </CardHeader>
              <CardContent className="p-6">
                <div className="space-y-3">
                  {events.length > 1 ? (
                    events.slice(0, -1).map((event, index) => (
                      <div key={index} className="flex justify-between items-center p-2 bg-muted rounded border">
                        <span className="text-sm ">{event.label}</span>
                        <span className={`text-sm px-2 py-1 rounded ${getSourceColor(event.sourceType)}`}>
                          {event.sourceType.charAt(0).toUpperCase() + event.sourceType.slice(1)}
                        </span>
                      </div>
                    ))
                  ) : (
                    <div className="text-center py-4 text-muted-foreground">
                      No related governance activities found
                    </div>
                  )}
                </div>
                
                {events.length > 1 && (
                  <div className="mt-4 p-2 bg-muted border border-border rounded text-sm text-foreground">
                    Pattern detected: {events.length - 1} governance activities prior to incident
                  </div>
                )}
              </CardContent>
            </Card>

            {incident.leadership_commentary && (
              <Card className="border border-border">
                <CardHeader>
                  <CardTitle className="text-lg">Leadership Commentary</CardTitle>
                </CardHeader>
                <CardContent className="p-6">
                  <div className="text-sm text-foreground whitespace-pre-wrap">{incident.leadership_commentary}</div>
                  {(incident.leadership_commentary_by_name || incident.leadership_commentary_at) && (
                    <div className="text-xs text-muted-foreground mt-2">
                      {incident.leadership_commentary_by_name || 'Unknown reviewer'}
                      {incident.leadership_commentary_at ? ` · ${new Date(incident.leadership_commentary_at).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}
                    </div>
                  )}
                </CardContent>
              </Card>
            )}

            {/* Actions */}
            <Card className="border border-border">
              <CardHeader>
                <CardTitle className="text-lg">Actions</CardTitle>
              </CardHeader>
              <CardContent className="p-6">
                <div className="space-y-3">
                  <Button
                    onClick={() => scopeUnconfirmed ? toast.error('This case\'s scope is unconfirmed; the reconstruction report is withheld until it is confirmed.') : navigate(`/incidents/${incidentId}/report`)}
                    disabled={scopeUnconfirmed}
                    className="w-full bg-primary text-primary-foreground hover:bg-[var(--oc-cta-hover)] disabled:opacity-50"
                  >
                    <Download className="w-4 h-4 mr-2" />
                    Generate Reconstruction Report
                  </Button>
                  <Button
                    variant="outline"
                    onClick={exportTimeline}
                    disabled={scopeUnconfirmed}
                    className="w-full border-border hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
                  >
                    <FileText className="w-4 h-4 mr-2" />
                    Export Timeline
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => { setCommentary(incident.leadership_commentary || ''); setShowCommentary(true); }}
                    className="w-full border-border hover:bg-primary hover:text-primary-foreground"
                  >
                    <Users className="w-4 h-4 mr-2" />
                    {incident.leadership_commentary ? 'Edit Leadership Commentary' : 'Add Leadership Commentary'}
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>

      {showCommentary && (
        <div className="fixed inset-0 backdrop-blur-md bg-primary/30 flex items-center justify-center z-50 p-4">
          <div className="bg-card border border-border p-6 w-full max-w-lg rounded-lg">
            <h2 className="text-xl font-semibold text-foreground mb-1">Leadership Commentary</h2>
            <p className="text-sm text-muted-foreground mb-4">Record the leadership interpretation of this reconstruction — it is saved to the incident record.</p>
            <textarea
              value={commentary}
              onChange={(e) => setCommentary(e.target.value)}
              rows={6}
              placeholder="What does leadership conclude from this timeline? Contributing factors, oversight judgement, and next steps."
              className="w-full border border-input bg-card p-3 text-sm mb-4 rounded focus:outline-none focus:border-primary"
            />
            <div className="flex justify-end gap-3">
              <button onClick={() => { setShowCommentary(false); setCommentary(''); }} className="px-5 py-2 border border-border rounded text-foreground hover:bg-muted">Cancel</button>
              <button onClick={saveCommentary} disabled={savingCommentary || !commentary.trim()} className="px-5 py-2 bg-primary text-primary-foreground rounded hover:bg-primary/90 disabled:opacity-50">{savingCommentary ? 'Saving…' : 'Save Commentary'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

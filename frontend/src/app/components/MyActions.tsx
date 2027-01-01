import { useState, useEffect, useRef } from "react";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { useNavigate, useSearchParams } from "react-router";
import { ArrowLeft, Clock, CheckCircle2, AlertCircle, MessageSquare, ChevronRight, ChevronDown } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { Button } from "./ui/button";
import { Card, CardContent } from "./ui/card";

interface AssignedAction {
  review_requirement?:string;
  governance_review_id?:string|null;
  source_cluster_id?:string|null;
  escalation_id?:string|null;
  house_id?:string|null;
  id: string;
  title: string;
  description: string;
  due_date: string;
  status: string;
  risk_title: string;
  assigned_by_name: string;
  assigned_to?: string;
  assigned_to_name?: string;
  house_name?: string;
  risk_id: string;
  source_pulse_id?: string | null;
  signal_label?: string | null;
  signal_person?: string | null;
  incident_id?: string | null;
  incident_reference?: string | null;
  incident_title?: string | null;
}

export function MyActions() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const focusedRef = useRef(false);
  const { user } = useAuth();
  // An RM/Director can BOTH hold actions of their own AND oversee everyone else's. So this page
  // has two views: "Mine" (actions assigned to me — /actions/my) and "All service" (every open
  // action, any assignee — /actions/oversight, oversight roles only). It defaults to "Mine" so
  // arriving from "actions assigned to you" shows your own queue, not the whole service.
  const role = ((user?.role || localStorage.getItem("userRole") || "").toUpperCase().replace(/-/g, "_"));
  const isOversight = ["REGISTERED_MANAGER", "DIRECTOR", "ADMIN", "SUPER_ADMIN"].includes(role);
  // A deep-link to a specific action (e.g. from Governance Overview) may target an action assigned
  // to someone else. For oversight roles, open the "All service" view so the focused action is
  // actually present, instead of an empty "Mine" queue.
  // The Canonical Evidence "Open actions" count is an all-service population, so a deep-link may ask
  // for the "All service" view explicitly (?view=all / ?scope=all), as well as implicitly via ?focus.
  const wantAllView = ['all', 'oversight'].includes((searchParams.get('view') || searchParams.get('scope') || '').toLowerCase());
  const explicitMineView = (searchParams.get('view') || searchParams.get('scope') || '').toLowerCase() === 'mine';
  // 29 Dec 2026 corrective plan ("RM allocated actions: workflow defect"): a bare ?focus= used to
  // force oversight roles straight into "All service actions", where Complete Action is hidden --
  // so an RM's own allocated action, opened from Daily Oversight or My Work, could never be
  // completed from that link. ?focus alone no longer overrides an explicit "mine" view; it only
  // falls back to "All service actions" if the focused action turns out not to be the user's own
  // (see the fallback effect below), so another owner's action is still reachable to view/remind.
  const [view, setView] = useState<"mine" | "all">(explicitMineView ? "mine" : (wantAllView && isOversight) ? "all" : "mine");
  const [actions, setActions] = useState<AssignedAction[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [selectedAction, setSelectedAction] = useState<AssignedAction | null>(null);
  const [showModal, setShowModal] = useState(false);
  const [outcome, setOutcome] = useState("");
  const [rationale, setRationale] = useState("");
  const [note, setNote] = useState("");
  const [page, setPage] = useState(1);
  // Filter by due-date range. Inclusive of both ends; either end may be left blank for an open range.
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  // Link a sourceless action to a risk or signal so it can be reviewed in context.
  const [linkFor, setLinkFor] = useState<AssignedAction | null>(null);
  const [linkOptions, setLinkOptions] = useState<{ risks: any[]; signals: any[] }>({ risks: [], signals: [] });
  const [linkChoice, setLinkChoice] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);

  const openLinker = async (action: AssignedAction) => {
    setLinkFor(action); setLinkChoice(""); setLinkOptions({ risks: [], signals: [] });
    try {
      const hid = (action as any).house_id;
      const [rRes, sRes]: any[] = await Promise.all([
        apiClient.get(`/risks${hid ? `?house_id=${hid}` : ''}`).catch(() => ({ data: [] })),
        apiClient.get(`/pulses?limit=200${hid ? `&house_id=${hid}` : ''}`).catch(() => ({ data: [] })),
      ]);
      const risks = (rRes?.data?.data ?? rRes?.data ?? []).filter((r: any) => !/closed|resolved/i.test(String(r.status || '')));
      const sraw = sRes?.data?.data ?? sRes?.data ?? [];
      const signals = (Array.isArray(sraw) ? sraw : sraw.items || sraw.pulses || []);
      setLinkOptions({ risks, signals });
    } catch { /* leave empty; user can cancel */ }
  };

  const submitLink = async () => {
    if (!linkFor || !linkChoice) return;
    setLinkBusy(true);
    try {
      const [kind, id] = linkChoice.split(":");
      await apiClient.patch(`/actions/${linkFor.id}/link`, kind === "risk" ? { risk_id: id } : { source_pulse_id: id });
      toast.success("Action linked");
      setLinkFor(null); setLinkChoice("");
      fetchActions();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Could not link the action");
    } finally { setLinkBusy(false); }
  };
  const PAGE_SIZE = 12;
  const [taskSearch,setTaskSearch]=useState("");
  const filteredActions = actions.filter((a) => {
    if(![a.title,a.house_name,a.assigned_to_name].join(" ").toLowerCase().includes(taskSearch.trim().toLowerCase())) return false;
    if (!fromDate && !toDate) return true;
    if (!a.due_date) return false;
    const due = new Date(a.due_date); due.setHours(0, 0, 0, 0);
    if (fromDate && due < new Date(fromDate + "T00:00:00")) return false;
    if (toDate && due > new Date(toDate + "T00:00:00")) return false;
    return true;
  });
  const totalPages = Math.max(1, Math.ceil(filteredActions.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedActions = filteredActions.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  // What this action relates to, so the assignee can open it. A risk-linked action opens its risk;
  // a Daily Governance action (no risk) opens its originating SIGNAL. Never a null risk.
  const relatedFor = (a: AssignedAction): { label: string; view: string; to: string } | null => {
    if (a.risk_id) return { label: `Risk: ${a.risk_title || 'Linked risk'}`, view: 'View Related Risk', to: `/risk-register/${a.risk_id}` };
    if (a.source_pulse_id) return { label: `Signal: ${a.signal_label || a.signal_person || 'Related signal'}`, view: 'View Related Signal', to: `/signals/${a.source_pulse_id}` };
    return null;
  };

  useEffect(() => {
    fetchActions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  useEffect(() => {
    if (focusedRef.current) return;
    const id = searchParams.get('focus');
    if (!id) return;
    // If a deep-linked action isn't in "mine" (it belongs to someone else) and this role is allowed
    // to see "All service actions", fall back there so the link still resolves to something, instead
    // of silently showing "No active actions assigned to you." Only once the list has actually
    // loaded, so an action that IS the user's own (just not loaded yet) isn't bounced prematurely.
    if (!isLoading && view === "mine" && isOversight && !actions.some((a) => String(a.id) === id)) {
      setView("all");
      return;
    }
    if (!actions.length) return;
    const index = filteredActions.findIndex((action) => String(action.id) === id);
    if (index < 0) return;
    focusedRef.current = true;
    setPage(Math.floor(index / PAGE_SIZE) + 1);
    setTimeout(() => document.getElementById(`action-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 100);
  }, [actions, filteredActions, searchParams, isLoading, view, isOversight]);

  const fetchActions = async () => {
    try {
      setIsLoading(true);
      // "All service" is only for oversight roles; everyone else (and the default) reads their own
      // personal queue. A stale cached role can disagree with the token, so fall back to the other
      // endpoint rather than surface a 403.
      const wantOversight = view === "all" && isOversight;
      const primary = wantOversight ? "/actions/oversight" : "/actions/my";
      const secondary = wantOversight ? "/actions/my" : "/actions/oversight";
      let response: any;
      try {
        response = await apiClient.get(primary);
      } catch {
        response = await apiClient.get(secondary);
      }
      // apiClient (@/services/api) returns the parsed body, so response.data is the payload array
      const list: any = response.data;
      setActions(Array.isArray(list) ? list : (list?.data || []));
    } catch (error) {
      console.error("Failed to fetch assigned actions:", error);
      toast.error("Failed to load assigned actions.");
    } finally {
      setIsLoading(false);
    }
  };

  const handleCompleteClick = (action: AssignedAction) => {
    if ((action as any).activity_type === 'recurring_governance') {
      navigate(`/supervision-outcome?focus=${action.id}`);
      return;
    }
    setRationale("");setNote("");setOutcome("");
    setSelectedAction(action);
    setShowModal(true);
  };

  const confirmWork=selectedAction?.review_requirement==="COMPLETION_ONLY" && !!selectedAction.governance_review_id
    && !!selectedAction.house_id && !selectedAction.risk_id && !selectedAction.source_pulse_id &&
    !selectedAction.source_cluster_id && !selectedAction.escalation_id && !selectedAction.incident_id;
  const submitCompletion = async () => {
    if(outcome==="Work confirmed with findings" && !note.trim()){
      toast.error("Record outstanding work, who was told and the next step."); return;
    }
    if (!outcome || !rationale) {
      toast.error("Please provide both outcome and rationale.");
      return;
    }

    // Fix list #11: the label promises "Min 10 chars" — enforce it (previously one letter was accepted).
    if (rationale.trim().length < 10) {
      toast.error("The governance rationale must be at least 10 characters.");
      return;
    }

    try {
      await apiClient.patch(`/actions/${selectedAction?.id}/complete`, {
        completion_outcome: outcome,
        completion_rationale: rationale,
        completion_note: note
      });
      toast.success("Action marked as completed.");
      setShowModal(false);
      setOutcome("");
      setRationale("");
      setNote("");
      fetchActions();
    } catch (error: any) {
      console.error("Failed to complete action:", error);
      toast.error(error.response?.data?.message || "Failed to complete action.");
    }
  };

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
      <div className="p-6 w-full pt-20">
        <div className="flex items-center gap-4 mb-8">
          <Button variant="ghost" onClick={() => navigate("/dashboard")} className="hover:bg-primary hover:text-white">
            <ArrowLeft className="w-5 h-5 mr-2" />
            Back to Dashboard
          </Button>
          <div>
            <h1 className="text-3xl text-foreground uppercase tracking-tighter">{isOversight && view === "all" ? "Action Oversight" : "My Action Tracker"}</h1>
            <p className="text-muted-foreground">{isOversight && view === "all"
              ? "Open governance actions across your service(s) — who holds each, and where it stands. Completing an action is the assigned Team Leader's task."
              : "Governance implementation and risk mitigation tasks assigned to you."}</p>
          </div>
        </div>

        {isOversight && (
          <div className="flex gap-2 mb-4">
            <button onClick={() => { setView("mine"); setPage(1); }}
              className={`px-4 py-2 rounded-lg text-sm border ${view === "mine" ? "bg-primary text-primary-foreground border-primary" : "border-border hover:bg-muted"}`}>Assigned to me</button>
            <button onClick={() => { setView("all"); setPage(1); }}
              className={`px-4 py-2 rounded-lg text-sm border ${view === "all" ? "bg-primary text-primary-foreground border-primary" : "border-border hover:bg-muted"}`}>All service actions</button>
          </div>
        )}

        <label className="block mb-3 text-sm">Find existing work by title, service or owner
          <input type="search" value={taskSearch} placeholder="e.g. Client file check" className="border p-2 rounded ml-2"
            onChange={e=>{setTaskSearch(e.target.value);setPage(1)}}/>
        </label>
        {/* Filter by due-date range */}
        <div className="flex flex-wrap items-end gap-4 mb-6">
          <div className="flex flex-col gap-1">
            <label className="text-xs uppercase tracking-widest text-muted-foreground">Due from</label>
            <input type="date" value={fromDate} onChange={(e) => { setFromDate(e.target.value); setPage(1); }}
              className="border border-border rounded-lg p-2 text-sm bg-background" />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs uppercase tracking-widest text-muted-foreground">Due to</label>
            <input type="date" value={toDate} onChange={(e) => { setToDate(e.target.value); setPage(1); }}
              className="border border-border rounded-lg p-2 text-sm bg-background" />
          </div>
          {(fromDate || toDate) && (
            <>
              <Button variant="ghost" onClick={() => { setFromDate(""); setToDate(""); setPage(1); }} className="hover:bg-muted">Clear</Button>
              <span className="text-sm text-muted-foreground pb-2">{filteredActions.length} of {actions.length} action{actions.length === 1 ? "" : "s"}</span>
            </>
          )}
        </div>

        <div className="grid grid-cols-1 gap-6">
          {filteredActions.length === 0 ? (
            <div className="bg-card border border-dashed border-border p-12 text-center rounded-lg">
              <Clock className="w-12 h-12 text-muted-foreground mx-auto mb-4 opacity-20" />
              <p className="text-xl text-muted-foreground uppercase tracking-widest opacity-40">{(fromDate || toDate) ? "No actions due in this date range." : (isOversight && view === "all") ? "No open actions across your services." : "No active actions assigned to you."}</p>
            </div>
          ) : (
            pagedActions.map((action) => (
              <Card id={`action-${action.id}`} key={action.id} className={`border-2 hover:border-primary/40 transition-colors ${searchParams.get('focus') === String(action.id) ? 'border-primary ring-2 ring-primary/20' : 'border-border'}`}>
                <CardContent className="p-6">
                  <div className="flex flex-col md:flex-row justify-between gap-6">
                    <div className="space-y-3 flex-1">
                      <div className="flex items-center gap-2">
                        <h3 className="text-xl font-bold text-foreground">{action.title}</h3>
                        <span className={`px-3 py-1 text-xs uppercase tracking-widest font-bold rounded-full ${
                          action.status === 'Completed' ? 'bg-success/10 text-success border border-success/30' :
                          action.status === 'Overdue' ? 'bg-destructive/10 text-destructive border border-destructive/30' :
                          'bg-warning/10 text-warning border border-warning/30'
                        }`}>
                          {action.status}
                        </span>
                      </div>
                      <p className="text-muted-foreground">{action.description}</p>
                      
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2">
                        <div className="flex items-center gap-2 text-sm text-muted-foreground">
                          <AlertCircle className="w-4 h-4 text-primary" />
                          <span>{relatedFor(action)?.label || 'Not linked to a risk or signal'}</span>
                        </div>
                        <div className="flex items-center gap-2 text-sm text-muted-foreground">
                          <MessageSquare className="w-4 h-4 text-primary" />
                          <span>{isOversight && view === "all"
                            ? `Assignee: ${action.assigned_to_name || "Unassigned"}${action.house_name ? ` · ${action.house_name}` : ""}`
                            : `Assigned by: ${action.assigned_by_name || "—"}`}</span>
                        </div>
                        <div className="flex items-center gap-2 text-sm text-muted-foreground">
                          <Clock className="w-4 h-4 text-primary" />
                          <span>Due: {new Date(action.due_date).toLocaleDateString('en-GB')}</span>
                        </div>
                      </div>
                      {/* 30 Nov 2026 field report: "should pull all related info" -- opening a
                          case-linked action showed only that one task, with no way back to the
                          case it belongs to (actions.controller.ts now joins incidents, migration
                          222 exposed incident_id on the oversight view it was missing from). */}
                      {action.incident_id && (
                        <button
                          type="button"
                          onClick={() => navigate(`/incidents/${action.incident_id}`)}
                          className="text-sm text-primary hover:underline"
                        >
                          Case: {action.incident_reference || action.incident_title || 'View case'}
                        </button>
                      )}
                    </div>

                    <div className="flex flex-col justify-center gap-3">
                      {/* Complete Action shows for the action's true owner, regardless of which tab
                          surfaced it (29 Dec 2026 corrective plan) — not merely because the "mine" tab
                          is active, since a deep-link can land an oversight role on "All service
                          actions" to find an action that is still their own. Everyone can still open
                          the action's related risk or signal; the button only shows when there is a
                          real one — no more dead-end /risk-register/null links. */}
                      {(!isOversight || view === "mine" || String(action.assigned_to) === String(user?.id)) && action.status !== 'Completed' && (
                        <Button
                          onClick={() => handleCompleteClick(action)}
                          className="bg-primary text-primary-foreground hover:bg-primary/90 px-8 py-6 text-lg tracking-tighter"
                        >
                          <CheckCircle2 className="w-5 h-5 mr-2" />
                          {(action as any).activity_type === 'recurring_governance' ? 'RECORD OUTCOME' : 'COMPLETE ACTION'}
                        </Button>
                      )}
                      {(() => {
                        const rel = relatedFor(action);
                        return rel ? (
                          <Button variant="outline" onClick={() => navigate(rel.to)} className="border-border hover:bg-muted">
                            {rel.view}
                            <ChevronRight className="w-4 h-4 ml-2" />
                          </Button>
                        ) : action.status !== 'Completed' ? (
                          <Button variant="outline" onClick={() => openLinker(action)} className="border-dashed border-primary/50 text-primary hover:bg-primary/5">
                            Link to risk or signal
                          </Button>
                        ) : null;
                      })()}
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))
          )}
          {actions.length > PAGE_SIZE && (
            <div className="flex items-center justify-between gap-4">
              <span className="text-xs text-muted-foreground">Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, actions.length)} of {actions.length}</span>
              <div className="flex items-center gap-2">
                <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={safePage <= 1} className="px-3 py-2 text-sm border border-input rounded hover:bg-muted disabled:opacity-40">Previous</button>
                <span className="text-sm text-muted-foreground">Page {safePage} of {totalPages}</span>
                <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={safePage >= totalPages} className="px-3 py-2 text-sm border border-input rounded hover:bg-muted disabled:opacity-40">Next</button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Completion Modal */}
      {showModal && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-background/80 backdrop-blur-sm p-4">
          <div className="bg-card border border-primary w-full max-w-2xl shadow-2xl max-h-[92vh] overflow-y-auto rounded-lg animate-in fade-in zoom-in duration-200">
            <div className="bg-primary p-6">
              <h2 className="text-2xl font-bold text-primary-foreground uppercase tracking-tighter">Complete Action</h2>
              <p className="text-primary-foreground/70">{selectedAction?.title}</p>
            </div>
            
            <div className="p-8 space-y-6">
              {confirmWork && <p className="text-sm">If incomplete, cancel and keep the task open. Confirm only work actually done. Raise urgent concerns now. Notes do not allocate actions.</p>}
              <div className="space-y-2">
                <label className="text-sm font-bold uppercase tracking-widest text-muted-foreground">Completion Outcome</label>
                <div className="relative">
                  {/* 30 Dec 2026: a native select's own arrow glyph was an unreliable click target in
                      this modal (worked only via the text, not the arrow) — appearance-none removes
                      the native arrow so the WHOLE box, including that area, is one real hit target,
                      with a decorative (pointer-events-none) chevron drawn in its place. */}
                  <select
                    className="w-full p-4 pr-10 bg-muted border border-input focus:border-primary outline-none transition-all rounded appearance-none"
                    value={outcome}
                    onChange={(e) => setOutcome(e.target.value)}
                  >
                  <option value="">Select Outcome...</option>
                  {confirmWork && <option value="Work confirmed">Work confirmed without outstanding findings</option>}
                  {confirmWork && <option value="Work confirmed with findings">Work confirmed with findings</option>}
                  <option value="No change">No change - Systemic failure persists</option>
                  <option value="Partial improvement">Partial improvement - Further action required</option>
                  <option value="Risk reduced">Risk reduced - Controls verified as effective</option>
                  <option value="Risk escalated">Risk escalated - Situation beyond scope of current controls</option>
                  </select>
                  <ChevronDown size={18} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                </div>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-bold uppercase tracking-widest text-muted-foreground">Governance Rationale (Min 10 chars)</label>
                <textarea 
                  className="w-full p-4 bg-muted border border-input focus:border-primary outline-none transition-all min-h-[120px] rounded"
                  placeholder={confirmWork?"What was checked, when, and what did you find?":"Explain why this outcome was achieved and provide evidence of implementation..."}
                  value={rationale}
                  onChange={(e) => setRationale(e.target.value)}
                />
              </div>

              <div className="space-y-2">
                <label className="text-sm font-bold uppercase tracking-widest text-muted-foreground">{outcome==="Work confirmed with findings"?"Follow-up, person informed and next step (required)":"Additional Notes (Optional)"}</label>
                <input 
                  type="text"
                  className="w-full p-4 bg-muted border border-input focus:border-primary outline-none transition-all rounded"
                  placeholder="Any extra context for the Registered Manager..."
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </div>

              <div className="flex gap-4 pt-4">
                <Button variant="outline" onClick={() => setShowModal(false)} className="flex-1 py-6 border-border">CANCEL</Button>
                <Button onClick={submitCompletion} className="flex-1 py-6 bg-primary text-primary-foreground hover:bg-primary/90">SUBMIT COMPLETION</Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {linkFor && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => !linkBusy && setLinkFor(null)}>
          <div className="bg-card rounded-lg shadow-xl w-full max-w-lg p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-semibold text-foreground mb-1">Link to a risk or signal</h3>
            <p className="text-sm text-muted-foreground mb-3 truncate">{linkFor.title || linkFor.description}</p>
            <label className="block text-xs text-muted-foreground mb-1">Choose the risk or signal this action relates to</label>
            <select value={linkChoice} onChange={(e) => setLinkChoice(e.target.value)} className="w-full p-3 border border-input rounded-lg bg-background text-sm">
              <option value="">Select…</option>
              {linkOptions.risks.length > 0 && (
                <optgroup label="Risks">
                  {linkOptions.risks.map((r: any) => <option key={`risk:${r.id}`} value={`risk:${r.id}`}>{(r.title || 'Risk').slice(0, 80)}</option>)}
                </optgroup>
              )}
              {linkOptions.signals.length > 0 && (
                <optgroup label="Signals">
                  {linkOptions.signals.map((s: any) => <option key={`signal:${s.id}`} value={`signal:${s.id}`}>{(s.related_person ? `${s.related_person} · ` : '') + (s.description || s.signal_type || 'Signal').slice(0, 70)}</option>)}
                </optgroup>
              )}
            </select>
            {linkOptions.risks.length === 0 && linkOptions.signals.length === 0 && (
              <p className="text-xs text-muted-foreground mt-2">No risks or signals found for this service.</p>
            )}
            <div className="flex justify-end gap-3 mt-4">
              <button onClick={() => setLinkFor(null)} disabled={linkBusy} className="px-4 py-2 rounded-lg border border-border text-sm hover:bg-muted">Cancel</button>
              <button onClick={submitLink} disabled={linkBusy || !linkChoice} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm disabled:opacity-50">{linkBusy ? "Linking…" : "Link action"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

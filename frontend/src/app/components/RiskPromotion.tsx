import { useState, useEffect } from "react";
import { useNavigate, useSearchParams, useLocation } from "react-router";
import { BackButton } from "./ui/BackButton";
import { ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { RoleBasedNavigation } from "./RoleBasedNavigation";

const SEVERITIES = ['Low', 'Moderate', 'High', 'Critical'];
const TRAJECTORIES = ['Improving', 'Stable', 'Deteriorating', 'Critical'];

export function RiskPromotion() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  
  // Try to get from state first, fallback to searchParams
  const candidateId = location.state?.candidate_id || searchParams.get('candidate_id');
  const clusterId = location.state?.cluster_id || searchParams.get('cluster_id');
  
  const [isLoading, setIsLoading] = useState(true);
  const [sourceData, setSourceData] = useState<any>(null);
  const [categories, setCategories] = useState<any[]>([]);
  const [users, setUsers] = useState<any[]>([]);
  // The actual signals behind this candidate/pattern — the statistical description alone
  // ("7 Environment & Property signals detected") isn't enough to judge a promote/dismiss
  // decision against; an RM needs to read what was actually recorded.
  const [signals, setSignals] = useState<any[]>([]);
  const [signalsLoading, setSignalsLoading] = useState(true);

  const [formData, setFormData] = useState({
    title: '',
    description: '',
    severity: 'Moderate',
    trajectory: 'Stable',
    category_id: '',
    assigned_to: '',
    likelihood: 3,
    impact: 3,
    next_review_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
    reason: ''
  });

  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!candidateId && !clusterId) {
        toast.error("No source ID provided (candidate_id or cluster_id)");
        navigate('/governance-dashboard');
        return;
    }
    loadData();
  }, [candidateId, clusterId]);

  const loadData = async () => {
    try {
      const [catRes, uRes] = await Promise.all([
        apiClient.get('/risks/categories'),
        apiClient.get('/users/directory')
      ]);

      // Coerce to an array no matter what envelope the API returns ({data:[…]},
      // {data:{items:[…]}}, {data:{users:[…]}} or a raw array) so a stray object can never
      // crash a `.map`/`.filter` in render.
      const toArr = (v: any): any[] =>
        Array.isArray(v) ? v
        : Array.isArray(v?.data) ? v.data
        : Array.isArray(v?.users) ? v.users
        : Array.isArray(v?.items) ? v.items
        : Array.isArray(v?.data?.users) ? v.data.users
        : Array.isArray(v?.data?.items) ? v.data.items
        : [];
      // Use the freshly-fetched list for auto-matching below — reading the `categories` state
      // here would see the previous (empty) render value, so the category never pre-selected and
      // the Register button stayed disabled with no obvious cause.
      const cats = toArr(catRes);
      setCategories(cats);
      setUsers(toArr(uRes));

      if (candidateId) {
        const cRes = await apiClient.get(`/governance/risk-candidates?id=${candidateId}`);
        const candidate = (cRes as any).data?.[0];
        apiClient.get(`/governance/risk-candidates/${candidateId}/signals`)
          .then((r: any) => setSignals(Array.isArray(r?.data) ? r.data : []))
          .catch(() => setSignals([]))
          .finally(() => setSignalsLoading(false));
        if (candidate) {
          setSourceData(candidate);
          const candDomain = String(Array.isArray(candidate.risk_domain) ? candidate.risk_domain[0] : candidate.risk_domain || '');
          const matchedCategory = cats.find((c: any) =>
            c.name.toLowerCase().includes(candDomain.toLowerCase()) ||
            candDomain.toLowerCase().includes(c.name.toLowerCase())
          );
          
          setFormData(prev => ({ 
              ...prev, 
              title: candidate.linked_person ? `${candidate.risk_domain}: ${candidate.linked_person}` : `Risk: ${candidate.risk_domain}`,
              description: `Automated Risk Candidate detected by OrdinCore${candidate.linked_person ? ' for ' + candidate.linked_person : ''}. Reason: ${candidate.reason}. Trajectory: ${candidate.pattern_trajectory}.`,
              severity: candidate.severity || prev.severity,
              trajectory: candidate.pattern_trajectory || prev.trajectory,
              category_id: candidate.category_id || matchedCategory?.id || prev.category_id
          }));
        }
      } else if (clusterId) {
        // Load THIS exact cluster by id (path param). The old `/governance/clusters?id=`
        // filter was ignored by the API, which returned all clusters and took [0] — i.e.
        // the most recently active cluster, not the one clicked. That promoted the wrong
        // service user's data. The path-param endpoint can't fall back to "first of list".
        const cRes = await apiClient.get(`/clusters/${clusterId}`);
        const cluster = (cRes as any).data;
        apiClient.get(`/governance/clusters/${clusterId}/signals`)
          .then((r: any) => setSignals(Array.isArray(r?.data) ? r.data : []))
          .catch(() => setSignals([]))
          .finally(() => setSignalsLoading(false));
        if (cluster && cluster.id && cluster.id !== clusterId) {
          toast.error('Loaded the wrong cluster — please reopen from the pattern.');
          setIsLoading(false);
          return;
        }
        if (cluster) {
          setSourceData(cluster);
          const clDomain = String(Array.isArray(cluster.risk_domain) ? cluster.risk_domain[0] : cluster.risk_domain || '');
          const matchedCategory = cats.find((c: any) =>
            c.name.toLowerCase().includes(clDomain.toLowerCase()) ||
            clDomain.toLowerCase().includes(c.name.toLowerCase())
          );

          const affectedNames: string[] = Array.isArray(cluster.affected_house_names) ? cluster.affected_house_names : [];
          const isCrossService = cluster.scope === 'cross_service' || affectedNames.length > 1;
          const scopeText = isCrossService
            ? `across ${affectedNames.length || (cluster.affected_house_ids?.length ?? 0)} services${affectedNames.length ? ` (${affectedNames.join(', ')})` : ''}`
            : `in ${cluster.house_name || 'this service'}`;
          setFormData(prev => ({
              ...prev,
              title: isCrossService
                ? `Systemic ${clDomain || cluster.cluster_label}`
                : cluster.linked_person ? `${cluster.risk_domain}: ${cluster.linked_person}` : `Risk: ${cluster.cluster_label}`,
              description: `Identified via OrdinCore pattern detection${cluster.linked_person ? ' for ' + cluster.linked_person : ''}. ` +
                `Includes ${cluster.signal_count} recent ${clDomain || cluster.risk_domain} signal(s) ${scopeText}.` +
                (isCrossService ? ' This is a systemic (cross-service) pattern — the same theme recurring in more than one service.' : ''),
              severity: cluster.severity || prev.severity,
              trajectory: cluster.trajectory || prev.trajectory,
              category_id: cluster.category_id || matchedCategory?.id || prev.category_id
          }));
        }
      }

    } catch (err) {
      toast.error("Failed to load promotion source data");
    } finally {
      setIsLoading(false);
    }
  };

  const handleSubmit = async () => {
    setIsSubmitting(true);
    try {
      await apiClient.post('/risks/promote', {
          ...formData,
          risk_title: formData.title, // Map title to risk_title just in case, though backend expects title
          candidate_id: candidateId,
          cluster_id: clusterId,
          house_id: sourceData.house_id
      });
      toast.success("Risk formally registered");
      navigate('/governance-dashboard');
    } catch (err: any) {
      toast.error((err as any).data?.message || err.message || "Failed to promote risk");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDismiss = async () => {
    if (!formData.reason) {
      toast.error("A professional justification (reason) is required for dismissal.");
      return;
    }

    setIsSubmitting(true);
    try {
      // A candidate is dismissed via /risks/dismiss; a signal cluster has no candidate_id
      // and is dismissed via /clusters/:id/dismiss. Sending candidate_id for a cluster
      // returned "candidate_id and reason are required".
      if (candidateId) {
        await apiClient.post('/risks/dismiss', { candidate_id: candidateId, reason: formData.reason });
      } else if (clusterId) {
        await apiClient.post(`/clusters/${clusterId}/dismiss`, { reason: formData.reason });
      } else {
        toast.error("No source to dismiss (candidate_id or cluster_id).");
        return;
      }
      toast.success("Pattern dismissed");
      navigate('/rm5');
    } catch (err: any) {
      toast.error(err?.data?.message || err?.message || "Failed to dismiss");
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isLoading) return <div className="p-20 text-center uppercase  text-primary animate-pulse">Initializing Decision Protocol...</div>;

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="max-w-[95%] mx-auto pt-32 p-6">
        <BackButton />
        
        <div className="mb-8 border-b-8 border-primary pb-6">
          <div className="flex items-center gap-4">
            <h1 className="text-5xl  text-foreground  uppercase tracking-tighter">Promote to Risk</h1>
            {sourceData?.linked_person && (
                <span className="bg-primary/20 text-primary border-2 border-primary px-4 py-1 text-xs  uppercase  tracking-widest font-bold">
                    Ref: {sourceData.linked_person}
                </span>
            )}
          </div>
          <p className="text-muted-foreground  mt-2 uppercase tracking-widest">
            {/* Never show a raw cluster/candidate id — describe the pattern in plain language
                (domain · person/scope) so the sub-header reads as governance, not a database key. */}
            {(() => {
              const domain = String(Array.isArray(sourceData?.risk_domain) ? sourceData.risk_domain[0] : sourceData?.risk_domain || '').trim();
              const affected: string[] = Array.isArray(sourceData?.affected_house_names) ? sourceData.affected_house_names : [];
              const isCross = sourceData?.scope === 'cross_service' || affected.length > 1;
              const where = isCross ? `${affected.length || (sourceData?.affected_house_ids?.length ?? 0)} services` : (sourceData?.house_name || '');
              const who = sourceData?.linked_person ? ` · ${sourceData.linked_person}` : '';
              const label = [domain || 'Emerging pattern', where].filter(Boolean).join(' — ');
              return `Formalizing ${isCross ? 'systemic ' : ''}pattern: ${label}${who}`;
            })()}
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          
          <div className="lg:col-span-2 space-y-6">
             {/* Section 1: Title & Description */}
             <div className="bg-card border-2 border-border p-6 shadow-sm">
                <label className="block text-xs  uppercase text-muted-foreground mb-2">Risk Title</label>
                <input 
                  type="text" 
                  value={formData.title}
                  onChange={e => setFormData(p => ({ ...p, title: e.target.value }))}
                  className="w-full bg-input-background border-b-2 border-primary p-3 text-xl  focus:outline-none mb-6"
                />

                <label className="block text-xs  uppercase text-muted-foreground mb-2">Governance Description</label>
                <textarea
                  value={formData.description}
                  onChange={e => setFormData(p => ({ ...p, description: e.target.value }))}
                  className="w-full h-40 bg-input-background border-b-2 border-primary p-3 text-lg focus:outline-none resize-none"
                />
             </div>

             {/* The actual recorded signals behind this candidate/pattern — the description
                 above is a statistical summary; this is the evidence an RM reviews to decide. */}
             <div className="bg-card border-2 border-border p-6 shadow-sm">
                <label className="block text-xs uppercase text-muted-foreground mb-3">
                  Underlying Signals {!signalsLoading && `(${signals.length})`}
                </label>
                {signalsLoading ? (
                  <p className="text-sm text-muted-foreground">Loading signals…</p>
                ) : signals.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No linked signals found for this candidate.</p>
                ) : (
                  <div className="space-y-3 max-h-80 overflow-y-auto">
                    {signals.map((s: any) => (
                      <div key={s.id} className="border-l-4 border-primary/40 pl-3 py-1">
                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span>
                            {s.entry_date ? new Date(s.entry_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}
                            {s.entry_time ? ` ${String(s.entry_time).slice(0, 5)}` : ''}
                            {s.related_person ? ` · About ${s.related_person}` : ''}
                            {s.raised_by_name ? ` · Raised by ${s.raised_by_name}` : ''}
                          </span>
                          <span className={`uppercase font-semibold ${s.severity === 'Critical' ? 'text-red-600' : s.severity === 'High' ? 'text-amber-600' : ''}`}>{s.severity}</span>
                        </div>
                        <p className="text-sm text-foreground mt-1">{s.signal_label || s.signal_type}</p>
                        {s.description && <p className="text-sm text-muted-foreground mt-0.5 whitespace-pre-wrap break-words">{s.description}</p>}
                        {s.pattern_concern && <p className="text-xs text-amber-700 mt-1">Concern noted: {s.pattern_concern}</p>}
                      </div>
                    ))}
                  </div>
                )}
             </div>

             {/* Section 2: Ratings */}
             <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="bg-card border-2 border-border p-6 shadow-sm">
                    <label className="block text-xs  uppercase text-muted-foreground mb-4">Initial Severity</label>
                    <div className="flex flex-col gap-2">
                        {SEVERITIES.map(s => (
                            <button 
                                key={s}
                                onClick={() => setFormData(p => ({ ...p, severity: s }))}
                                disabled={!!candidateId || !!clusterId}
                                className={`p-3 text-left  border-2 transition-all ${formData.severity === s ? 'bg-destructive text-primary-foreground border-destructive' : 'bg-background border-border hover:border-primary'} ${ (!!candidateId || !!clusterId) ? 'opacity-80 cursor-not-allowed' : '' }`}
                            >
                                {s}
                            </button>
                        ))}
                    </div>
                </div>
                <div className="bg-card border-2 border-border p-6 shadow-sm">
                    <label className="block text-xs  uppercase text-muted-foreground mb-4">Initial Trajectory</label>
                    <div className="flex flex-col gap-2">
                        {TRAJECTORIES.map(t => (
                            <button 
                                key={t}
                                onClick={() => setFormData(p => ({ ...p, trajectory: t }))}
                                disabled={!!candidateId || !!clusterId}
                                className={`p-3 text-left  border-2 transition-all ${formData.trajectory === t ? 'bg-primary text-primary-foreground border-primary' : 'bg-background border-border hover:border-primary'} ${ (!!candidateId || !!clusterId) ? 'opacity-80 cursor-not-allowed' : '' }`}
                            >
                                {t}
                            </button>
                        ))}
                    </div>
                </div>
             </div>
          </div>

          <div className="space-y-6">
             {/* Section 3: Assignment & Metadata */}
             <div className="bg-card border-2 border-border p-6 shadow-sm sticky top-32">
                <label className="block text-xs  uppercase text-muted-foreground mb-2">Risk Category</label>
                <select 
                    value={formData.category_id}
                    onChange={e => setFormData(p => ({ ...p, category_id: e.target.value }))}
                    className="w-full bg-input-background border-b-2 border-primary p-3  focus:outline-none mb-6"
                >
                    <option value="">Select Category</option>
                    {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                {categories.length === 0 && (
                  <p className="text-xs text-amber-600 -mt-4 mb-6">
                    No risk categories configured — ask an admin to add them in Governance Config before promoting.
                  </p>
                )}

                <label className="block text-xs  uppercase text-muted-foreground mb-2">Assign Owner</label>
                <select 
                    value={formData.assigned_to}
                    onChange={e => setFormData(p => ({ ...p, assigned_to: e.target.value }))}
                    className="w-full bg-input-background border-b-2 border-primary p-3  focus:outline-none mb-6"
                >
                    <option value="">Unassigned</option>
                    {users
                      .filter(u => {
                        const isExcludedRole = ['DIRECTOR', 'TEAM_LEADER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role);
                        // Bug fix (26 Oct): /users/directory returns each user's houses as
                        // `house_ids` (an array) — this checked a field named `assigned_house_id`,
                        // which the API has never sent, so isSameHouse was false for every user and
                        // the dropdown always showed "Unassigned" with nobody else selectable. A
                        // cross-service/systemic candidate has no single house_id at all, so that
                        // case is treated as open to anyone eligible, not excluded either.
                        const houseIds: string[] = Array.isArray(u.house_ids) ? u.house_ids : [];
                        const isSameHouse = !sourceData?.house_id || houseIds.includes(sourceData.house_id);
                        return !isExcludedRole && isSameHouse;
                      })
                      .map(u => (
                        <option key={u.id} value={u.id}>
                          {u.name || `${u.first_name || ''} ${u.last_name || ''}`.trim()} ({u.role?.replace('_', ' ')})
                        </option>
                      ))
                    }
                </select>

                <label className="block text-xs  uppercase text-muted-foreground mb-2">Next Review Date</label>
                <input 
                    type="date"
                    value={formData.next_review_date}
                    onChange={e => setFormData(p => ({ ...p, next_review_date: e.target.value }))}
                    className="w-full bg-input-background border-b-2 border-primary p-3  focus:outline-none mb-8"
                />

                <label className="block text-xs font-bold uppercase text-muted-foreground mb-2">Governance Justification (Reason)</label>
                <textarea 
                    value={formData.reason}
                    onChange={e => setFormData(p => ({ ...p, reason: e.target.value }))}
                    spellCheck
                    placeholder="Provide professional justification for promoting or dismissing this candidate..."
                    className="w-full h-32 bg-input-background border-b-2 border-primary p-3  focus:outline-none mb-8 resize-none"
                />

                <div className="flex gap-4">
                  <button
                      onClick={handleSubmit}
                      disabled={isSubmitting || !formData.category_id || !formData.reason}
                      className="flex-1 bg-primary text-primary-foreground h-16 border-4 border-primary text-sm uppercase tracking-widest hover:scale-105 transition-transform disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                      Register <ShieldAlert size={18} />
                  </button>
                  <button
                      onClick={handleDismiss}
                      disabled={isSubmitting || !formData.reason}
                      className="flex-1 bg-foreground text-background border-4 border-foreground h-16 text-sm uppercase tracking-widest hover:opacity-90 transition-all disabled:opacity-50"
                  >
                      Dismiss
                  </button>
                </div>
                {/* Tell the user why a button is disabled rather than leaving it silently dead. */}
                {(!formData.category_id || !formData.reason) && (
                  <p className="text-xs text-muted-foreground mt-3">
                    {!formData.category_id && !formData.reason
                      ? "Select a Risk Category and add a Governance Justification to Register."
                      : !formData.category_id
                        ? "Select a Risk Category to enable Register."
                        : "Add a Governance Justification to enable Register and Dismiss."}
                  </p>
                )}
             </div>
          </div>

        </div>
      </div>
    </div>
  );
}

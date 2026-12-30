import { matches, lookup } from "./reviewV3";
import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import {
  Activity,
  AlertTriangle,
  Calendar,
  Clock,
  FileText,
  Layers,
  Loader2,
  Save,
  User,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { useAuth } from "@/hooks/useAuth";
import { RoleBasedNavigation } from "./RoleBasedNavigation";

// Spec module 1: a signal is a simple concern, not an incident.
// No risk scoring, no likelihood/impact, no investigation language.
type SeverityType = 'Low' | 'Moderate' | 'High' | 'Critical';

const SEVERITIES: { value: SeverityType; tone: string }[] = [
  { value: 'Low', tone: 'data-[active=true]:bg-emerald-600' },
  { value: 'Moderate', tone: 'data-[active=true]:bg-amber-500' },
  { value: 'High', tone: 'data-[active=true]:bg-orange-600' },
  { value: 'Critical', tone: 'data-[active=true]:bg-red-600' },
];
const OTHER_SIGNAL_LABEL = 'Other concern within this theme';

interface ServiceUnit { id: string; name: string; }

// Organisation-wide signals (29 Dec 2026 brief): a selectable scope alongside the real services,
// not a real service/house row -- never sent to the server as a house_id.
const ORG_WIDE = '__ORG_WIDE__';

export function SignalCaptureForm() {
  const navigate = useNavigate();
  const { user } = useAuth();

  const [services, setServices] = useState<ServiceUnit[]>([]);
  const [serviceUsers, setServiceUsers] = useState<any[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Configurable governance themes (grouped under six pillars) + their signal library.
  // display_* fields are the optional presentation overlay (theme simplification). They are
  // display-only and inert until leadership approves them server-side — canonical name/label
  // are always what we submit. Fall back to canonical wording whenever a display field is null.
  type SignalMeta = { label: string; escalation: 'IMMEDIATE' | 'CONDITIONAL' | 'NONE'; display_signal?: string | null; help_text?: string | null };
  type Domain = {
    name: string; description?: string; pillar?: string | null;
    signals: string[]; signalsMeta?: SignalMeta[];
    display_theme?: string | null; navigation_group?: string | null; help_text?: string | null;
  };
  const [domains, setDomains] = useState<Domain[]>([]);

  const now = new Date();
  const [form, setForm] = useState({
    service_id: '',
    governance_domain: '',
    signal_label: '',
    suggested_signal_label: '',
    severity: '' as SeverityType | '',
    description: '',
    entry_date: now.toISOString().split('T')[0],
    entry_time: now.toTimeString().slice(0, 5),
    related_person: '',
    service_user_id: '',
    immediate_action: '',
  });
  // 30 Oct 2026 developer brief ("Positive signal handling"): the brief's premise was that
  // GovernancePulse.tsx (an older component with a signal_type picker including "Positive
  // signal") is the live capture form. It is not — frontend/src/app/App.tsx routes
  // /governance-pulse to THIS component, which has no signal_type field at all and never sent
  // one, so pulses.repo.ts's `dto.signal_type || 'Concern'` fallback meant every live-captured
  // signal defaulted to 'Concern' and there was in fact no way to create a Positive signal
  // record through the app at all (confirmed: 0 exist in production). This toggle is the real
  // fix for that gap, on the actually-routed form.
  const [isPositive, setIsPositive] = useState(false);
  // V3R corrective plan (18 Dec 2026): "completion and concern appear together" — work
  // confirmation (closing out an already-allocated task) is now its own mode, distinct from
  // recording a new concern/positive observation, and routes to the existing task/action route
  // instead of a second concern form growing inside this one.
  const [mode, setMode] = useState<'concern' | 'positive' | 'completion'>('concern');
  useEffect(() => { setIsPositive(mode === 'positive'); }, [mode]);

  const set = (field: string, value: any) => setForm(prev => ({ ...prev, [field]: value }));

  useEffect(() => { loadServices(); }, []);

  const isOrgWide = form.service_id === ORG_WIDE;
  // Sector is per-service: reload the domain library for the chosen service, and
  // reset the domain/signal selection when the service changes. Organisation-wide draws on
  // the company's own sector(s), same as governanceDomains.service.ts does for no house_id.
  useEffect(() => { loadDomains(isOrgWide ? undefined : form.service_id); }, [form.service_id]);

  const domainRequest=useRef(0);
  const [search,setSearch]=useState("");
  const loadDomains = async (serviceId?: string) => {
    const ticket=++domainRequest.current;
    setSearch("");
    setDomains([]);
    try {
      const qs = serviceId ? `?house_id=${serviceId}` : '';
      const res = await apiClient.get(`/governance/domains${qs}`);
      if(ticket!==domainRequest.current) return;
      const list = (res as any).data?.domains || [];
      setDomains(Array.isArray(list) ? list : []);
      // If the previously chosen domain is not in the new (sector) library, clear it.
      setForm(prev => (prev.governance_domain && !list.some((d: any) => d.name === prev.governance_domain))
        ? { ...prev, governance_domain: '', signal_label: '' } : prev);
    } catch {
      if(ticket===domainRequest.current) setDomains([]);
    }
  };

  const selectedDomain = domains.find(d => d.name === form.governance_domain);
  const selectedSignalMeta = selectedDomain?.signalsMeta?.find(s => s.label === form.signal_label);
  const suggestions=search.trim()?domains.flatMap(d=>{
    const labels=d.signalsMeta?.length?d.signalsMeta:d.signals.map(label=>({label,display_signal:label}));
    return labels.filter(item=>matches(search,d.name,item.label,item.display_signal||""))
      .map(item=>({theme:d.name,label:item.label,shown:item.display_signal||item.label,
        title:d.display_theme||d.name}));
  }):[];
  const isOtherSignal = form.signal_label === OTHER_SIGNAL_LABEL;

  // Group themes for the dropdown. When the presentation overlay supplies plain-language
  // navigation groups (approved, display-only), browse by those; otherwise fall back to the
  // six governance pillars. Either way the stored theme is the canonical `d.name`.
  const useNavGroups = domains.some(d => !!d.navigation_group);
  const pillarOrder = [
    'People & Safety', 'Quality of Life & Outcomes', 'Workforce & Capability',
    'Governance & Compliance', 'Culture & Leadership', 'Strategic Assurance',
  ];
  const groupKeyOf = (d: Domain) => useNavGroups ? (d.navigation_group || 'Other') : (d.pillar || 'Governance');
  const groupedByPillar = domains.reduce<Record<string, Domain[]>>((acc, d) => {
    const key = groupKeyOf(d);
    (acc[key] = acc[key] || []).push(d);
    return acc;
  }, {});
  const pillarGroups = useNavGroups
    ? Object.keys(groupedByPillar).sort((a, b) => (a === 'Other' ? 1 : b === 'Other' ? -1 : a.localeCompare(b)))
    : [
        ...pillarOrder.filter(p => groupedByPillar[p]),
        ...Object.keys(groupedByPillar).filter(p => !pillarOrder.includes(p)),
      ];

  useEffect(() => {
    // Person is per-service — clear any previous selection when the service changes.
    setForm(prev => ({ ...prev, service_user_id: '', related_person: '' }));
    if (!form.service_id || isOrgWide) { setServiceUsers([]); return; }
    apiClient.get(`/houses/${form.service_id}/service-users`)
      .then(res => {
        const u = (res as any).data?.data || (res as any).data || [];
        setServiceUsers(Array.isArray(u) ? u : []);
      })
      .catch(() => setServiceUsers([]));
  }, [form.service_id]);

  const loadServices = async () => {
    try {
      const res = await apiClient.get('/houses?limit=100');
      const data = (res as any).data?.data || (res as any).data || [];
      let list: ServiceUnit[] = Array.isArray(data) ? data : [];
      const role = (user?.role || '').toUpperCase().replace('-', '_');
      if (['TEAM_LEADER', 'TL', 'REGISTERED_MANAGER', 'RM'].includes(role)) {
        const assigned = (user as any)?.assigned_house_ids || ((user as any)?.assigned_house_id ? [(user as any).assigned_house_id] : []);
        if (assigned.length > 0 && !assigned.includes('all')) {
          list = list.filter(h => assigned.includes(h.id));
        }
      }
      setServices(list);
      if (list.length > 0) {
        set('service_id', list[0].id);
      } else {
        // A Team Leader with no assigned service cannot record a signal (house_id
        // is required). Make this explicit rather than leaving the form silently
        // un-submittable — this is the "some TLs can record, some can't" case.
        const role = (user?.role || '').toUpperCase().replace('-', '_');
        if (['TEAM_LEADER', 'TL', 'REGISTERED_MANAGER', 'RM'].includes(role)) {
          toast.error('You are not assigned to a service yet. Ask an administrator to assign you to a service before recording signals.');
        }
      }
    } catch {
      toast.error('Failed to load services');
    }
  };

  // Immediate action is now compulsory: a signal must record what was done at the time (or an
  // explicit "no action taken, escalated to…"), so the governance record shows a response, never
  // a silent observation.
  // Positive-progress brief §3 "Required handling": "Do not require staff to invent a risk
  // severity for a purely positive observation." Domain/person/date/author/evidence stay
  // required (§3 "Record clearly"); signal_label (an adverse-signal library pick) and
  // immediate action (nothing to act on) are not meaningful for a positive observation and are
  // not required for it.
  // Fix list #11: the hint says "minimum 10" — enforce it on the trimmed text (was: non-empty only).
  const descriptionOk = form.description.trim().length >= 10;
  const serviceOk = !!form.service_id; // ORG_WIDE is itself a truthy selection
  const isValid = isPositive
    ? serviceOk && !!form.governance_domain && descriptionOk
    : serviceOk && !!form.governance_domain && !!form.signal_label && !!form.severity
      && (!isOtherSignal || !!form.suggested_signal_label.trim())
      && descriptionOk && !!form.immediate_action.trim();

  const handleSubmit = async () => {
    if(isPositive && /safeguard/i.test(form.governance_domain)){
      toast.error("Use the safeguarding route for this theme."); return;
    }
    if (!isValid) {
      toast.error(isPositive
        ? 'Complete the service, theme and a factual description of the progress observed.'
        : 'Complete the service, theme, signal, severity, factual description and immediate action. Other signals also need a short suggested label.');
      return;
    }
    setIsSubmitting(true);
    try {
      await apiClient.post('/pulses', {
        scope: isOrgWide ? 'ORGANISATION' : 'SERVICE',
        service_id: isOrgWide ? undefined : form.service_id,
        governance_domain: form.governance_domain,
        signal_label: isPositive ? undefined : form.signal_label || undefined,
        suggested_signal_label: !isPositive && isOtherSignal ? form.suggested_signal_label.trim() : undefined,
        // Keep legacy category populated for back-compat dashboards.
        category: form.governance_domain,
        // §3 "Separate calculations" relies on signal_type='Positive signal' being set — see
        // pulse.service.ts/trajectory.service.ts/pattern.worker.ts exclusions. severity is
        // omitted for a positive entry; pulses.repo.ts defaults it to 'Unrated' server-side.
        signal_type: isPositive ? 'Positive signal' : undefined,
        severity: isPositive ? undefined : form.severity,
        description: form.description.trim(),
        entry_date: form.entry_date,
        entry_time: form.entry_time,
        // Controlled attribution: send the service-user identifier; the readable name is
        // kept for back-compat displays and resolved server-side from the id.
        service_user_id: isOrgWide ? undefined : (form.service_user_id || undefined),
        related_person: isOrgWide ? undefined : (form.related_person || undefined),
        immediate_action: form.immediate_action || undefined,
      });
      toast.success(isPositive ? 'Positive progress recorded' : 'Signal recorded');
      navigate('/dashboard');
    } catch (err: any) {
      toast.error(err?.message || 'Failed to record signal');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="max-w-2xl mx-auto pt-28 p-6">
        <div className="flex items-center gap-3 mb-2">
          <div className="p-2.5 bg-primary/10 rounded-xl text-primary"><Activity size={22} /></div>
          <div>
            <h1 className="text-2xl font-semibold text-foreground">Record a Signal</h1>
            <p className="text-sm text-muted-foreground">Something that may need attention. Keep it short and factual.</p>
          </div>
        </div>

        <div className="bg-card border border-border rounded-xl p-6 shadow-sm space-y-6 mt-6">
          {/* V3R corrective plan (18 Dec 2026): "what are you recording?" is now a single
              three-way choice at the top — concern, positive progress, or a work confirmation
              against an already-allocated task — instead of completion fields growing inside the
              concern form. Work confirmation never renders a second form here; it hands off to
              the existing task route. */}
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 space-y-4">
            <div>
              <p className="text-sm font-medium text-foreground mb-2">What are you recording?</p>
              <div className="grid grid-cols-3 gap-2">
                {([
                  { value: 'concern', label: 'Concern / observation' },
                  { value: 'positive', label: 'Positive progress' },
                  { value: 'completion', label: 'Work confirmation' },
                ] as const).map(opt => (
                  <button key={opt.value} type="button"
                    onClick={() => { setSearch(''); setForm(prev => ({ ...prev, signal_label: '', suggested_signal_label: '', severity: '' })); setMode(opt.value); }}
                    // Inline style, not Tailwind classes: this codebase's premium-skin.css
                    // force-overrides .bg-card and bg-emerald-*/text-green-* utilities with
                    // !important, which beats a plain inline style on the SAME element whenever
                    // the element also carries the overridden class — .bg-card alone was enough
                    // to blank out the active tab's background (18 Dec 2026 field report: active
                    // tab had no visible fill or label). Dropping bg-card and driving both states
                    // entirely by inline style avoids the class-based override altogether.
                    style={mode === opt.value
                      ? { backgroundColor: 'var(--oc-success-solid)', color: '#fff', borderColor: 'transparent' }
                      : { backgroundColor: 'var(--card)', color: 'var(--foreground)' }}
                    className="px-3 py-2.5 rounded-lg border text-sm transition-all border-emerald-200 hover:border-emerald-400">
                    {opt.label}
                  </button>
                ))}
              </div>
              {mode === 'completion' && (
                <p className="text-xs text-muted-foreground mt-2">Work confirmation opens your existing allocated tasks — it is not a second concern form. Genuine safety or delivery concerns should still be recorded separately via Concern / observation.</p>
              )}
            </div>

            {/* Service */}
            <div>
              <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2"><Layers size={16} /> Service</label>
              <select
                value={form.service_id}
                onChange={e => {
                  const service_id=e.target.value;
                  setDomains([]);setSearch("");
                  setForm(prev=>({...prev,service_id,governance_domain:"",signal_label:"",suggested_signal_label:"",
                    description:"",related_person:"",service_user_id:"",immediate_action:"",severity:""}));
                }}
                className="w-full bg-input-background border border-border rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-primary"
              >
                <option value="" disabled>Select a service…</option>
                {/* Organisation-wide signals (29 Dec 2026 brief): a concern affecting the whole
                    provider, not forced into one service or duplicated across several. Frontline
                    roles stay service-bound -- only roles with a provider-wide remit see it. */}
                {!['TEAM_LEADER', 'SUPPORT_WORKER'].includes((user?.role || '').toUpperCase().replace('-', '_')) && (
                  <option value={ORG_WIDE}>Organisation-wide (All Services)</option>
                )}
                {services.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              {isOrgWide && (
                <p className="text-xs text-muted-foreground mt-1">Select this option when the signal affects the organisation as a whole. It is not a physical service or client record.</p>
              )}
            </div>

            {mode === 'completion' && (
              <button type="button"
                onClick={() => navigate(`/my-actions${form.service_id && !isOrgWide ? `?house_id=${form.service_id}` : ''}`)}
                className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-all">
                <FileText size={16} /> Go to my allocated tasks
              </button>
            )}
          </div>

          {/* V3R corrective plan (18 Dec 2026): one selector, not two. Previously the search box
              and the theme/signal dropdowns were both independently editable at once — a search
              hit and the dropdowns could disagree, and the chosen signal's theme was still a
              freely-editable separate field (the actual root cause of "severity inconsistent
              after selection": changing theme/signal via either route left the old severity
              picked for a different signal in place). Once a signal is chosen (by either route),
              it's shown read-only with its canonical theme; "Change" clears the selection (and
              any stale severity) to search/browse again. */}
          {mode !== 'completion' && <>
          {form.service_id && !isPositive && (
            form.signal_label ? (
              <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-foreground">{selectedSignalMeta?.display_signal || form.signal_label}</p>
                    <p className="text-xs text-muted-foreground">Theme: {selectedDomain?.display_theme || form.governance_domain} (read-only)</p>
                  </div>
                  <button type="button" className="text-xs font-medium text-primary hover:underline shrink-0"
                    onClick={() => setForm(prev => ({ ...prev, signal_label: '', suggested_signal_label: '', severity: '' }))}>
                    Change
                  </button>
                </div>
                {selectedSignalMeta?.escalation === 'IMMEDIATE' && (
                  <div className="mt-2 flex items-start gap-2 text-xs rounded-lg p-2.5 bg-red-500/10 text-red-700 border border-red-500/30">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                    <span>This signal is escalated to the Registered Manager <b>immediately</b> on saving — it does not wait for a pattern to form.</span>
                  </div>
                )}
                {selectedSignalMeta?.escalation === 'CONDITIONAL' && (
                  <div className="mt-2 flex items-start gap-2 text-xs rounded-lg p-2.5 bg-amber-500/10 text-amber-700 border border-amber-500/30">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                    <span>If you mark this <b>High</b> or <b>Critical</b>, it is escalated to the Registered Manager immediately.</span>
                  </div>
                )}
                {isOtherSignal && (
                  <div className="mt-3 rounded-lg border border-primary/20 bg-primary/5 p-3">
                    <label className="block text-sm font-medium text-foreground mb-1">What short option would have fitted?</label>
                    <input
                      value={form.suggested_signal_label}
                      onChange={e => set('suggested_signal_label', e.target.value)}
                      maxLength={120}
                      placeholder="Example: Repeated late night visitors"
                      className="w-full bg-input-background border border-border rounded-lg p-2.5 focus:outline-none focus:ring-2 focus:ring-primary"
                    />
                    <p className="text-xs text-muted-foreground mt-1">This does not create a new signal today. It goes to the periodic library review queue while this record is processed under the selected theme.</p>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <label className="block text-sm font-medium">Find or browse a signal
                  <input type="search" value={search} onChange={e=>setSearch(e.target.value)}
                    placeholder="Search by signal or theme — e.g. late, second carer, medication or supervision"
                    className="mt-1 p-3 rounded-lg border w-full"/>
                </label>
                {search.trim() ? <div className="max-h-52 overflow-auto">
                  {suggestions.map(hit=><button key={JSON.stringify([hit.theme,hit.label])}
                    type="button" className="block text-left w-full p-2 border-b hover:bg-muted"
                    onClick={()=>{
                      setForm(prev=>({...prev,governance_domain:hit.theme,signal_label:hit.label,suggested_signal_label:"",severity:""}));
                      setSearch("");
                    }}>{hit.shown} · {hit.title}</button>)}
                  {!suggestions.length && <p>No active match. Browse by theme below for another concern.</p>}
                </div> : (
                  <div>
                    <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2"><Layers size={16} /> Or browse by theme</label>
                    <select
                      value={form.governance_domain}
                      onChange={e => setForm(prev => ({ ...prev, governance_domain: e.target.value, signal_label: '', suggested_signal_label: '', severity: '' }))}
                      className="w-full bg-input-background border border-border rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-primary"
                    >
                      <option value="" disabled>Select a theme…</option>
                      {pillarGroups.map(pillar => (
                        <optgroup key={pillar} label={pillar}>
                          {groupedByPillar[pillar].map(d => (
                            <option key={d.name} value={d.name}>{d.display_theme || d.name}</option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                    {(selectedDomain?.help_text || selectedDomain?.description) && (
                      <p className="text-xs text-muted-foreground mt-1">{selectedDomain?.help_text || selectedDomain?.description}</p>
                    )}
                    {selectedDomain && selectedDomain.signals.length > 0 && (
                      <div className="mt-3">
                        <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2"><FileText size={16} /> Signal</label>
                        <select
                          value={form.signal_label}
                          onChange={e => setForm(prev => ({ ...prev, signal_label: e.target.value, suggested_signal_label: '', severity: '' }))}
                          className="w-full bg-input-background border border-border rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-primary"
                        >
                          <option value="">Select a signal…</option>
                          {(selectedDomain.signalsMeta && selectedDomain.signalsMeta.length > 0
                            ? selectedDomain.signalsMeta.map(s => ({ value: s.label, label: s.display_signal || s.label }))
                            : selectedDomain.signals.map(s => ({ value: s, label: s }))).map(s => (
                            <option key={s.value} value={s.value}>{s.label}</option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                )}
                {/paint|decorat|appliance|washer|washing machine|furniture|repair/i.test(search) &&
                  <p>Safe routine repair? Update the maintenance job. Record a concern if support or safety is affected. Follow the urgent procedure immediately for danger.</p>}
                {/audit|folder|meeting|supervision/i.test(search) &&
                  <p>Completing allocated work? Use Work confirmation above to update the original action. Record any unresolved concern separately.</p>}
                {lookup(form.governance_domain,form.signal_label)?.[3]==="E" &&
                  <p>Progress only? Use the positive progress switch above. Keep concerns on their usual route.</p>}
              </div>
            )
          )}
          {/* Positive observation: still needs a theme, but has no adverse-signal library to pick
              from. User feedback (18 Dec 2026): "Find or browse a signal" switched between a
              search box (concern mode) and a plain dropdown (positive mode) depending on what you
              were recording — it should always be a search. Reuses the same search-then-browse
              pattern as concern mode, matching theme names only (there is no signal list here). */}
          {isPositive && (
            <div className="space-y-2">
              <label className="block text-sm font-medium">Find or browse a theme
                <input type="search" value={search} onChange={e=>setSearch(e.target.value)}
                  placeholder="Search by theme — e.g. medication, staffing, environment"
                  className="mt-1 p-3 rounded-lg border w-full"/>
              </label>
              {search.trim() ? <div className="max-h-52 overflow-auto">
                {domains.filter(d => matches(search, d.name, '', d.display_theme || '')).map(d =>
                  <button key={d.name} type="button" className="block text-left w-full p-2 border-b hover:bg-muted"
                    onClick={() => { setForm(prev => ({ ...prev, governance_domain: d.name, signal_label: '', suggested_signal_label: '' })); setSearch(''); }}>
                    {d.display_theme || d.name}
                  </button>)}
                {!domains.some(d => matches(search, d.name, '', d.display_theme || '')) && <p>No matching theme. Browse by theme below.</p>}
              </div> : (
                <div>
                  <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2"><Layers size={16} /> Or browse by theme</label>
                  <select
                    value={form.governance_domain}
                    onChange={e => setForm(prev => ({ ...prev, governance_domain: e.target.value, signal_label: '', suggested_signal_label: '' }))}
                    className="w-full bg-input-background border border-border rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-primary"
                  >
                    <option value="" disabled>Select a theme…</option>
                    {pillarGroups.map(pillar => (
                      <optgroup key={pillar} label={pillar}>
                        {groupedByPillar[pillar].map(d => (
                          <option key={d.name} value={d.name}>{d.display_theme || d.name}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  {(selectedDomain?.help_text || selectedDomain?.description) && (
                    <p className="text-xs text-muted-foreground mt-1">{selectedDomain?.help_text || selectedDomain?.description}</p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Severity — not shown for a positive observation (§3: "Do not require staff to
              invent a risk severity for a purely positive observation"). */}
          {!isPositive && (
          <div>
            <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2"><AlertTriangle size={16} /> Severity</label>
            <div className="grid grid-cols-4 gap-2">
              {SEVERITIES.map(s => (
                <button
                  key={s.value}
                  type="button"
                  data-active={form.severity === s.value}
                  onClick={() => set('severity', s.value)}
                  className={`px-3 py-2.5 rounded-lg border text-sm transition-all data-[active=true]:text-white data-[active=true]:border-transparent ${s.tone} ${form.severity === s.value ? '' : 'bg-card border-border hover:border-primary/50'}`}
                >
                  {s.value}
                </button>
              ))}
            </div>
          </div>
          )}

          {/* Description */}
          <div>
            <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2"><FileText size={16} /> {isPositive ? 'What positive change was observed?' : 'What happened?'}</label>
            <textarea
              value={form.description}
              onChange={e => set('description', e.target.value)}
              spellCheck
              maxLength={200}
              placeholder={isPositive ? 'A short factual description of the progress observed (2–3 lines)…' : 'A short governance observation (2–3 lines), factual only…'}
              className="w-full h-28 bg-input-background border border-border rounded-lg p-3 resize-none focus:outline-none focus:ring-2 focus:ring-primary"
            />
            <p className="text-xs text-muted-foreground mt-1">{form.description.length}/200 · minimum 10 — a signal is a short governance observation, not a care note</p>
          </div>

          {/* Date / Time */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2"><Calendar size={16} /> Date</label>
              <input type="date" value={form.entry_date} onChange={e => set('entry_date', e.target.value)}
                className="w-full bg-input-background border border-border rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
            <div>
              <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2"><Clock size={16} /> Time</label>
              <input type="time" value={form.entry_time} onChange={e => set('entry_time', e.target.value)}
                className="w-full bg-input-background border border-border rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
          </div>

          {/* Client — controlled service-user selection (stores the person's identifier, not a
              typed name) so signals are reliably attributable and searchable over time. An
              organisation-wide signal is not a physical service or client record, so this does
              not apply (29 Dec 2026 brief). */}
          {!isOrgWide && (
            <div>
              <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2"><User size={16} /> Person <span className="text-muted-foreground font-normal">(optional)</span></label>
              <select
                value={form.service_user_id}
                onChange={e => {
                  const id = e.target.value;
                  const su = serviceUsers.find((u: any) => String(u.id) === id);
                  setForm(prev => ({ ...prev, service_user_id: id, related_person: su?.display_name || '' }));
                }}
                disabled={!form.service_id}
                className="w-full bg-input-background border border-border rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60"
              >
                <option value="">{form.service_id ? '— Not about a specific person —' : 'Select a service first'}</option>
                {serviceUsers.map((u: any, i: number) => <option key={`${u.id || i}`} value={u.id}>{u.display_name}</option>)}
              </select>
            </div>
          )}

          {/* Immediate action — compulsory for an adverse signal; optional follow-up context for
              a positive observation, since there is nothing to "act on". */}
          <div>
            <label className="flex items-center gap-2 text-sm font-medium text-foreground mb-2">
              <FileText size={16} /> {isPositive ? 'Follow-up or support continuing' : 'Immediate action taken'}
              {!isPositive && <span className="text-destructive font-normal">*</span>}
              {isPositive && <span className="text-muted-foreground font-normal">(optional)</span>}
            </label>
            <textarea
              value={form.immediate_action}
              onChange={e => set('immediate_action', e.target.value)}
              spellCheck
              placeholder={isPositive ? 'Any follow-up or continued support relevant to this progress — optional.' : 'What was done at the time? If nothing, say so and who it was escalated to.'}
              className="w-full h-20 bg-input-background border border-border rounded-lg p-3 resize-none focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          <div className="flex justify-end pt-2">
            <button
              onClick={handleSubmit}
              disabled={!isValid || isSubmitting}
              className="flex items-center gap-2 px-6 py-3 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-all"
            >
              {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save size={18} />}
              {isSubmitting ? 'Recording…' : (isPositive ? 'Record Progress' : 'Record Signal')}
            </button>
          </div>
          </>}
        </div>
      </div>
    </div>
  );
}

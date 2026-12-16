import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { apiClient } from "@/services/api";
import { useGovernanceRefresh } from "@/hooks/useGovernanceRefresh";

type Risk = { id: string; severity: string | null; domain: string | null; direction: string };
type Service = { id: string; name: string; risks: Risk[] };
type Observation = { date: string; capturedAt: string | null; services: Service[] | null };
const directions = ["Deteriorating", "Stable", "Improving", "Insufficient evidence", "All active"];
const colors = ["#2563eb", "#d97706", "#059669", "#dc2626", "#7c3aed", "#0891b2", "#be185d"];
const normalize = (severity: string | null) => {
  const s = (severity || "Unspecified").toLowerCase();
  return s === "medium" ? "moderate" : s;
};

export function CrossServiceRiskTrajectory() {
  const navigate = useNavigate();
  const [days, setDays] = useState(30);
  const [observations, setObservations] = useState<Observation[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [direction, setDirection] = useState("Deteriorating");
  const [severity, setSeverity] = useState("all");
  const [domain, setDomain] = useState("all");
  const [selectedDate, setSelectedDate] = useState("");
  const [selectedService, setSelectedService] = useState("");
  // One monotonic request generation: stale responses cannot replace a newly selected range.
  const [refresh, setRefresh] = useState(0);
  useGovernanceRefresh(() => setRefresh(n => n + 1));
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    apiClient.get<{ observations: Observation[] }>("/analytics/cross-service-risk-trajectory", { params: { days: String(days) } })
      .then(res => {
        if (cancelled) return;
        if (!Array.isArray(res.data?.observations)) throw new Error("Invalid trajectory response");
        setObservations(res.data.observations);
      })
      .catch(() => { if (!cancelled) { setError(true); setObservations([]); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [days, refresh]);

  const services = useMemo(() => {
    const byId = new Map<string, string>();
    for (const o of observations) for (const s of o.services || []) byId.set(s.id, s.name);
    return [...byId].map(([id, name]) => ({ id, name })).sort((a,b) => a.name.localeCompare(b.name));
  }, [observations]);
  const domains = [...new Set(observations.flatMap(o => (o.services || []).flatMap(s => s.risks.map(r => r.domain || "Unspecified"))))].sort();
  const matches = (r: Risk) => (direction === "All active" || r.direction === direction)
    && (severity === "all" || normalize(r.severity) === severity)
    && (domain === "all" || (r.domain || "Unspecified") === domain);
  const observed = observations.filter(o => o.services !== null);
  const series = observations.map(o => {
    const result: Record<string, string | number | null> = { date: o.date };
    for (const s of services) {
      const entry = o.services?.find(v => v.id === s.id);
      result[s.id] = entry ? entry.risks.filter(matches).length : null;
    }
    return result;
  });
  const date = observed.find(o => o.date === selectedDate) || observed[observed.length - 1];
  const service = date?.services?.find(s => s.id === selectedService) || date?.services?.[0];
  const matched = service?.risks.filter(matches) || [];
  return <div className="bg-card border border-border shadow-sm rounded-lg p-6 min-w-0">
    <h2 className="text-xl mb-1 text-foreground">Cross-Service Risk Trajectory</h2>
    <p className="text-xs text-muted-foreground mb-4">Recorded active risks by canonical direction, at each successful daily capture. Counts are not risk scores; a fall can reflect closure or reclassification, not proven improvement.</p>
    <div className="flex flex-wrap gap-3 mb-4 text-sm">
      <label>Period <select aria-label="Trajectory period" className="border rounded bg-background p-1" value={days} onChange={e => {setObservations([]);setDays(Number(e.target.value));}}>{[30,60,90].map(d => <option key={d} value={d}>{d} days</option>)}</select></label>
      <label>Direction <select className="border rounded bg-background p-1" value={direction} onChange={e => setDirection(e.target.value)}>{directions.map(d => <option key={d}>{d}</option>)}</select></label>
      <label>Severity <select className="border rounded bg-background p-1" value={severity} onChange={e => setSeverity(e.target.value)}>{["all","critical","high","moderate","low","unspecified"].map(d => <option key={d} value={d}>{d}</option>)}</select></label>
      <label>Category <select className="border rounded bg-background p-1 max-w-48" value={domain} onChange={e => setDomain(e.target.value)}><option value="all">All categories</option>{domains.map(d => <option key={d}>{d}</option>)}</select></label>
    </div>
    {error ? <p role="alert" className="text-sm">Risk trajectory history unavailable. <button className="underline" onClick={() => setRefresh(n=>n+1)}>Retry</button></p>
      : loading && !observed.length ? <p>Loading risk trajectory…</p>
      : !observed.length ? <p className="text-sm text-muted-foreground">No verified captures yet. History starts after deployment; earlier dates will not be backfilled.</p>
      : <>
        <ResponsiveContainer width="100%" height={300}>
          <LineChart data={series}>
            <CartesianGrid strokeDasharray="3 3" vertical={false}/>
            <XAxis dataKey="date" tickFormatter={d => d.slice(5)} minTickGap={24} fontSize={11}/>
            <YAxis allowDecimals={false} fontSize={11}/>
            <Tooltip labelFormatter={d => String(d)}/>
            <Legend/>
            {services.map((s,i) => <Line key={s.id} dataKey={s.id} name={s.name} type="linear" connectNulls={false} stroke={colors[i%colors.length]} strokeWidth={2} dot={{r:2}}/>)}
          </LineChart>
        </ResponsiveContainer>
        <p className="text-xs text-muted-foreground my-2">{observed.length} of {days} days captured. Missing captures and services not present at capture are gaps. Strategic and unallocated active risks are shown separately, not duplicated across services. Select “Insufficient evidence” to see risks without enough direction evidence.</p>
        {observed.length === 1 && <p className="text-xs text-muted-foreground">Only one observation: direction over time cannot yet be inferred.</p>}
        <div className="border-t pt-3">
          <h3 className="font-medium text-sm">Underlying recorded risks</h3>
          <div className="flex flex-wrap gap-2 my-2 text-sm">
            <label>Date <select className="border rounded bg-background p-1" value={date?.date || ""} onChange={e=>setSelectedDate(e.target.value)}>{observed.map(o=><option key={o.date}>{o.date}</option>)}</select></label>
            <label>Service <select className="border rounded bg-background p-1" value={service?.id || ""} onChange={e=>setSelectedService(e.target.value)}>{date?.services?.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
          </div>
          <p className="text-xs text-muted-foreground">{matched.length} matching active risks at capture. {service?.risks.filter(r=>r.direction==="Insufficient evidence").length || 0} had insufficient direction evidence (all severities/categories). Links open current records, not reconstructed historical detail.</p>
          <div className="max-h-40 overflow-auto mt-2 space-y-1">
            {matched.map((r,i)=><button key={r.id} onClick={()=>navigate("/risk-register/"+r.id)} className="block text-sm text-primary hover:underline text-left">Risk {i+1} · {r.domain || "Unspecified"} · {r.severity || "Unspecified"} · {r.direction} ↗</button>)}
          </div>
        </div>
      </>}
  </div>;
}

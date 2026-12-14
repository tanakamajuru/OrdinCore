import { useEffect, useMemo, useState } from "react";
import { Download, Plus, RefreshCw, AlertTriangle, UserPlus, X } from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { RoleBasedNavigation } from "./RoleBasedNavigation";

/**
 * Pilot feedback inbox (SUPER_ADMIN, 5 Dec 2026 brief §6): set up a pilot and its participants,
 * then read the answers — response rate per role per week, core questions C1–C4 week by week,
 * serious faults ("Error or crash" / "Information wrong or missing") at the top, and CSV export
 * for the end-of-pilot report.
 */
const ROLES = ["TEAM_LEADER", "REGISTERED_MANAGER", "DIRECTOR", "RESPONSIBLE_INDIVIDUAL"];
const roleLabel = (r: string) => String(r || "").replace(/_/g, " ").toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
const CORE: { id: string; label: string }[] = [
  { id: "core_ease", label: "C1 Ease" },
  { id: "core_double_recording", label: "C2 Double recording" },
  { id: "core_time", label: "C3 Time vs old way" },
  { id: "core_problems", label: "C4 Problems" },
];
const unwrap = (r: any) => r?.data ?? null;
const fmtDate = (v?: string) => (v ? new Date(v).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "");

export function PilotFeedbackInbox() {
  const [programmes, setProgrammes] = useState<any[]>([]);
  const [companies, setCompanies] = useState<any[]>([]);
  const [pid, setPid] = useState("");
  const [role, setRole] = useState("");
  const [week, setWeek] = useState("");
  const [inbox, setInbox] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({ company_id: "", name: "Pilot", start_date: "", weeks: "6" });
  const [people, setPeople] = useState<{ participants: any[]; candidates: any[] } | null>(null);
  const [pick, setPick] = useState<string[]>([]);

  const loadProgrammes = async () => {
    try {
      const list = unwrap(await apiClient.get("/pilot-feedback/programmes"));
      const arr = Array.isArray(list) ? list : [];
      setProgrammes(arr);
      if (!pid && arr[0]) setPid(arr[0].id);
    } catch (e: any) { toast.error(e?.message || "Failed to load pilots"); }
  };
  const loadInbox = async () => {
    if (!pid) { setInbox(null); return; }
    setLoading(true);
    try {
      const params: Record<string, string> = { programme_id: pid };
      if (role) params.role = role;
      if (week) params.week = week;
      setInbox(unwrap(await apiClient.get("/pilot-feedback/inbox", { params })));
    } catch (e: any) { toast.error(e?.message || "Failed to load the inbox"); setInbox(null); }
    finally { setLoading(false); }
  };
  const loadPeople = async () => {
    if (!pid) { setPeople(null); return; }
    try {
      const d = unwrap(await apiClient.get(`/pilot-feedback/programmes/${pid}/participants`));
      setPeople({ participants: Array.isArray(d?.participants) ? d.participants : [], candidates: Array.isArray(d?.candidates) ? d.candidates : [] });
    } catch { setPeople(null); }
  };

  useEffect(() => {
    loadProgrammes();
    apiClient.getCompanies().then((r: any) => setCompanies(Array.isArray(r?.data) ? r.data : [])).catch(() => setCompanies([]));
  }, []);
  useEffect(() => { loadInbox(); }, [pid, role, week]);
  useEffect(() => { loadPeople(); setPick([]); }, [pid]);

  const programme = inbox?.programme || programmes.find(p => p.id === pid);
  const weeks = Number(programme?.weeks || 6);

  const createProgramme = async () => {
    try {
      const created = unwrap(await apiClient.post("/pilot-feedback/programmes", { ...form, weeks: Number(form.weeks) }));
      toast.success("Pilot created — now add participants.");
      setShowCreate(false);
      await loadProgrammes();
      if (created?.id) setPid(created.id);
    } catch (e: any) { toast.error(e?.message || "Failed to create pilot"); }
  };
  const setActive = async (active: boolean) => {
    if (!pid) return;
    try { await apiClient.patch(`/pilot-feedback/programmes/${pid}`, { active }); toast.success(active ? "Pilot reactivated" : "Pilot ended"); loadProgrammes(); loadInbox(); }
    catch (e: any) { toast.error(e?.message || "Failed to update pilot"); }
  };
  const addPeople = async () => {
    if (!pick.length) return;
    try { await apiClient.post(`/pilot-feedback/programmes/${pid}/participants`, { user_ids: pick }); setPick([]); loadPeople(); loadInbox(); toast.success("Participants added"); }
    catch (e: any) { toast.error(e?.message || "Failed to add participants"); }
  };
  const removePerson = async (userId: string) => {
    try { await apiClient.delete(`/pilot-feedback/programmes/${pid}/participants/${userId}`); loadPeople(); loadInbox(); }
    catch (e: any) { toast.error(e?.message || "Failed to remove participant"); }
  };

  // C1–C4 week by week: count of each answer per week (for the filtered role, or all roles).
  const coreTrend = useMemo(() => {
    const out: Record<string, Record<number, Record<string, number>>> = {};
    for (const r of inbox?.responses || []) {
      for (const c of CORE) {
        const v = r.answers?.[c.id];
        if (v == null) continue;
        const list = Array.isArray(v) ? v : [v];
        out[c.id] ??= {};
        out[c.id][r.pilot_week] ??= {};
        for (const a of list) out[c.id][r.pilot_week][a] = (out[c.id][r.pilot_week][a] || 0) + 1;
      }
    }
    return out;
  }, [inbox]);

  const exportCsv = () => {
    const rows: any[] = inbox?.responses || [];
    if (!rows.length) { toast.info("No responses to export."); return; }
    const keys = Array.from(new Set(rows.flatMap(r => Object.keys(r.answers || {})))).sort((a, b) => {
      const rank = (k: string) => (k.startsWith("core_") ? 0 : k.startsWith("closing") ? 2 : 1);
      return rank(a) - rank(b) || a.localeCompare(b);
    });
    const esc = (v: unknown) => {
      let t = Array.isArray(v) ? v.join("; ") : v == null ? "" : String(v);
      if (/^[=+\-@]/.test(t)) t = `'${t}`;
      return `"${t.replace(/"/g, '""')}"`;
    };
    const header = ["Week", "Role", "Name", "Email", "Submitted", "Serious fault", ...keys];
    const lines = rows.map(r => [r.pilot_week, roleLabel(r.role), r.name, r.email, new Date(r.submitted_at).toISOString(), r.flagged ? "Yes" : "", ...keys.map(k => r.answers?.[k])]);
    const csv = String.fromCharCode(0xFEFF) + [header, ...lines].map(l => l.map(esc).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url; a.download = `pilot-feedback-${(programme?.company_name || "pilot").replace(/\W+/g, "-")}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  };

  const flagged = (inbox?.responses || []).filter((r: any) => r.flagged);

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="p-6 pt-20 max-w-[1400px] mx-auto space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-foreground">Pilot feedback</h1>
            <p className="text-sm text-muted-foreground">Weekly 3-minute surveys: response rate, core questions C1–C4 week by week, and reported problems.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => setShowCreate(s => !s)} className="px-3 py-2 rounded-lg border border-border text-sm inline-flex items-center gap-1"><Plus className="w-4 h-4" />New pilot</button>
            <button onClick={() => { loadProgrammes(); loadInbox(); loadPeople(); }} className="px-3 py-2 rounded-lg border border-border text-sm inline-flex items-center gap-1"><RefreshCw className="w-4 h-4" />Refresh</button>
            <button onClick={exportCsv} className="px-3 py-2 rounded-lg bg-primary text-primary-foreground text-sm inline-flex items-center gap-1"><Download className="w-4 h-4" />Export CSV</button>
          </div>
        </div>

        {showCreate && (
          <div className="rounded-lg border border-border bg-card p-4 grid grid-cols-1 md:grid-cols-5 gap-3 items-end">
            <label className="text-xs text-muted-foreground md:col-span-2">Company
              <select value={form.company_id} onChange={e => setForm(f => ({ ...f, company_id: e.target.value }))} className="mt-1 w-full p-2 border border-border rounded bg-background text-sm text-foreground">
                <option value="">Choose…</option>
                {companies.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
            <label className="text-xs text-muted-foreground">Name<input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="mt-1 w-full p-2 border border-border rounded bg-background text-sm text-foreground" /></label>
            <label className="text-xs text-muted-foreground">Start date (week 1)<input type="date" value={form.start_date} onChange={e => setForm(f => ({ ...f, start_date: e.target.value }))} className="mt-1 w-full p-2 border border-border rounded bg-background text-sm text-foreground" /></label>
            <div className="flex gap-2">
              <label className="text-xs text-muted-foreground flex-1">Weeks<input type="number" min={1} max={52} value={form.weeks} onChange={e => setForm(f => ({ ...f, weeks: e.target.value }))} className="mt-1 w-full p-2 border border-border rounded bg-background text-sm text-foreground" /></label>
              <button onClick={createProgramme} disabled={!form.company_id || !form.start_date} className="self-end px-3 py-2 rounded bg-primary text-primary-foreground text-sm disabled:opacity-50">Create</button>
            </div>
            <p className="md:col-span-5 text-xs text-muted-foreground">Responses are deleted automatically 12 months after the pilot's last week. Note the pilot survey in your privacy notice.</p>
          </div>
        )}

        <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-end gap-3">
          <label className="text-xs text-muted-foreground">Pilot
            <select value={pid} onChange={e => setPid(e.target.value)} className="mt-1 block p-2 border border-border rounded bg-background text-sm text-foreground min-w-[260px]">
              {programmes.length === 0 && <option value="">No pilots yet</option>}
              {programmes.map(p => <option key={p.id} value={p.id}>{p.company_name} · {p.name} · from {fmtDate(p.start_date)}{p.active ? (p.current_week ? ` · week ${p.current_week}` : "") : " · ended"}</option>)}
            </select>
          </label>
          <label className="text-xs text-muted-foreground">Role
            <select value={role} onChange={e => setRole(e.target.value)} className="mt-1 block p-2 border border-border rounded bg-background text-sm text-foreground">
              <option value="">All roles</option>
              {ROLES.map(r => <option key={r} value={r}>{roleLabel(r)}</option>)}
            </select>
          </label>
          <label className="text-xs text-muted-foreground">Week
            <select value={week} onChange={e => setWeek(e.target.value)} className="mt-1 block p-2 border border-border rounded bg-background text-sm text-foreground">
              <option value="">All weeks</option>
              {Array.from({ length: weeks }, (_, n) => n + 1).map(n => <option key={n} value={n}>Week {n}</option>)}
            </select>
          </label>
          {programme && (
            <button onClick={() => setActive(!programme.active)} className="ml-auto px-3 py-2 rounded-lg border border-border text-sm">{programme.active ? "End pilot" : "Reactivate pilot"}</button>
          )}
        </div>

        {loading && <div className="flex justify-center py-10"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" /></div>}

        {pid && people && (
          <div className="rounded-lg border border-border bg-card p-4">
            <h2 className="font-semibold mb-2">Participants ({people.participants.length})</h2>
            <div className="flex flex-wrap gap-2 mb-3">
              {people.participants.map(p => (
                <span key={p.user_id} className="inline-flex items-center gap-1 rounded-full bg-muted px-3 py-1 text-xs">
                  {p.name || p.email} · {roleLabel(p.role)}
                  <button onClick={() => removePerson(p.user_id)} aria-label="Remove" className="hover:text-danger"><X className="w-3 h-3" /></button>
                </span>
              ))}
              {people.participants.length === 0 && <span className="text-sm text-muted-foreground">Nobody yet — only participants see the survey.</span>}
            </div>
            {people.candidates.some(c => !c.added) && (
              <div className="flex flex-wrap items-end gap-2">
                <select multiple value={pick} onChange={e => setPick(Array.from(e.target.selectedOptions).map(o => o.value))} className="p-2 border border-border rounded bg-background text-sm min-w-[320px] h-28">
                  {people.candidates.filter(c => !c.added).map(c => <option key={c.id} value={c.id}>{c.name || c.email} — {roleLabel(c.role)}</option>)}
                </select>
                <button onClick={addPeople} disabled={!pick.length} className="px-3 py-2 rounded bg-primary text-primary-foreground text-sm inline-flex items-center gap-1 disabled:opacity-50"><UserPlus className="w-4 h-4" />Add selected</button>
              </div>
            )}
          </div>
        )}

        {inbox && (
          <>
            {flagged.length > 0 && (
              <div className="rounded-lg border border-danger-border bg-danger-soft p-4">
                <h2 className="font-semibold text-danger flex items-center gap-2"><AlertTriangle className="w-5 h-5" />Serious faults reported ({flagged.length})</h2>
                <ul className="mt-2 space-y-1 text-sm text-danger">
                  {flagged.map((r: any) => (
                    <li key={r.id}>Week {r.pilot_week} · {roleLabel(r.role)} · {r.name || r.email}: {(r.answers?.core_problems || []).join(", ")}{r.answers?.core_problems__followup ? ` — screen: ${r.answers.core_problems__followup}` : ""}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="rounded-lg border border-border bg-card p-4 overflow-x-auto">
              <h2 className="font-semibold mb-2">Response rate by role and week</h2>
              <table className="w-full text-sm">
                <thead><tr className="text-left text-muted-foreground"><th className="py-1 pr-3">Role</th>{Array.from({ length: weeks }, (_, n) => <th key={n} className="py-1 px-2">Wk {n + 1}</th>)}</tr></thead>
                <tbody>
                  {ROLES.filter(r => !role || r === role).map(r => (
                    <tr key={r} className="border-t border-border">
                      <td className="py-1.5 pr-3">{roleLabel(r)}</td>
                      {Array.from({ length: weeks }, (_, n) => {
                        const cell = (inbox.participation || []).find((p: any) => p.role === r && Number(p.pilot_week) === n + 1);
                        const pct = cell?.participants ? Math.round((cell.submitted / cell.participants) * 100) : null;
                        return <td key={n} className={`py-1.5 px-2 ${pct != null && pct < 80 ? "text-warning-ink" : ""}`} title={cell ? `${cell.shown} shown · ${cell.remind_later} remind-later taps` : ""}>
                          {cell?.participants ? `${cell.submitted}/${cell.participants} (${pct}%)` : "—"}
                        </td>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-xs text-muted-foreground mt-2">Launch bar: 80% or more of pilot users each week. Hover a cell for shown / remind-later counts.</p>
              {week && (inbox.not_submitted || []).length > 0 && (
                <p className="text-xs text-muted-foreground mt-2">Not yet submitted for week {week}: {(inbox.not_submitted as any[]).map(n => `${n.name || "Unnamed"} (${roleLabel(n.role)})`).join(", ")}</p>
              )}
            </div>

            <div className="rounded-lg border border-border bg-card p-4 overflow-x-auto">
              <h2 className="font-semibold mb-2">Core questions week by week</h2>
              {CORE.map(c => (
                <div key={c.id} className="mb-3">
                  <div className="text-sm font-medium">{c.label}</div>
                  <div className="flex flex-wrap gap-3 mt-1">
                    {Array.from({ length: weeks }, (_, n) => {
                      const counts = coreTrend[c.id]?.[n + 1] || {};
                      const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
                      return (
                        <div key={n} className="rounded border border-border p-2 text-xs min-w-[150px]">
                          <div className="font-semibold mb-1">Week {n + 1}</div>
                          {entries.length ? entries.map(([a, k]) => <div key={a} className="flex justify-between gap-2"><span>{a}</span><span className="text-muted-foreground">{k}</span></div>) : <span className="text-muted-foreground">No answers</span>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            <div className="rounded-lg border border-border bg-card p-4">
              <h2 className="font-semibold mb-2">Responses ({(inbox.responses || []).length})</h2>
              <div className="space-y-2">
                {(inbox.responses || []).map((r: any) => (
                  <details key={r.id} className={`rounded-lg border p-3 ${r.flagged ? "border-danger-border bg-danger-soft/50" : "border-border"}`}>
                    <summary className="cursor-pointer text-sm">Week {r.pilot_week} · {roleLabel(r.role)} · {r.name || r.email} · {fmtDate(r.submitted_at)}{r.flagged ? " · serious fault" : ""}</summary>
                    <dl className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1 text-xs">
                      {Object.entries(r.answers || {}).map(([k, v]) => (
                        <div key={k} className="flex gap-2"><dt className="text-muted-foreground min-w-[180px]">{k}</dt><dd className="text-foreground">{Array.isArray(v) ? v.join(", ") : String(v)}</dd></div>
                      ))}
                    </dl>
                  </details>
                ))}
                {(inbox.responses || []).length === 0 && <p className="text-sm text-muted-foreground">No responses for this filter yet.</p>}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default PilotFeedbackInbox;

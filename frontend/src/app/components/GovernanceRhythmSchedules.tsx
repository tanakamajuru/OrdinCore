import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { ArrowLeft, Pause, Play, Plus, UserCog } from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { Button } from "./ui/button";
import { Card, CardContent } from "./ui/card";

// Governance Rhythm brief (30 Dec 2026): the RM/Director-facing screen to create and manage
// recurring governance schedules (routine supervision, team meetings, appraisals, file/
// medication/safety audits). Without this, a schedule could only be created via the raw API.

const ORG_WIDE = "__ORG_WIDE__";

const ACTIVITY_TYPES = [
  { value: "supervision", label: "Staff supervision" },
  { value: "team_meeting", label: "Team meeting" },
  { value: "appraisal", label: "Appraisal" },
  { value: "file_audit", label: "File audit" },
  { value: "medication_audit", label: "Medication audit" },
  { value: "safety_audit", label: "Safety audit" },
];

const RECURRENCE_UNITS = [
  { value: "days", label: "Days" },
  { value: "weeks", label: "Weeks" },
  { value: "months", label: "Months" },
  { value: "quarters", label: "Quarters" },
];
const recurrenceLabel = (unit: string, interval: number) => {
  const plural = (n: number, s: string) => `${n} ${s}${n === 1 ? "" : "s"}`;
  if (unit === "quarters") return `every ${plural(interval, "quarter")}`;
  return `every ${plural(interval, unit === "days" ? "day" : unit.replace(/s$/, ""))}`;
};

type Schedule = {
  id: string; activity_type: string; scope_type: string; house_id: string; subject_user_id: string | null;
  title: string; frequency_days: number | null; recurrence_unit: string; recurrence_interval: number;
  owner_user_id: string; start_date: string; active: boolean; paused_reason?: string | null;
  house_name?: string; subject_name?: string; owner_name?: string; next_occurrence_date?: string;
};

type Mode = "dashboard" | "create" | "detail" | "reporting";

export function GovernanceRhythmSchedules() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [mode, setMode] = useState<Mode>(searchParams.get("create") ? "create" : "dashboard");
  const [selectedSchedule, setSelectedSchedule] = useState<Schedule | null>(null);
  const [allOccurrences, setAllOccurrences] = useState<any[] | null>(null);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [houses, setHouses] = useState<any[]>([]);
  const [staff, setStaff] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);

  const [activityType, setActivityType] = useState("supervision");
  const [scopeType, setScopeType] = useState<"person" | "service">("person");
  const [houseId, setHouseId] = useState("");
  const [subjectUserId, setSubjectUserId] = useState("");
  const [title, setTitle] = useState("");
  const [recurrenceUnit, setRecurrenceUnit] = useState<"days" | "weeks" | "months" | "quarters">("days");
  const [recurrenceInterval, setRecurrenceInterval] = useState(28);
  const [ownerUserId, setOwnerUserId] = useState("");
  const [startDate, setStartDate] = useState(new Date().toISOString().slice(0, 10));
  const [transferTarget, setTransferTarget] = useState<Record<string, string>>({});
  const [bulkSubjects, setBulkSubjects] = useState<string[]>([]);

  const monthStart = new Date(); monthStart.setDate(1);
  const [reportHouseId, setReportHouseId] = useState("");
  const [reportActivityType, setReportActivityType] = useState("");
  const [reportOutcome, setReportOutcome] = useState("");
  const [periodStart, setPeriodStart] = useState(monthStart.toISOString().slice(0, 10));
  const [periodEnd, setPeriodEnd] = useState(new Date().toISOString().slice(0, 10));
  const [report, setReport] = useState<any>(null);
  const [reportLoading, setReportLoading] = useState(false);

  // G07: a dedicated read-only history view -- every occurrence (not a period-bound summary),
  // with its evidence and follow-ups, newest first.
  const [historyScheduleId, setHistoryScheduleId] = useState("");
  const [historyHouseId, setHistoryHouseId] = useState("");
  const [historyActivityType, setHistoryActivityType] = useState("");
  const [historyOutcome, setHistoryOutcome] = useState("");
  const [history, setHistory] = useState<any[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);

  const runHistory = async () => {
    setHistoryLoading(true);
    try {
      const params: Record<string, string> = {};
      if (historyScheduleId) params.schedule_id = historyScheduleId;
      if (historyHouseId) params.house_id = historyHouseId;
      if (historyActivityType) params.activity_type = historyActivityType;
      if (historyOutcome) params.outcome = historyOutcome;
      const res: any = await apiClient.get("/governance-rhythm/occurrences", { params });
      setHistory((res?.data?.occurrences ?? res?.occurrences) || []);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Unable to load occurrence history.");
    } finally {
      setHistoryLoading(false);
    }
  };

  const runReport = async () => {
    if (!periodStart || !periodEnd) return toast.error("Choose a start and end date.");
    setReportLoading(true);
    try {
      // G16: activity-type and outcome filters, alongside period/service, with a clear as-of date
      // shown once the report returns (never a silent live recalculation).
      const params: Record<string, string> = { period_start: periodStart, period_end: periodEnd };
      if (reportHouseId) params.house_id = reportHouseId;
      if (reportActivityType) params.activity_type = reportActivityType;
      if (reportOutcome) params.outcome = reportOutcome;
      const res: any = await apiClient.get("/governance-rhythm/reporting", { params });
      setReport(res?.data ?? res);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Unable to load the report for this period.");
    } finally {
      setReportLoading(false);
    }
  };

  const [loadFailed, setLoadFailed] = useState(false);

  const load = async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const [hRes, sRes, gRes, oRes]: any[] = await Promise.all([
        apiClient.get("/houses?limit=200"),
        apiClient.get("/users/directory"),
        apiClient.get("/governance-rhythm/schedules"),
        apiClient.get("/governance-rhythm/occurrences"),
      ]);
      setHouses(hRes?.data?.data ?? hRes?.data ?? []);
      setStaff(sRes?.data?.data ?? sRes?.data ?? []);
      setSchedules(gRes?.data?.schedules ?? gRes?.schedules ?? []);
      setAllOccurrences((oRes?.data?.occurrences ?? oRes?.occurrences) || []);
    } catch {
      setLoadFailed(true);
    }
    setLoading(false);
  };
  useEffect(() => { load(); }, []);

  // 02/MANAGE: tiles computed from real schedules/occurrences, not illustrative figures.
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const weekAhead = new Date(today); weekAhead.setDate(weekAhead.getDate() + 7);
  const activeScheduleCount = schedules.filter(s => s.active).length;
  const outstandingOccurrences = (allOccurrences || []).filter(o => o.status !== "Completed");
  const dueThisWeekCount = outstandingOccurrences.filter(o => {
    const d = new Date(o.due_date);
    return d >= today && d < weekAhead;
  }).length;
  const overdueCount = outstandingOccurrences.filter(o => new Date(o.due_date) < today).length;

  const openSchedule = (s: Schedule) => {
    setSelectedSchedule(s);
    setHistoryScheduleId(s.id);
    setMode("detail");
  };
  useEffect(() => {
    if (mode === "detail" && historyScheduleId) runHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, historyScheduleId]);
  useEffect(() => {
    if (["supervision", "appraisal"].includes(activityType) && scopeType === "service") setScopeType("person");
  }, [activityType]);

  const createSchedule = async () => {
    if (!title.trim()) return toast.error("Give this schedule a title.");
    if (!houseId) return toast.error("Choose a service.");
    if (scopeType === "person" && !subjectUserId) return toast.error("Choose a subject for a person-scoped schedule.");
    if (!ownerUserId) return toast.error("Choose who owns this schedule's occurrences.");
    if (!recurrenceInterval || recurrenceInterval <= 0) return toast.error("Recurrence interval must be a positive number.");

    setCreating(true);
    try {
      await apiClient.post("/governance-rhythm/schedules", {
        activity_type: activityType, scope_type: scopeType, house_id: houseId === ORG_WIDE ? null : houseId,
        subject_user_id: scopeType === "person" ? subjectUserId : null,
        title: title.trim(), recurrence_unit: recurrenceUnit, recurrence_interval: Number(recurrenceInterval),
        owner_user_id: ownerUserId, start_date: startDate,
      });
      setTitle(""); setSubjectUserId("");
      toast.success("Schedule created. It will generate its first occurrence on the next daily sweep.");
      await load();
      backToDashboard();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Unable to create this schedule.");
    } finally {
      setCreating(false);
    }
  };

  const bulkCreate = async () => {
    if (!title.trim()) return toast.error("Give these schedules a title.");
    if (!houseId) return toast.error("Choose a service.");
    if (!ownerUserId) return toast.error("Choose who owns these schedules' occurrences.");
    if (!bulkSubjects.length) return toast.error("Select at least one eligible staff member.");
    setCreating(true);
    try {
      const { data }: any = await apiClient.post("/governance-rhythm/schedules/bulk-person", {
        activity_type: activityType, house_id: houseId, subject_user_ids: bulkSubjects,
        title: title.trim(), recurrence_unit: recurrenceUnit, recurrence_interval: Number(recurrenceInterval),
        owner_user_id: ownerUserId, start_date: startDate,
      });
      if (data.failed?.length) toast.error(`${data.failed.length} could not be created: ${data.failed.map((f: any) => f.message).join("; ")}`);
      if (data.created?.length) toast.success(`Created ${data.created.length} schedule(s), one per person.`);
      setTitle(""); setBulkSubjects([]);
      await load();
      if (data.created?.length && !data.failed?.length) backToDashboard();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Unable to bulk-create these schedules.");
    } finally {
      setCreating(false);
    }
  };

  const togglePause = async (s: Schedule) => {
    try {
      if (s.active) {
        const reason = window.prompt("Reason for pausing this schedule?");
        if (!reason) return;
        await apiClient.patch(`/governance-rhythm/schedules/${s.id}/pause`, { reason });
      } else {
        await apiClient.patch(`/governance-rhythm/schedules/${s.id}/resume`, {});
      }
      await load();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Unable to update this schedule.");
    }
  };

  // G07: reassigns a schedule's owner going forward -- distinct from a per-occurrence takeover,
  // which only fixes the single occurrence already sitting in someone's My Work.
  const transferOwner = async (s: Schedule) => {
    const newOwnerId = transferTarget[s.id];
    if (!newOwnerId) return toast.error("Choose a new owner first.");
    const reason = window.prompt("Reason for transferring this schedule's ownership?");
    if (!reason) return;
    try {
      await apiClient.patch(`/governance-rhythm/schedules/${s.id}/transfer`, { new_owner_id: newOwnerId, reason });
      setTransferTarget(prev => ({ ...prev, [s.id]: "" }));
      await load();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Unable to transfer this schedule.");
    }
  };

  const backToDashboard = () => {
    setMode("dashboard");
    setSelectedSchedule(null);
    if (searchParams.get("create")) setSearchParams({}, { replace: true });
  };

  return (
    <div className="max-w-3xl mx-auto p-6 space-y-6">
      <Button variant="ghost" onClick={() => mode === "dashboard" ? navigate("/my-work") : backToDashboard()}>
        <ArrowLeft size={16} className="mr-1" /> {mode === "dashboard" ? "Back" : "Back to schedules"}
      </Button>
      <h1 className="text-2xl font-bold">Recurring Governance Activities</h1>
      <p className="text-sm text-muted-foreground">
        Schedule and manage routine governance checks. Each due occurrence appears in My Work
        with its own Record Outcome form — never a risk trajectory input, just assurance that
        the rhythm is being kept.
      </p>

      {mode === "dashboard" && (
        <>
          {loadFailed && (
            <div className="rounded-lg border border-danger-border bg-danger-soft p-4 flex items-center justify-between gap-3">
              <p className="text-sm text-danger">Unable to load schedules or occurrences.</p>
              <Button variant="outline" size="sm" onClick={load}>Retry</Button>
            </div>
          )}
          <Card>
            <CardContent className="p-5 space-y-4">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <p className="text-sm font-bold">Existing schedules</p>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => setMode("reporting")}>Reporting</Button>
                  <Button size="sm" onClick={() => setMode("create")}><Plus size={14} className="mr-1" /> Create Activity</Button>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="p-3 bg-muted rounded">
                  <p className="text-2xl font-bold">{activeScheduleCount}</p>
                  <p className="text-xs text-muted-foreground">Active schedules</p>
                </div>
                <div className="p-3 bg-warning-soft rounded">
                  <p className="text-2xl font-bold">{dueThisWeekCount}</p>
                  <p className="text-xs text-muted-foreground">Due this week</p>
                </div>
                <div className="p-3 bg-danger-soft rounded">
                  <p className="text-2xl font-bold">{overdueCount}</p>
                  <p className="text-xs text-muted-foreground">Overdue</p>
                </div>
              </div>

              {loading ? <p className="text-sm text-muted-foreground">Loading…</p> : schedules.length === 0 ? (
                <div className="text-center py-8">
                  <p className="text-sm text-muted-foreground">No schedules created yet.</p>
                  <Button size="sm" className="mt-3" onClick={() => setMode("create")}><Plus size={14} className="mr-1" /> Create Activity</Button>
                </div>
              ) : (
                <div className="divide-y border border-input rounded">
                  {schedules.map(s => (
                    <div key={s.id} className="p-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-medium truncate">{s.title}</p>
                        <p className="text-xs text-muted-foreground truncate">
                          {recurrenceLabel(s.recurrence_unit || "days", s.recurrence_interval ?? s.frequency_days ?? 0)}
                          {s.next_occurrence_date && <> · Next due {new Date(s.next_occurrence_date).toLocaleDateString("en-GB")}</>}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className={`text-xs font-semibold ${s.active ? "text-success-ink" : "text-muted-foreground"}`}>{s.active ? "Active" : "Paused"}</span>
                        <Button variant="outline" size="sm" onClick={() => openSchedule(s)}>Open</Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}

      {mode === "detail" && selectedSchedule && (
        <Card>
          <CardContent className="p-5 space-y-3">
            <div>
              <p className="font-bold text-lg">{selectedSchedule.title}</p>
              <p className="text-xs text-muted-foreground">
                {ACTIVITY_TYPES.find(a => a.value === selectedSchedule.activity_type)?.label || selectedSchedule.activity_type}
                {" "}· {selectedSchedule.house_name || "Organisation-wide (all services)"}
                {selectedSchedule.subject_name && selectedSchedule.scope_type === "person" && <> · {selectedSchedule.subject_name}</>}
                {selectedSchedule.owner_name && <> · Owner: {selectedSchedule.owner_name}</>}
                {" "}· {recurrenceLabel(selectedSchedule.recurrence_unit || "days", selectedSchedule.recurrence_interval ?? selectedSchedule.frequency_days ?? 0)}
                {" "}· {selectedSchedule.active ? "Active" : `Paused${selectedSchedule.paused_reason ? `: ${selectedSchedule.paused_reason}` : ""}`}
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <select value={transferTarget[selectedSchedule.id] || ""} onChange={e => setTransferTarget(prev => ({ ...prev, [selectedSchedule.id]: e.target.value }))}
                className="p-2 text-xs bg-muted border border-input rounded">
                <option value="">Transfer to…</option>
                {staff.filter((u: any) => u.id !== selectedSchedule.owner_user_id).map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
              </select>
              <Button variant="ghost" size="sm" onClick={() => transferOwner(selectedSchedule)} disabled={!transferTarget[selectedSchedule.id]}>
                <UserCog size={14} className="mr-1" /> Transfer
              </Button>
              <Button variant="ghost" size="sm" onClick={async () => { await togglePause(selectedSchedule); await load(); }}>
                {selectedSchedule.active ? <><Pause size={14} className="mr-1" /> Pause</> : <><Play size={14} className="mr-1" /> Resume</>}
              </Button>
            </div>

            <div className="pt-2 border-t border-border">
              <p className="text-sm font-bold mb-2">Due and completed occurrences</p>
              {historyLoading ? <p className="text-xs text-muted-foreground">Loading…</p> : history && (
                <div className="border border-input rounded divide-y">
                  {history.length === 0 && <p className="p-3 text-xs text-muted-foreground">No occurrences yet.</p>}
                  {history.map((o: any) => (
                    <details key={o.id} className="p-3 text-xs">
                      <summary className="cursor-pointer flex items-center justify-between gap-2">
                        <span>due {new Date(o.due_date).toLocaleDateString("en-GB")}</span>
                        <span className={o.status === "Completed" ? "text-green-600" : "text-amber-600"}>
                          {o.status === "Completed" ? (o.supervision_outcome || "Completed") : (o.supervision_outcome || "Outstanding")}
                        </span>
                      </summary>
                      <div className="mt-2 space-y-1 text-muted-foreground">
                        {o.status === "Completed" ? (
                          <>
                            {o.completed_at && <p>Completed {new Date(o.completed_at).toLocaleDateString("en-GB")}{o.performed_by_name ? ` by ${o.performed_by_name}` : ""}</p>}
                            {o.evidence_reference && <p>Evidence reference: {o.evidence_reference}</p>}
                            {o.completion_evidence && <p>Evidence summary: {o.completion_evidence}</p>}
                          </>
                        ) : (
                          <>
                            {o.incomplete_reason && <p>Reason: {o.incomplete_reason}</p>}
                            {o.rearranged_date && <p>Rearranged to {new Date(o.rearranged_date).toLocaleDateString("en-GB")}</p>}
                            {o.recovery_owner_name && <p>Recovery owner: {o.recovery_owner_name}</p>}
                          </>
                        )}
                        {o.follow_ups?.length > 0 && (
                          <div className="pt-1">
                            <p className="font-medium text-foreground">Follow-ups:</p>
                            {o.follow_ups.map((f: any) => (
                              <p key={f.id}>• {f.theme} — {f.kind === "material_concern" ? "Material concern" : "Local follow-up"} · {f.owner_name}{f.deadline ? ` · due ${new Date(f.deadline).toLocaleDateString("en-GB")}` : ""}</p>
                            ))}
                          </div>
                        )}
                      </div>
                    </details>
                  ))}
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {mode === "create" && (
      <Card>
        <CardContent className="p-5 space-y-3">
          <p className="text-sm font-bold">New schedule</p>
          <div className="grid grid-cols-2 gap-3">
            <select value={activityType} onChange={e => setActivityType(e.target.value)} className="p-3 bg-muted border border-input rounded">
              {ACTIVITY_TYPES.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}
            </select>
            {/* G17: supervision/appraisal are inherently per-individual -- "Whole service activity"
                generates ONE shared occurrence per period, which would wrongly credit a whole
                house's supervision from a single person's completion. Only offered for group
                activities (meetings/audits); individual activities bulk-create instead below. */}
            <select value={scopeType} onChange={e => setScopeType(e.target.value as any)} className="p-3 bg-muted border border-input rounded">
              <option value="person">One person</option>
              {!["supervision", "appraisal"].includes(activityType) && <option value="service">Service</option>}
            </select>
          </div>
          <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Title (e.g. 'Monthly supervision — J. Smith')"
            className="w-full p-3 bg-muted border border-input rounded" />
          <div className="grid grid-cols-2 gap-3">
            <select value={houseId} onChange={e => { setHouseId(e.target.value); setBulkSubjects([]); }} className="p-3 bg-muted border border-input rounded">
              <option value="">Which house/service?…</option>
              {/* Organisation-wide (brief, 2 Jan 2027): only offered for "service" scope, matching
                  the same group-activity-only carve-out as G17's "Service" option -- a person always
                  belongs to one real house, so person-scoped schedules stay house-specific. */}
              {scopeType === "service" && <option value={ORG_WIDE}>Organisation-wide (all services)</option>}
              {houses.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
            {scopeType === "person" ? (
              <select value={subjectUserId} onChange={e => setSubjectUserId(e.target.value)} className="p-3 bg-muted border border-input rounded">
                <option value="">Select subject…</option>
                {staff.map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
              </select>
            ) : <div />}
          </div>
          {["supervision", "appraisal"].includes(activityType) && (
            <div className="border border-dashed border-input rounded p-3 space-y-2">
              <p className="text-xs font-medium">Or bulk-create one schedule per eligible staff member</p>
              <select multiple value={bulkSubjects} onChange={e => setBulkSubjects(Array.from(e.target.selectedOptions).map(o => o.value))}
                className="w-full p-2 bg-muted border border-input rounded text-sm h-28">
                {staff.map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
              </select>
              <Button type="button" variant="outline" size="sm" onClick={bulkCreate} disabled={creating}>
                Bulk-create for {bulkSubjects.length} selected
              </Button>
            </div>
          )}
          <div className="grid grid-cols-3 gap-3">
            <select value={ownerUserId} onChange={e => setOwnerUserId(e.target.value)} className="p-3 bg-muted border border-input rounded">
              <option value="">Owner…</option>
              {staff.map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
            </select>
            <div className="flex gap-2">
              <input type="number" min={1} value={recurrenceInterval} onChange={e => setRecurrenceInterval(Number(e.target.value))}
                className="w-1/2 p-3 bg-muted border border-input rounded" placeholder="Every…" />
              <select value={recurrenceUnit} onChange={e => setRecurrenceUnit(e.target.value as any)}
                className="w-1/2 p-3 bg-muted border border-input rounded">
                {RECURRENCE_UNITS.map(u => <option key={u.value} value={u.value}>{u.label}</option>)}
              </select>
            </div>
            <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)}
              className="p-3 bg-muted border border-input rounded" />
          </div>
          <Button onClick={createSchedule} disabled={creating}>{creating ? "Creating…" : <><Plus size={16} className="mr-1" /> Create schedule</>}</Button>
        </CardContent>
      </Card>
      )}

      {mode === "reporting" && (
      <>
      <Card>
        <CardContent className="p-5 space-y-3">
          <p className="text-sm font-bold">Completion-rate reporting</p>
          <div className="grid grid-cols-3 gap-3">
            <select value={reportHouseId} onChange={e => setReportHouseId(e.target.value)} className="p-3 bg-muted border border-input rounded">
              <option value="">All services</option>
              {houses.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
            <input type="date" value={periodStart} onChange={e => setPeriodStart(e.target.value)} className="p-3 bg-muted border border-input rounded" />
            <input type="date" value={periodEnd} onChange={e => setPeriodEnd(e.target.value)} className="p-3 bg-muted border border-input rounded" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <select value={reportActivityType} onChange={e => setReportActivityType(e.target.value)} className="p-3 bg-muted border border-input rounded">
              <option value="">All activity types</option>
              {ACTIVITY_TYPES.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}
            </select>
            <select value={reportOutcome} onChange={e => setReportOutcome(e.target.value)} className="p-3 bg-muted border border-input rounded">
              <option value="">All outcomes</option>
              <option value="Completed">Completed</option>
              <option value="Partially completed">Partially completed</option>
              <option value="Postponed">Postponed</option>
              <option value="Not completed">Not completed</option>
            </select>
          </div>
          <Button onClick={runReport} disabled={reportLoading}>{reportLoading ? "Loading…" : "Run report"}</Button>

          {report && (
            <div className="space-y-3 pt-2">
              <p className="text-xs text-muted-foreground">As of {new Date(report.as_of).toLocaleString("en-GB")}</p>
              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="p-3 bg-muted rounded">
                  <p className="text-2xl font-bold">{report.eligible_due_occurrences}</p>
                  <p className="text-xs text-muted-foreground">Eligible due</p>
                </div>
                <div className="p-3 bg-muted rounded">
                  <p className="text-2xl font-bold">{report.completed_due_occurrences}</p>
                  <p className="text-xs text-muted-foreground">Completed</p>
                </div>
                <div className="p-3 bg-muted rounded">
                  <p className="text-2xl font-bold">{report.completion_rate == null ? "—" : `${Math.round(report.completion_rate * 100)}%`}</p>
                  <p className="text-xs text-muted-foreground">Completion rate</p>
                </div>
              </div>
              {/* G12: each outcome presented separately, never lumped into one "outstanding" bucket */}
              <div className="grid grid-cols-5 gap-2 text-center text-xs">
                <div className="p-2 bg-muted rounded"><p className="font-bold">{report.by_outcome?.partially_completed ?? 0}</p><p>Partially completed</p></div>
                <div className="p-2 bg-muted rounded"><p className="font-bold">{report.by_outcome?.postponed ?? 0}</p><p>Postponed</p></div>
                <div className="p-2 bg-muted rounded"><p className="font-bold">{report.by_outcome?.not_completed ?? 0}</p><p>Not completed</p></div>
                <div className="p-2 bg-warning-soft rounded"><p className="font-bold">{report.by_outcome?.missed ?? 0}</p><p>Missed (no outcome, overdue)</p></div>
                <div className="p-2 bg-muted rounded"><p className="font-bold">{report.by_outcome?.not_yet_due ?? 0}</p><p>Not yet due</p></div>
              </div>
              <p className="text-xs text-muted-foreground">
                {report.completed_on_time} completed on time · {report.completed_late} completed late
              </p>
              {report.approved_exclusions?.length > 0 && (
                <div className="text-xs">
                  <p className="font-medium mb-1">Approved exclusions (paused schedules) — not counted in the denominator above:</p>
                  {report.approved_exclusions.map((x: any) => (
                    <p key={x.schedule_id} className="text-muted-foreground">
                      • {x.title} ({x.house_name || "Provider-wide"}) — paused by {x.paused_by_name} on {new Date(x.paused_at).toLocaleDateString("en-GB")}: "{x.paused_reason}"
                    </p>
                  ))}
                </div>
              )}
              {report.recurring_themes?.length > 0 && (
                <div className="text-xs">
                  <p className="font-medium mb-1">Recurring organisational themes:</p>
                  {report.recurring_themes.map((t: any, i: number) => (
                    <p key={i} className="text-muted-foreground">• {t.theme} — {t.house_name || "Provider-wide"} ({t.occurrences})</p>
                  ))}
                </div>
              )}
              {report.occurrences?.length > 0 && (
                <div className="border border-input rounded divide-y">
                  {report.occurrences.map((o: any) => (
                    <div key={o.id} className="p-2 text-xs flex items-center justify-between">
                      <span>{o.title} · due {new Date(o.due_date).toLocaleDateString("en-GB")}</span>
                      <span className={o.status === "Completed" ? "text-green-600" : "text-amber-600"}>
                        {o.status === "Completed" ? (o.supervision_outcome || "Completed") : "Outstanding"}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-5 space-y-3">
          <p className="text-sm font-bold">Occurrence history</p>
          <p className="text-xs text-muted-foreground">Every completed, missed, postponed or partially-completed occurrence, with its evidence and follow-ups — not bound to a reporting period.</p>
          <div className="grid grid-cols-2 gap-3">
            <select value={historyScheduleId} onChange={e => setHistoryScheduleId(e.target.value)} className="p-3 bg-muted border border-input rounded">
              <option value="">All schedules</option>
              {schedules.map(s => <option key={s.id} value={s.id}>{s.title}{s.house_name ? ` · ${s.house_name}` : ""}</option>)}
            </select>
            <select value={historyHouseId} onChange={e => setHistoryHouseId(e.target.value)} className="p-3 bg-muted border border-input rounded">
              <option value="">All services</option>
              {houses.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <select value={historyActivityType} onChange={e => setHistoryActivityType(e.target.value)} className="p-3 bg-muted border border-input rounded">
              <option value="">All activity types</option>
              {ACTIVITY_TYPES.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}
            </select>
            <select value={historyOutcome} onChange={e => setHistoryOutcome(e.target.value)} className="p-3 bg-muted border border-input rounded">
              <option value="">All outcomes</option>
              <option value="Completed">Completed</option>
              <option value="Partially completed">Partially completed</option>
              <option value="Postponed">Postponed</option>
              <option value="Not completed">Not completed</option>
            </select>
          </div>
          <Button onClick={runHistory} disabled={historyLoading}>{historyLoading ? "Loading…" : "Load history"}</Button>

          {history && (
            <div className="border border-input rounded divide-y">
              {history.length === 0 && <p className="p-3 text-xs text-muted-foreground">No occurrences match this filter.</p>}
              {history.map((o: any) => (
                <details key={o.id} className="p-3 text-xs">
                  <summary className="cursor-pointer flex items-center justify-between gap-2">
                    <span>{o.title}{o.house_name ? ` · ${o.house_name}` : ""}{o.subject_name ? ` · ${o.subject_name}` : ""} · due {new Date(o.due_date).toLocaleDateString("en-GB")}</span>
                    <span className={o.status === "Completed" ? "text-green-600" : "text-amber-600"}>
                      {o.status === "Completed" ? (o.supervision_outcome || "Completed") : (o.supervision_outcome || "Outstanding")}
                    </span>
                  </summary>
                  <div className="mt-2 space-y-1 text-muted-foreground">
                    {o.status === "Completed" ? (
                      <>
                        {o.completed_at && <p>Completed {new Date(o.completed_at).toLocaleDateString("en-GB")}{o.performed_by_name ? ` by ${o.performed_by_name}` : ""}</p>}
                        {o.evidence_reference && <p>Evidence reference: {o.evidence_reference}</p>}
                        {o.completion_evidence && <p>Evidence summary: {o.completion_evidence}</p>}
                      </>
                    ) : (
                      <>
                        {o.incomplete_reason && <p>Reason: {o.incomplete_reason}</p>}
                        {o.rearranged_date && <p>Rearranged to {new Date(o.rearranged_date).toLocaleDateString("en-GB")}</p>}
                        {o.recovery_owner_name && <p>Recovery owner: {o.recovery_owner_name}</p>}
                      </>
                    )}
                    {o.follow_ups?.length > 0 && (
                      <div className="pt-1">
                        <p className="font-medium text-foreground">Follow-ups:</p>
                        {o.follow_ups.map((f: any) => (
                          <p key={f.id}>• {f.theme} — {f.kind === "material_concern" ? "Material concern" : "Local follow-up"} · {f.owner_name}{f.deadline ? ` · due ${new Date(f.deadline).toLocaleDateString("en-GB")}` : ""}</p>
                        ))}
                      </div>
                    )}
                  </div>
                </details>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
      </>
      )}
    </div>
  );
}

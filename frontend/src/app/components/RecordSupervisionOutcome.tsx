import { useState, useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { ArrowLeft, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { Button } from "./ui/button";
import { Card, CardContent } from "./ui/card";

// Governance Rhythm brief (30 Dec 2026): the context-specific "Record Supervision Outcome" form
// for a recurring governance occurrence (routine supervision, team meeting, appraisal, file/
// medication/safety audit), opened directly from My Work — separate from the generic Complete
// Action modal used for ordinary corrective actions (MyActions.tsx).

type Occurrence = {
  id: string; title: string; description?: string; due_date: string; status: string;
  house_id?: string; house_name?: string; assigned_to_name?: string;
};

type FollowUp = {
  kind: "local_followup" | "material_concern"; theme: string; concern: string; nextStep: string;
  ownerUserId: string; deadline: string; domain: string; signalLabel: string; severity: string;
};
type StaffOption = { id: string; name: string };
type Domain = { name: string; display_theme?: string; signals: string[]; signalsMeta?: Array<{ label: string; display_signal?: string }> };

const emptyFollowUp = (): FollowUp => ({
  kind: "local_followup", theme: "", concern: "", nextStep: "", ownerUserId: "", deadline: "",
  domain: "", signalLabel: "", severity: "",
});

export function RecordSupervisionOutcome() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const actionId = searchParams.get("focus") || "";
  const [occurrence, setOccurrence] = useState<Occurrence | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // G10: show exactly what was created (linked actions/signals, owners, deadlines) with direct
  // navigation, instead of a generic toast immediately followed by leaving the page.
  const [confirmation, setConfirmation] = useState<any>(null);

  const [outcome, setOutcome] = useState<"Completed" | "Partially completed" | "Postponed" | "Not completed" | "">("");
  const [completedDate, setCompletedDate] = useState("");
  const [completedBy, setCompletedBy] = useState("");
  const [evidenceReference, setEvidenceReference] = useState("");
  const [evidenceSummary, setEvidenceSummary] = useState("");
  const [incompleteReason, setIncompleteReason] = useState("");
  const [outstandingWork, setOutstandingWork] = useState("");
  const [recoveryOwnerId, setRecoveryOwnerId] = useState("");
  const [rearrangedDate, setRearrangedDate] = useState("");
  const [hasFollowUp, setHasFollowUp] = useState<"yes" | "no" | "">("");
  const [followUps, setFollowUps] = useState<FollowUp[]>([emptyFollowUp()]);
  const [staff, setStaff] = useState<StaffOption[]>([]);
  const [domains, setDomains] = useState<Domain[]>([]);
  const [takingOver, setTakingOver] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res: any = await apiClient.get(`/actions/my`);
        const rows = res?.data?.data ?? res?.data ?? [];
        const found = (Array.isArray(rows) ? rows : []).find((a: any) => a.id === actionId);
        setOccurrence(found || null);
      } catch {
        toast.error("Unable to load this occurrence.");
      } finally {
        setLoading(false);
      }
    })();
    (async () => {
      try {
        const res: any = await apiClient.get(`/users/directory`);
        const rows = res?.data?.data ?? res?.data ?? [];
        setStaff((Array.isArray(rows) ? rows : []).map((u: any) => ({ id: u.id, name: u.name })));
      } catch { /* picker stays empty; submit still validates a real id server-side */ }
    })();
  }, [actionId]);

  useEffect(() => {
    if (!occurrence?.house_id) return;
    (async () => {
      try {
        const res: any = await apiClient.get(`/governance/domains?house_id=${occurrence.house_id}`);
        setDomains(res?.data?.domains || []);
      } catch { /* material-concern picker stays empty; server still validates */ }
    })();
  }, [occurrence?.house_id]);

  const isComplete = outcome === "Completed";
  const isIncomplete = outcome === "Partially completed" || outcome === "Postponed" || outcome === "Not completed";

  const addFollowUp = () => setFollowUps(f => [...f, emptyFollowUp()]);
  const removeFollowUp = (i: number) => setFollowUps(f => f.filter((_, idx) => idx !== i));
  const updateFollowUp = (i: number, patch: Partial<FollowUp>) =>
    setFollowUps(f => f.map((row, idx) => (idx === i ? { ...row, ...patch } : row)));

  const submit = async () => {
    if (!outcome) return toast.error("Choose an outcome.");
    if (isComplete && (!completedDate || !completedBy || !evidenceReference || !evidenceSummary))
      return toast.error("Completed requires a completion date, person, evidence reference and summary.");
    if (isIncomplete && (!incompleteReason || !outstandingWork || !recoveryOwnerId || !rearrangedDate))
      return toast.error("Incomplete occurrences require a reason, outstanding work, recovery owner and rearranged date.");

    const activeFollowUps = hasFollowUp === "yes"
      ? followUps.filter(f => f.theme.trim() && f.concern.trim())
      : [];
    if (hasFollowUp === "yes" && activeFollowUps.length === 0)
      return toast.error("Add at least one concern, or choose 'No' for follow-up.");
    for (const f of activeFollowUps) {
      if (!f.ownerUserId || !f.deadline) return toast.error("Each follow-up needs an accountable owner and a deadline.");
      if (f.kind === "material_concern" && (!f.domain || !f.signalLabel || !f.severity))
        return toast.error("Choose a real governance theme, signal and severity for each material concern.");
    }

    setSaving(true);
    try {
      const result: any = await apiClient.patch(`/governance-rhythm/occurrences/${actionId}/outcome`, {
        outcome,
        completedDate: isComplete ? completedDate : undefined,
        completedBy: isComplete ? completedBy : undefined,
        evidenceReference: isComplete ? evidenceReference : undefined,
        evidenceSummary: isComplete ? evidenceSummary : undefined,
        incompleteReason: isIncomplete ? incompleteReason : undefined,
        outstandingWork: isIncomplete ? outstandingWork : undefined,
        recoveryOwnerId: isIncomplete ? recoveryOwnerId : undefined,
        rearrangedDate: isIncomplete ? rearrangedDate : undefined,
        followUps: activeFollowUps.map(f => ({
          kind: f.kind, theme: f.theme, concern: f.concern,
          nextStep: f.nextStep || undefined, ownerUserId: f.ownerUserId || undefined, deadline: f.deadline || undefined,
          domain: f.kind === "material_concern" ? f.domain : undefined,
          signalLabel: f.kind === "material_concern" ? f.signalLabel : undefined,
          severity: f.kind === "material_concern" ? f.severity : undefined,
        })),
      });
      toast.success("Supervision outcome recorded.");
      setConfirmation({ followUps: result.followUps || [] });
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Unable to save this outcome.");
    } finally {
      setSaving(false);
    }
  };

  // G01: when this occurrence is assigned to someone else, the server rejects the submission with
  // "Only the assigned owner can record this outcome." -- offer the formal, audited takeover
  // instead of leaving the user stuck with no path forward.
  const takeOver = async () => {
    const reason = window.prompt("Reason for taking over this occurrence?");
    if (!reason || !reason.trim()) return;
    setTakingOver(true);
    try {
      await apiClient.patch(`/governance-rhythm/occurrences/${actionId}/takeover`, { reason });
      toast.success("Occurrence taken over. You can now record its outcome.");
      const res: any = await apiClient.get(`/actions/my`);
      const rows = res?.data?.data ?? res?.data ?? [];
      const found = (Array.isArray(rows) ? rows : []).find((a: any) => a.id === actionId);
      setOccurrence(found || occurrence);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || "Unable to take over this occurrence.");
    } finally {
      setTakingOver(false);
    }
  };

  if (confirmation) return (
    <div className="max-w-2xl mx-auto p-6 space-y-6">
      <Card className="border-2 border-success-border">
        <CardContent className="p-5 space-y-3">
          <h1 className="text-xl font-bold">Supervision outcome recorded</h1>
          {confirmation.followUps.length === 0 ? (
            <p className="text-sm text-muted-foreground">No follow-up actions or signals were created.</p>
          ) : (
            <div className="space-y-2">
              <p className="text-sm font-medium">Follow-up created:</p>
              {confirmation.followUps.map((f: any) => (
                <div key={f.id} className="text-sm border rounded p-3 space-y-1">
                  <p className="font-medium">{f.theme} {f.kind === "material_concern" ? "(material concern)" : "(local follow-up)"}</p>
                  <p className="text-muted-foreground">Owner: {f.owner_name || "Unassigned"} · Deadline: {f.deadline ? new Date(f.deadline).toLocaleDateString("en-GB") : "—"}</p>
                  {f.linked_action_id && (
                    <button className="text-primary underline text-xs" onClick={() => navigate(`/my-actions?focus=${f.linked_action_id}`)}>
                      View linked action: {f.linked_action_title || "Open"}
                    </button>
                  )}
                  {f.linked_signal_id && (
                    <button className="text-primary underline text-xs ml-3" onClick={() => navigate(`/signals/${f.linked_signal_id}`)}>
                      View linked signal
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          <Button onClick={() => navigate("/my-work")}>Back to My Work</Button>
        </CardContent>
      </Card>
    </div>
  );

  if (loading) return <div className="p-6">Loading…</div>;
  if (!occurrence) return (
    <div className="p-6">
      <Button variant="ghost" onClick={() => navigate("/my-work")}><ArrowLeft size={16} className="mr-1" /> Back</Button>
      <p className="mt-4 text-muted-foreground">This occurrence could not be found.</p>
    </div>
  );

  return (
    <div className="max-w-2xl mx-auto p-6 space-y-6">
      <Button variant="ghost" onClick={() => navigate("/my-work")}><ArrowLeft size={16} className="mr-1" /> Back</Button>

      <Card className="border-2">
        <CardContent className="p-5 space-y-1 flex items-start justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-widest text-muted-foreground font-bold">Context</p>
            <h1 className="text-xl font-bold">{occurrence.title}</h1>
            <p className="text-sm text-muted-foreground">
              {occurrence.house_name && <>Service: {occurrence.house_name} · </>}
              Due {occurrence.due_date ? new Date(occurrence.due_date).toLocaleDateString("en-GB") : "—"}
              {occurrence.assigned_to_name && <> · Owner: {occurrence.assigned_to_name}</>}
            </p>
          </div>
          <Button variant="ghost" size="sm" disabled={takingOver} onClick={takeOver}>
            {takingOver ? "Taking over…" : "Take over"}
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-5 space-y-4">
          <div>
            <label className="text-sm font-bold uppercase tracking-widest text-muted-foreground">Outcome</label>
            <div className="grid grid-cols-2 gap-2 mt-2">
              {(["Completed", "Partially completed", "Postponed", "Not completed"] as const).map(o => (
                <button key={o} type="button" onClick={() => setOutcome(o)}
                  className={`p-3 rounded border text-sm font-medium ${outcome === o ? "border-primary bg-primary/10" : "border-input bg-muted"}`}>
                  {o}
                </button>
              ))}
            </div>
          </div>

          {isComplete && (
            <div className="space-y-3 border-t pt-4">
              <p className="text-sm font-bold">Completion evidence</p>
              <input type="date" value={completedDate} onChange={e => setCompletedDate(e.target.value)}
                className="w-full p-3 bg-muted border border-input rounded" placeholder="Actual completion date" />
              <input value={completedBy} onChange={e => setCompletedBy(e.target.value)}
                className="w-full p-3 bg-muted border border-input rounded" placeholder="Person who carried it out" />
              <input value={evidenceReference} onChange={e => setEvidenceReference(e.target.value)}
                className="w-full p-3 bg-muted border border-input rounded" placeholder="Authorised record reference / evidence link" />
              <textarea value={evidenceSummary} onChange={e => setEvidenceSummary(e.target.value)}
                className="w-full p-3 bg-muted border border-input rounded min-h-[80px]" placeholder="Short factual governance summary" />
            </div>
          )}

          {isIncomplete && (
            <div className="space-y-3 border-t pt-4">
              <p className="text-sm font-bold">Incomplete — recovery plan</p>
              <textarea value={incompleteReason} onChange={e => setIncompleteReason(e.target.value)}
                className="w-full p-3 bg-muted border border-input rounded" placeholder="Reason" />
              <textarea value={outstandingWork} onChange={e => setOutstandingWork(e.target.value)}
                className="w-full p-3 bg-muted border border-input rounded" placeholder="Outstanding work" />
              <select value={recoveryOwnerId} onChange={e => setRecoveryOwnerId(e.target.value)}
                className="w-full p-3 bg-muted border border-input rounded">
                <option value="">Recovery owner…</option>
                {staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <input type="date" value={rearrangedDate} onChange={e => setRearrangedDate(e.target.value)}
                className="w-full p-3 bg-muted border border-input rounded" placeholder="Rearranged date" />
              <p className="text-xs text-muted-foreground">This occurrence stays outstanding; its original due date and overdue status remain visible.</p>
            </div>
          )}

          <div className="border-t pt-4">
            <label className="text-sm font-bold uppercase tracking-widest text-muted-foreground">Follow-up needed?</label>
            <div className="flex gap-2 mt-2">
              <button type="button" onClick={() => setHasFollowUp("yes")}
                className={`px-4 py-2 rounded border text-sm font-medium ${hasFollowUp === "yes" ? "border-primary bg-primary/10" : "border-input bg-muted"}`}>Yes</button>
              <button type="button" onClick={() => setHasFollowUp("no")}
                className={`px-4 py-2 rounded border text-sm font-medium ${hasFollowUp === "no" ? "border-primary bg-primary/10" : "border-input bg-muted"}`}>No</button>
            </div>
            {hasFollowUp === "yes" && (
              <div className="space-y-4 mt-4">
                {followUps.map((f, i) => (
                  <div key={i} className="border rounded p-3 space-y-2 relative">
                    {followUps.length > 1 && (
                      <button type="button" onClick={() => removeFollowUp(i)} className="absolute top-2 right-2 text-danger">
                        <Trash2 size={16} />
                      </button>
                    )}
                    <div className="flex gap-2">
                      <button type="button" onClick={() => updateFollowUp(i, { kind: "local_followup" })}
                        className={`px-3 py-1.5 rounded border text-xs font-medium ${f.kind === "local_followup" ? "border-primary bg-primary/10" : "border-input"}`}>Local follow-up</button>
                      <button type="button" onClick={() => updateFollowUp(i, { kind: "material_concern" })}
                        className={`px-3 py-1.5 rounded border text-xs font-medium ${f.kind === "material_concern" ? "border-danger-border bg-danger-soft text-danger" : "border-input"}`}>Material concern</button>
                    </div>
                    {f.kind === "material_concern" ? (
                      <>
                        <select value={f.domain} onChange={e => updateFollowUp(i, { domain: e.target.value, signalLabel: "" })}
                          className="w-full p-2 bg-muted border border-input rounded text-sm">
                          <option value="">Governance theme…</option>
                          {domains.map(d => <option key={d.name} value={d.name}>{d.display_theme || d.name}</option>)}
                        </select>
                        <select value={f.signalLabel} onChange={e => updateFollowUp(i, { signalLabel: e.target.value, theme: f.domain })}
                          disabled={!f.domain} className="w-full p-2 bg-muted border border-input rounded text-sm">
                          <option value="">Signal…</option>
                          {(domains.find(d => d.name === f.domain)?.signalsMeta || []).map(s => (
                            <option key={s.label} value={s.label}>{s.display_signal || s.label}</option>
                          ))}
                        </select>
                        <select value={f.severity} onChange={e => updateFollowUp(i, { severity: e.target.value })}
                          className="w-full p-2 bg-muted border border-input rounded text-sm">
                          <option value="">Severity…</option>
                          {["Low", "Moderate", "High", "Critical"].map(s => <option key={s} value={s}>{s}</option>)}
                        </select>
                      </>
                    ) : (
                      <input value={f.theme} onChange={e => updateFollowUp(i, { theme: e.target.value })}
                        className="w-full p-2 bg-muted border border-input rounded text-sm" placeholder="Theme" />
                    )}
                    <textarea value={f.concern} onChange={e => updateFollowUp(i, { concern: e.target.value })}
                      className="w-full p-2 bg-muted border border-input rounded text-sm" placeholder="Factual concern" />
                    <input value={f.nextStep} onChange={e => updateFollowUp(i, { nextStep: e.target.value })}
                      className="w-full p-2 bg-muted border border-input rounded text-sm" placeholder="Agreed next step" />
                    <div className="grid grid-cols-2 gap-2">
                      <select value={f.ownerUserId} onChange={e => updateFollowUp(i, { ownerUserId: e.target.value })}
                        className="p-2 bg-muted border border-input rounded text-sm">
                        <option value="">Named owner…</option>
                        {staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                      </select>
                      <input type="date" value={f.deadline} onChange={e => updateFollowUp(i, { deadline: e.target.value })}
                        className="p-2 bg-muted border border-input rounded text-sm" />
                    </div>
                  </div>
                ))}
                <button type="button" onClick={addFollowUp} className="text-sm text-primary flex items-center gap-1">
                  <Plus size={14} /> Add another concern
                </button>
              </div>
            )}
          </div>

          <div className="flex gap-2 pt-2">
            <Button onClick={submit} disabled={saving}>{saving ? "Saving…" : isComplete ? "Record completion" : "Save update"}</Button>
            <Button variant="ghost" onClick={() => navigate("/my-work")}>Cancel</Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

import { useState, useEffect } from "react";
import { X, Loader2, ShieldCheck, CheckCircle2, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/services/api";
import { LearningCapture } from "../app/components/LearningCapture";

// Same shape as backend canonicalControlPosition.service.ts's ControlPosition contract (15 Dec
// 2026 brief: "derive display readiness from the same exemption-aware backend contract").
export interface ControlPosition {
  total: number; completed: number; open: number; awaiting_final: number;
  current: { effective: number; partially_effective: number; not_effective: number; unreviewed: number; overall: string };
  historical: { partially_or_not_effective: number };
  current_controls: Array<{ domain: string; action_id: string; title?: string | null; outcome: string | null; reviewed_at: string | null }>;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onClosed?: (result?: any) => void;
  target: { type: "escalation" | "risk"; id: string; title?: string };
  // Gates derived from real state (e.g. the escalation's lifecycle). When true the
  // gate is shown as system-confirmed and locked, rather than a self-attest checkbox.
  derivedActionsComplete?: boolean;
  derivedEffectivenessReviewed?: boolean;
  linkedActionCount?: number;
  onCreateOrLinkAction?: () => void;
  // Take the closer to rate the linked action's effectiveness when that gate is blocking closure,
  // so the orange gate is actionable instead of a dead end.
  onRateEffectiveness?: () => void;
  // The decision/notes the closer already wrote on the escalation — reused as the closure
  // evidence so they don't have to type the same thing twice.
  evidence?: string;
  // 15 Dec 2026 brief ("completed action ≠ effective control"): the canonical control position,
  // used to show the REAL current outcome and to block closure the moment a current control is
  // Not Effective — completion + review presence alone used to read as fully green here even
  // though closure.service.ts (correctly) rejects a current Not Effective control server-side.
  controlPosition?: ControlPosition;
  // Jump the closer straight to the specific failed control (current_controls' action_id) rather
  // than a generic effectiveness screen.
  onViewFailedControl?: () => void;
  // Called when the server rejects a submission — lets the caller refetch the escalation so a
  // stale control position (changed since the modal opened) doesn't keep showing green gates.
  onRejected?: () => void;
}

export function ClosureReviewModal({ open, onClose, onClosed, target, derivedActionsComplete, derivedEffectivenessReviewed, linkedActionCount = 0, onCreateOrLinkAction, onRateEffectiveness, evidence, controlPosition, onViewFailedControl, onRejected }: Props) {
  const [patternReduced, setPatternReduced] = useState(false);
  const [evidenceBasis, setEvidenceBasis] = useState("");
  const [busy, setBusy] = useState(false);
  // Persistent inline reason for a server-side rejection (e.g. a stale submission where the
  // control position changed between opening the modal and clicking Close) — a toast alone
  // disappears before the RM can act on it (brief P1).
  const [submitError, setSubmitError] = useState<string | null>(null);
  // After a successful close, capture learning before handing control back (brief 3 L1).
  const [closedResult, setClosedResult] = useState<any>(null);

  // Gap #10: basis-specific evidence for the no-linked-action closure path. The backend
  // enforces all of this server-side too — these are just the matching form fields.
  const [citedControlId, setCitedControlId] = useState("");
  const [effectiveControls, setEffectiveControls] = useState<any[]>([]);
  const [basisJustification, setBasisJustification] = useState("");
  const [verificationConfirmed, setVerificationConfirmed] = useState(false);
  const [noLongerApplicableReason, setNoLongerApplicableReason] = useState("");

  useEffect(() => {
    if (!open || evidenceBasis !== "EXISTING_CONTROL") return;
    apiClient.getEffectiveControls().then((res: any) => {
      setEffectiveControls(res?.data?.data ?? res?.data ?? []);
    }).catch(() => setEffectiveControls([]));
  }, [open, evidenceBasis]);

  useEffect(() => { if (open) setSubmitError(null); }, [open, target.id]);

  if (!open) return null;

  // Learning step shown after the close succeeds. Finishing (save or skip) refreshes the caller.
  if (closedResult) {
    const finish = () => { const r = closedResult; setClosedResult(null); onClosed?.(r); onClose(); };
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={finish}>
        <div className="bg-card w-full max-w-lg rounded-xl shadow-xl border border-border p-5" onClick={(e) => e.stopPropagation()}>
          <h3 className="text-lg font-semibold text-foreground mb-1">Learning from this closure</h3>
          <p className="text-sm text-muted-foreground mb-3">The {target.type} is closed. Capture any learning for the weekly governance report — or record honestly that there is none.</p>
          <LearningCapture sourceType={target.type === "escalation" ? "ESCALATION_CLOSURE" : "RISK_CLOSURE"} sourceId={target.id} onDone={finish} />
        </div>
      </div>
    );
  }

  // These gates must come from linked records; a checkbox cannot replace system evidence.
  const hasLinkedActions = linkedActionCount > 0;
  const actionsOk = hasLinkedActions && !!derivedActionsComplete;
  const effOk = hasLinkedActions && !!derivedEffectivenessReviewed;
  // The canonical position may not have arrived yet (or the caller didn't pass one) even though
  // there are linked actions — never assume readiness in that gap (brief P1: "do not assume
  // readiness" for a missing/stale canonical position).
  const controlPositionPending = hasLinkedActions && effOk && !controlPosition;
  const currentFailedCount = controlPosition?.current?.not_effective ?? 0;
  const hasCurrentFailure = hasLinkedActions && currentFailedCount > 0;
  const failedControl = controlPosition?.current_controls?.find((c) => c.outcome === "Not Effective");

  // An escalation with linked actions closes on the action/effectiveness gate. One with none may
  // close on a genuine alternative basis — never by inventing an action to satisfy the form.
  const blocked =
    !patternReduced ? "Confirm that the reason for escalation has been addressed." :
    !hasLinkedActions && !evidenceBasis ? "Select the genuine evidence basis for closure." :
    !hasLinkedActions && evidenceBasis === "EXISTING_CONTROL" && !citedControlId ? "Cite the specific existing control that already addressed this concern." :
    !hasLinkedActions && (evidenceBasis === "IMMEDIATE_MEASURE" || evidenceBasis === "EXTERNAL_INTERVENTION") && !basisJustification.trim() ? "Describe what was done and how you know it worked." :
    !hasLinkedActions && (evidenceBasis === "IMMEDIATE_MEASURE" || evidenceBasis === "EXTERNAL_INTERVENTION") && !verificationConfirmed ? "Confirm you personally verified the outcome." :
    !hasLinkedActions && evidenceBasis === "NO_LONGER_APPLICABLE" && !noLongerApplicableReason.trim() ? "Give the specific reason this concern is no longer applicable." :
    hasLinkedActions && !actionsOk ? "All linked corrective actions must be complete." :
    hasLinkedActions && !effOk ? "Effectiveness must be reviewed before closure." :
    controlPositionPending ? "Loading current control position — please wait." :
    hasCurrentFailure ? "Closure blocked: review the failed control before closing." :
    (!(evidence || "").trim()) ? "Record meaningful closure evidence in Review outcome and rationale." :
    null;

  const submit = async () => {
    if (blocked) { toast.error(blocked); return; }
    setSubmitError(null);
    setBusy(true);
    try {
      // Reuse the decision & notes already recorded on the escalation as the closure
      // evidence; fall back to a standard phrase if none was written.
      const evidenceText = (evidence || "").trim() || "Closed after evidence-based review — see decision & notes.";
      const payload = {
        pattern_reduced: patternReduced,
        actions_completed: actionsOk,
        effectiveness_reviewed: effOk,
        // Closing means the concern is resolved here — by definition no further escalation
        // is required (raising it higher is the separate "Escalate further" action).
        further_escalation_required: false,
        closure_reason: "Closed after evidence-based review",
        evidence: evidenceText,
        evidence_basis: hasLinkedActions ? "LINKED_ACTIONS" : evidenceBasis,
        ...(!hasLinkedActions && evidenceBasis === "EXISTING_CONTROL" ? { cited_control_action_id: citedControlId } : {}),
        ...(!hasLinkedActions && (evidenceBasis === "IMMEDIATE_MEASURE" || evidenceBasis === "EXTERNAL_INTERVENTION")
          ? { basis_justification: basisJustification.trim(), verification_confirmed: verificationConfirmed } : {}),
        ...(!hasLinkedActions && evidenceBasis === "NO_LONGER_APPLICABLE" ? { no_longer_applicable_reason: noLongerApplicableReason.trim() } : {}),
      };
      const res: any = target.type === "escalation"
        ? await apiClient.closeEscalation(target.id, payload)
        : await apiClient.closeRisk(target.id, payload);
      toast.success(`${target.type === "escalation" ? "Escalation" : "Risk"} closed with evidence.`);
      // Doctrine: closing the escalation is NOT closing the risk. Hand back the closure result
      // (carrying linked_risk_id / post_closure_risk_review_required) so the caller can return
      // the RM to the post-closure risk decision.
      // Show the learning step before returning control; finishing it calls onClosed/onClose.
      setClosedResult(res?.data?.data ?? res?.data ?? res);
    } catch (err: any) {
      // Brief P1: on a stale rejection, keep the dialog open, refresh the same escalation and
      // expose the returned reason inline (not only a transient toast that vanishes).
      const reason = err?.response?.data?.message || err?.message || "Failed to close.";
      setSubmitError(reason);
      toast.error(reason);
      onRejected?.();
    } finally {
      setBusy(false);
    }
  };

  // System gate: green only when supported by linked records; never self-attested.
  const Gate = ({ label, derived }: { label: string; derived?: boolean }) =>
    derived ? (
      <div className="flex items-start gap-2 text-sm py-1.5 text-success">
        <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
        <span>{label} <span className="text-xs text-muted-foreground">(confirmed by system)</span></span>
      </div>
    ) : (
      <div className="flex items-start gap-2 text-sm py-1.5 text-amber-700">
        <span className="w-4 h-4 mt-0.5 shrink-0 rounded-full border border-amber-500" />
        <span>{label} <span className="text-xs text-muted-foreground">(not confirmed)</span></span>
      </div>
    );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="bg-card w-full max-w-lg rounded-xl shadow-xl border border-border" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-primary" />
            <div>
              <h3 className="font-semibold text-foreground">Evidence-Based Closure</h3>
              {target.title && <p className="text-xs text-muted-foreground">{target.title}</p>}
            </div>
          </div>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground"><X className="w-5 h-5" /></button>
        </div>

        <div className="p-5 space-y-1 max-h-[70vh] overflow-y-auto">
          <p className="text-xs text-muted-foreground mb-2">
            Closure requires all governance gates to pass. Only close when the concern is genuinely
            resolved — to keep it open, use “Continue monitoring”; to raise it higher, use “Escalate further”.
          </p>
          {hasLinkedActions ? <>
            <Gate label="All required linked actions are complete." derived={actionsOk} />
            <Gate label="Linked-action effectiveness has been reviewed." derived={effOk} />
            {actionsOk && !effOk && onRateEffectiveness && (
              <button type="button" onClick={onRateEffectiveness} className="ml-6 -mt-1 mb-1 text-sm text-primary hover:underline">
                Rate the linked action's effectiveness now →
              </button>
            )}
            {/* A completed, reviewed action is not the same as an effective control — surface the
                REAL current outcome here rather than letting two green gates imply closure is
                ready (brief: "completed and reviewed is not equivalent to effective"). */}
            {effOk && controlPositionPending && (
              <div className="flex items-center gap-2 text-sm py-1.5 text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading current control outcome…
              </div>
            )}
            {effOk && controlPosition && (
              <div className="flex items-start gap-2 text-sm py-1.5">
                {hasCurrentFailure
                  ? <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-destructive" />
                  : <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-success" />}
                <span>
                  Current control outcome:{" "}
                  <span className={hasCurrentFailure ? "font-semibold text-destructive" : "font-semibold text-success"}>
                    {controlPosition.current.overall}
                  </span>
                </span>
              </div>
            )}
            {hasCurrentFailure && (
              <div className="ml-6 -mt-1 mb-2 space-y-2">
                <p className="text-sm font-medium text-destructive">
                  ⚠ Closure blocked: review the failed control before closing.
                </p>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {onViewFailedControl && (
                    <button type="button" onClick={onViewFailedControl} className="text-sm text-primary hover:underline">
                      View failed corrective action{failedControl?.title ? ` — ${failedControl.title}` : ""} →
                    </button>
                  )}
                  {onCreateOrLinkAction && (
                    <button type="button" onClick={onCreateOrLinkAction} className="text-sm text-primary hover:underline">
                      Create further corrective action / return to review →
                    </button>
                  )}
                </div>
              </div>
            )}
          </> : <div className="my-3 rounded-lg border border-border p-3">
            <label className="text-xs uppercase tracking-wide text-muted-foreground block mb-2">Close without a linked action or risk</label>
            <p className="text-xs text-muted-foreground mb-2">A risk or artificial action is not required where the immediate response genuinely addressed the concern. Select what resolved it and record the outcome evidence.</p>
            <select value={evidenceBasis} onChange={(e) => setEvidenceBasis(e.target.value)} className="w-full rounded-lg border border-border bg-background p-2 text-sm">
              <option value="">Select evidence basis…</option>
              <option value="EXISTING_CONTROL">Existing control already addressed the concern</option>
              <option value="IMMEDIATE_MEASURE">Immediate safeguarding or safety measure</option>
              <option value="EXTERNAL_INTERVENTION">External professional or emergency intervention</option>
              <option value="NO_LONGER_APPLICABLE">Concern confirmed no longer applicable</option>
            </select>

            {evidenceBasis === "EXISTING_CONTROL" && (
              <div className="mt-3">
                <label className="text-xs text-muted-foreground block mb-1">
                  Which existing control already addressed this? (only controls with a final effectiveness verdict are listed)
                </label>
                <select value={citedControlId} onChange={(e) => setCitedControlId(e.target.value)} className="w-full rounded-lg border border-border bg-background p-2 text-sm">
                  <option value="">Select the existing control…</option>
                  {effectiveControls.map((c: any) => (
                    <option key={c.id} value={c.id}>
                      {c.title}{c.risk_title ? ` — ${c.risk_title}` : ""} ({c.effectiveness_outcome})
                    </option>
                  ))}
                </select>
                {effectiveControls.length === 0 && (
                  <p className="text-xs text-amber-600 mt-1">No controls with a final effectiveness verdict are available to cite. If there is truly nothing to point to, pick a different basis.</p>
                )}
              </div>
            )}

            {(evidenceBasis === "IMMEDIATE_MEASURE" || evidenceBasis === "EXTERNAL_INTERVENTION") && (
              <div className="mt-3 space-y-2">
                <label className="text-xs text-muted-foreground block mb-1">What was done, and how do you know it worked?</label>
                <textarea value={basisJustification} onChange={(e) => setBasisJustification(e.target.value)} rows={3}
                  className="w-full rounded-lg border border-border bg-background p-2 text-sm"
                  placeholder="Describe the measure/intervention taken and the evidence that the outcome was actually checked and confirmed." />
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" checked={verificationConfirmed} onChange={(e) => setVerificationConfirmed(e.target.checked)} className="mt-0.5" />
                  <span>I personally verified this outcome — this is not an assumption.</span>
                </label>
              </div>
            )}

            {evidenceBasis === "NO_LONGER_APPLICABLE" && (
              <div className="mt-3">
                <label className="text-xs text-muted-foreground block mb-1">Why is this concern no longer applicable?</label>
                <textarea value={noLongerApplicableReason} onChange={(e) => setNoLongerApplicableReason(e.target.value)} rows={2}
                  className="w-full rounded-lg border border-border bg-background p-2 text-sm"
                  placeholder="State the specific, verifiable reason — e.g. the service user has moved on, the circumstance no longer exists." />
              </div>
            )}

            {onCreateOrLinkAction && <button type="button" onClick={onCreateOrLinkAction} className="mt-2 text-sm text-primary hover:underline">A new action is genuinely required instead</button>}
          </div>}
          {/* Closure attestation — a human judgement, so it stays a checkbox. Doctrine: an
              escalation can originate from a single critical signal, incident, risk or governance
              decision — not only a pattern — so the escalation attestation speaks to the reason for
              escalation being addressed, while risk closure keeps the pattern-reduced wording. */}
          <label className="flex items-start gap-2 text-sm py-1.5">
            <input type="checkbox" checked={patternReduced} onChange={(e) => setPatternReduced(e.target.checked)} className="mt-0.5" />
            <span>{target.type === "escalation"
              ? "The reason for escalation has been addressed and there is evidence supporting closure."
              : "The pattern has reduced and the concern is resolved."}</span>
          </label>
          {/* Evidence is taken from the "Decision & notes" already recorded on the escalation —
              no need to write it a second time. Tick the gates and close. */}
          {(evidence || "").trim() ? (
            <div className="mt-3 bg-muted/40 border border-border rounded-lg p-3">
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">Closure evidence — from your decision &amp; notes</p>
              <p className="text-sm text-foreground whitespace-pre-line">{evidence}</p>
            </div>
          ) : (
            <p className="mt-3 text-xs text-muted-foreground">Your decision &amp; notes on the escalation will be recorded as the closure evidence.</p>
          )}
        </div>

        <div className="px-5 py-4 border-t border-border">
          {/* A server-side rejection (e.g. the control position changed between opening this
              modal and clicking Close) gets its own persistent banner — a toast alone can vanish
              before the RM reads it, and the gates above have already been refreshed by onRejected. */}
          {submitError && <p className="text-xs font-medium text-destructive mb-3">⚠ {submitError}</p>}
          {/* Always-visible reason, so a disabled button never looks "dead". */}
          {!submitError && blocked && <p className="text-xs text-amber-600 mb-3">⚠ {blocked}</p>}
          <div className="flex justify-end gap-3">
            <button onClick={onClose} className="px-4 py-2 rounded-lg border border-border text-sm hover:bg-muted">Cancel</button>
            <button onClick={submit} disabled={busy || !!blocked}
              title={blocked || "Close with evidence"}
              className="px-4 py-2 rounded-lg bg-success text-success-foreground text-sm hover:bg-success/90 disabled:opacity-50 flex items-center gap-2">
              {busy && <Loader2 className="w-4 h-4 animate-spin" />} Close with Evidence
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default ClosureReviewModal;

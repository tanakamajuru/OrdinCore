import { useMemo, useState } from "react";
import { X, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { apiClient } from "@/services/api";

/**
 * Pilot weekly feedback survey (5 Dec 2026 brief): one question per screen, tap answers, a
 * follow-up box only when the answer triggers it. Answers are kept if the save fails so Retry
 * resends exactly what was entered. Question wording comes from the server (versioned JSON).
 */
export type PilotQuestion = {
  id: string; prompt: string; type: "single" | "multi" | "text"; options?: string[]; exclusive?: string[];
  optional?: boolean; endSurveyWhen?: string[];
  followUp?: { when?: string[]; whenAnyExcept?: string[]; prompt: string; type: "text" | "single"; options?: string[] };
};
export type PilotSurvey = { version: string; role: string; week: number; title: string; intro: string; questions: PilotQuestion[] };
type Answers = Record<string, string | string[]>;

const asList = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [String(v)] : []);
export const followUpTriggered = (q: PilotQuestion, a: unknown) => {
  const picked = asList(a);
  if (!q.followUp || !picked.length) return false;
  if (q.followUp.when) return picked.some(p => q.followUp!.when!.includes(p));
  if (q.followUp.whenAnyExcept) return picked.some(p => !q.followUp!.whenAnyExcept!.includes(p));
  return false;
};

export function PilotFeedbackModal({ survey, week, onClose, onSubmitted }: { survey: PilotSurvey; week: number; onClose: () => void; onSubmitted: () => void }) {
  const [answers, setAnswers] = useState<Answers>({});
  const [i, setI] = useState(-1); // -1 = intro screen
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  // The survey ends early after "I didn't use Ordin Core this week" (brief: "Then submit. Skip everything else.").
  const visible = useMemo(() => {
    const out: PilotQuestion[] = [];
    for (const q of survey.questions) {
      out.push(q);
      if (q.endSurveyWhen && asList(answers[q.id]).some(p => q.endSurveyWhen!.includes(p))) break;
    }
    return out;
  }, [survey.questions, answers]);

  const q = i >= 0 ? visible[i] : null;
  const isLast = i === visible.length - 1;
  const answered = (x: PilotQuestion) => x.optional || x.type === "text" ? true : asList(answers[x.id]).length > 0;
  const set = (k: string, v: string | string[]) => setAnswers(a => ({ ...a, [k]: v }));

  const toggleMulti = (x: PilotQuestion, opt: string) => {
    const cur = asList(answers[x.id]);
    let next = cur.includes(opt) ? cur.filter(o => o !== opt) : [...cur, opt];
    // An exclusive answer ("No problems", "Nothing extra") clears the others, and vice versa.
    if (x.exclusive?.includes(opt) && !cur.includes(opt)) next = [opt];
    else if (!x.exclusive?.includes(opt)) next = next.filter(o => !x.exclusive?.includes(o));
    set(x.id, next);
  };

  const submit = async () => {
    setSaving(true); setError(null);
    try {
      // Only send what is on the (possibly shortened) path; stale follow-ups are ignored server-side.
      const payload: Answers = {};
      for (const x of visible) {
        if (answers[x.id] != null && answers[x.id] !== "") payload[x.id] = answers[x.id];
        const f = answers[`${x.id}__followup`];
        if (followUpTriggered(x, answers[x.id]) && f) payload[`${x.id}__followup`] = f;
      }
      await apiClient.post("/pilot-feedback/responses", { pilot_week: week, answers: payload });
      setDone(true);
      onSubmitted();
    } catch (e: any) {
      setError(e?.message || "Couldn't send your answers.");
    } finally { setSaving(false); }
  };

  const optionBtn = (selected: boolean) =>
    `w-full text-left px-4 py-3 rounded-lg border-2 text-sm transition-colors ${selected ? "border-primary bg-primary/10 text-primary font-semibold" : "border-border hover:bg-muted"}`;

  return (
    <div className="fixed inset-0 z-[60] bg-black/40 flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-label={`Week ${week} pilot feedback`}>
      <div className="bg-card w-full sm:max-w-lg rounded-t-2xl sm:rounded-2xl shadow-xl max-h-[92vh] flex flex-col">
        <div className="flex items-center justify-between px-5 pt-4 pb-2 border-b border-border">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-primary">Week {week} pilot feedback</div>
            <div className="text-xs text-muted-foreground">{survey.title}{i >= 0 && !done ? ` · ${i + 1} of ${visible.length}` : ""}</div>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-1 rounded hover:bg-muted"><X className="w-5 h-5" /></button>
        </div>

        <div className="px-5 py-5 overflow-y-auto flex-1">
          {done ? (
            <div className="text-center py-6">
              <div className="text-lg font-semibold">Thank you — received.</div>
              <p className="text-sm text-muted-foreground mt-1">Your answers go to the pilot team. See you next week.</p>
            </div>
          ) : !q ? (
            <p className="text-sm text-foreground">{survey.intro}</p>
          ) : (
            <div>
              <h2 className="font-semibold text-foreground">{q.prompt}{q.optional && <span className="text-xs text-muted-foreground font-normal"> (optional)</span>}</h2>
              <div className="mt-4 space-y-2">
                {q.type === "text" ? (
                  <textarea value={String(answers[q.id] || "")} onChange={e => set(q.id, e.target.value)} maxLength={500} rows={4}
                    placeholder="Short answer — please no names or care details"
                    className="w-full p-3 border-2 border-border rounded-lg bg-background text-sm" />
                ) : (q.options || []).map(opt => {
                  const selected = asList(answers[q.id]).includes(opt);
                  return <button key={opt} type="button" className={optionBtn(selected)}
                    onClick={() => q.type === "multi" ? toggleMulti(q, opt) : set(q.id, opt)}>{q.type === "multi" ? (selected ? "☑ " : "☐ ") : ""}{opt}</button>;
                })}
              </div>
              {followUpTriggered(q, answers[q.id]) && q.followUp && (
                <div className="mt-4">
                  <label className="text-sm font-medium text-foreground block mb-2">{q.followUp.prompt} <span className="text-xs text-muted-foreground font-normal">(optional)</span></label>
                  {q.followUp.type === "single" ? (
                    <div className="space-y-2">
                      {(q.followUp.options || []).map(opt => (
                        <button key={opt} type="button" className={optionBtn(answers[`${q.id}__followup`] === opt)} onClick={() => set(`${q.id}__followup`, opt)}>{opt}</button>
                      ))}
                    </div>
                  ) : (
                    <input type="text" maxLength={500} value={String(answers[`${q.id}__followup`] || "")} onChange={e => set(`${q.id}__followup`, e.target.value)}
                      className="w-full p-2.5 border-2 border-border rounded-lg bg-background text-sm" />
                  )}
                </div>
              )}
            </div>
          )}
          {error && (
            <div className="mt-4 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">
              {error} Your answers are kept — press Retry.
            </div>
          )}
        </div>

        {!done && (
          <div className="px-5 py-3 border-t border-border flex items-center justify-between gap-2">
            <button type="button" disabled={i < 0 || saving} onClick={() => setI(n => n - 1)} className="px-3 py-2 rounded-lg border border-border text-sm inline-flex items-center gap-1 disabled:opacity-40"><ChevronLeft className="w-4 h-4" />Back</button>
            {i < 0 ? (
              <button type="button" onClick={() => setI(0)} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold">Start</button>
            ) : isLast ? (
              <button type="button" disabled={saving || !answered(q!)} onClick={submit} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold inline-flex items-center gap-1 disabled:opacity-50">
                {error && <RefreshCw className="w-4 h-4" />}{saving ? "Sending…" : error ? "Retry" : "Submit"}
              </button>
            ) : (
              <button type="button" disabled={!answered(q!)} onClick={() => setI(n => n + 1)} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold inline-flex items-center gap-1 disabled:opacity-50">Next<ChevronRight className="w-4 h-4" /></button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default PilotFeedbackModal;

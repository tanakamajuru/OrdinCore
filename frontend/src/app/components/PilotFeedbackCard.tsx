import { useEffect, useState } from "react";
import { MessageSquareText } from "lucide-react";
import { apiClient } from "@/services/api";
import { PilotFeedbackModal, type PilotSurvey } from "./modals/PilotFeedbackModal";

/**
 * "Week N pilot feedback" card (5 Dec 2026 brief). Built like DecisionsDueBanner: it asks the API
 * and renders nothing unless this user has a survey due this week, so it never blocks the page.
 * The survey pops up once per session at first sight; "Remind me later" is allowed twice per week,
 * after which the card stays on the dashboard but stops popping up (server-enforced).
 */
type Current = { programme_id: string; week: number; weeks: number; role: string; survey: PilotSurvey; popup: boolean; can_remind_later: boolean; reminders_used: number };

export function PilotFeedbackCard() {
  const [cur, setCur] = useState<Current | null>(null);
  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res: any = await apiClient.get("/pilot-feedback/current");
        const d: Current | null = res?.data ?? null;
        if (!alive || !d?.survey) return;
        setCur(d);
        const key = `pilotFeedback:${d.programme_id}:${d.week}`;
        if (sessionStorage.getItem(`${key}:hidden`)) { setHidden(true); return; }
        if (!sessionStorage.getItem(`${key}:shown`)) {
          sessionStorage.setItem(`${key}:shown`, "1");
          apiClient.post("/pilot-feedback/events", { event: "shown" }).catch(() => undefined);
          if (d.popup) setOpen(true);
        }
      } catch { /* the survey is optional — never surface an error here */ }
    })();
    return () => { alive = false; };
  }, []);

  if (!cur || hidden) return null;
  const key = `pilotFeedback:${cur.programme_id}:${cur.week}`;

  const remindLater = async () => {
    setOpen(false);
    try {
      const res: any = await apiClient.post("/pilot-feedback/events", { event: "remind_later" });
      const d = res?.data;
      setCur(c => c ? { ...c, can_remind_later: !!d?.popup, popup: !!d?.popup, reminders_used: d?.reminders_used ?? c.reminders_used + 1 } : c);
    } catch { /* ignore */ }
    sessionStorage.setItem(`${key}:hidden`, "1");
    setHidden(true);
  };

  return (
    <>
      <div className="w-full mb-6 rounded-xl border-2 border-primary/30 bg-primary/5 p-4 flex flex-wrap items-center gap-4">
        <MessageSquareText className="w-6 h-6 text-primary shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-primary">Week {cur.week} pilot feedback</div>
          <div className="text-sm text-muted-foreground">Tell us how Ordin Core worked for you this week — about 3 minutes.</div>
        </div>
        <div className="flex gap-2">
          {cur.can_remind_later && (
            <button onClick={remindLater} className="px-3 py-2 rounded-lg border border-border text-sm hover:bg-muted">Remind me later</button>
          )}
          <button onClick={() => setOpen(true)} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold">Start</button>
        </div>
      </div>
      {open && (
        <PilotFeedbackModal
          survey={cur.survey}
          week={cur.week}
          onClose={() => setOpen(false)}
          onSubmitted={() => { setTimeout(() => { setOpen(false); setCur(null); }, 1500); }}
        />
      )}
    </>
  );
}

export default PilotFeedbackCard;

import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpenCheck, LockKeyhole, Send, X } from 'lucide-react';
import { apiClient } from '@/services/api';

type Reply = { classification: string; code: string; title?: string; answer: string; steps?: string[]; source?: { name: string; version: string } | null };

const SCREEN_BY_ROLE: Record<string, Array<[RegExp, string]>> = {
  TEAM_LEADER: [
    [/^\/my-work/, 'team_leader.my_work'], [/^\/dashboard$/, 'team_leader.dashboard'],
    [/^\/daily-governance-inbox/, 'team_leader.daily_governance'], [/^\/(pulse-history|signals)/, 'team_leader.signals'],
    [/^\/my-actions/, 'team_leader.my_actions'], [/^\/weekly-review/, 'team_leader.weekly_review'],
    [/^\/escalation-log/, 'team_leader.escalations'], [/^\/governance-compliance/, 'team_leader.action_tracker'],
    [/^\/help/, 'team_leader.help'],
  ],
  REGISTERED_MANAGER: [
    [/^\/my-work/, 'registered_manager.my_work'], [/^\/governance-dashboard/, 'registered_manager.daily_oversight'],
    [/^\/risk-register\?tab=strategic/, 'registered_manager.strategic_oversight'], [/^\/risk-register/, 'registered_manager.risk_register'],
    [/^\/escalation-log/, 'registered_manager.escalations'],
    [/^\/governance-compliance/, 'registered_manager.action_tracker'], [/^\/weekly-review/, 'registered_manager.weekly_review'],
    [/^\/incidents/, 'registered_manager.incidents'], [/^\/reports/, 'registered_manager.reports'],
    [/^\/rm5/, 'registered_manager.pipeline'], [/^\/systemic-patterns/, 'registered_manager.patterns'],
    [/^\/effectiveness/, 'registered_manager.effectiveness'],
  ],
  DIRECTOR: [
    [/^\/my-work/, 'director.my_work'], [/^\/dashboard$/, 'director.dashboard'], [/^\/systemic-patterns/, 'director.patterns'],
    [/^\/risk-register/, 'director.risks'], [/^\/effectiveness/, 'director.effectiveness'],
    [/^\/service-review-rollup/, 'director.rollup'], [/^\/reconstruction/, 'director.reconstruction'],
    [/^\/escalation-log/, 'director.escalations'], [/^\/governance-compliance/, 'director.actions'],
    [/^\/trends/, 'director.trends'], [/^\/incidents/, 'director.incidents'], [/^\/reports/, 'director.reports'],
  ],
  RESPONSIBLE_INDIVIDUAL: [
    [/^\/my-work/, 'responsible_individual.my_work'], [/^\/dashboard$/, 'responsible_individual.assurance'],
    [/^\/systemic-patterns/, 'responsible_individual.patterns'], [/^\/effectiveness/, 'responsible_individual.effectiveness'],
    [/^\/risk-register/, 'responsible_individual.risks'],
    [/^\/service-review-rollup/, 'responsible_individual.rollup'], [/^\/reconstruction/, 'responsible_individual.reconstruction'],
    [/^\/escalation-log/, 'responsible_individual.escalations'], [/^\/governance-compliance/, 'responsible_individual.actions'],
    [/^\/incidents/, 'responsible_individual.incidents'], [/^\/trends/, 'responsible_individual.trends'],
    [/^\/reports/, 'responsible_individual.reports'],
  ],
};

export function ControlledScreenAssist({ pathname, role }: { pathname: string; role: string }) {
  // Only roles with approved screen-assist guidance get the launcher at all. SUPER_ADMIN / ADMIN have
  // none, so the floating pill + right-side panel must NOT mount on their screens — a stray fixed
  // launcher there only risks covering real controls (e.g. the super-admin Create buttons).
  const hasAssist = !!SCREEN_BY_ROLE[role];
  const screenKey = useMemo(() => SCREEN_BY_ROLE[role]?.find(([pattern]) => pattern.test(pathname))?.[1] || null, [pathname, role]);
  const [open, setOpen] = useState(false); const [question, setQuestion] = useState('');
  const [reply, setReply] = useState<Reply | null>(null); const [loading, setLoading] = useState(false);

  // Changing screen must clear the previous screen's answer so help always matches the current screen.
  useEffect(() => { setReply(null); setQuestion(''); }, [screenKey]);
  // Opening Screen Assist shows this screen's short "How to use this screen" steps without needing a
  // question (brief Required #1). The question box and control explanations stay available below.
  useEffect(() => {
    if (!open || !screenKey || reply || loading) return;
    void ask('How do I use this screen?');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, screenKey]);

  // Draggable launcher — the button can be nudged out of the way on the CURRENT screen only.
  // 9 Dec 2026 (recurring "can't click this button" reports across house computers, same pattern
  // as #184-#191): position used to be saved in localStorage and reapplied on every screen. A spot
  // that was clear on one screen (e.g. My Work) can sit directly on top of a card or button on a
  // completely different screen's layout (e.g. Escalation Log) -- so it kept "coming back" after
  // being fixed, on whichever computer had last dragged it somewhere specific. The position now
  // resets to a fixed, known-clear default every time the screen changes, and is never persisted.
  const safeDefault = () => {
    const w = typeof window !== 'undefined' ? window.innerWidth : 1200;
    const h = typeof window !== 'undefined' ? window.innerHeight : 800;
    return { x: Math.max(8, w - 190), y: h - 76 };
  };
  const [pos, setPos] = useState<{ x: number; y: number }>(safeDefault);
  useEffect(() => { setPos(safeDefault()); }, [screenKey]);
  const posRef = useRef(pos); posRef.current = pos;
  const drag = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const onDown = (e: any) => {
    drag.current = { sx: e.clientX, sy: e.clientY, ox: posRef.current.x, oy: posRef.current.y, moved: false };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  const onMove = (e: any) => {
    if (!drag.current) return;
    const dx = e.clientX - drag.current.sx, dy = e.clientY - drag.current.sy;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) drag.current.moved = true;
    const nx = Math.max(8, Math.min(window.innerWidth - 170, drag.current.ox + dx));
    const ny = Math.max(8, Math.min(window.innerHeight - 56, drag.current.oy + dy));
    setPos({ x: nx, y: ny });
  };
  const onUp = () => {
    const moved = drag.current?.moved; drag.current = null;
    if (!moved) setOpen(true);
  };

  if (!SCREEN_BY_ROLE[role] || !screenKey) return null;

  const ask = async (text: string) => {
    if (!text.trim() || loading) return;
    setOpen(true); setLoading(true);
    try {
      const workflowState = screenKey === 'registered_manager.daily_oversight'
        ? document.querySelector<HTMLElement>('[data-screen-assist-context]')?.dataset.screenAssistContext
        : undefined;
      const res = await apiClient.post<Reply>('/screen-assist/query', {
        screen_key: screenKey, question: text.trim(), workflow_state: workflowState,
      });
      setReply((res as any)?.data || null);
    } catch (error: any) {
      setReply(error?.data?.data || { classification: 'ERROR', code: 'SAFE_FAILURE', answer: 'Screen Assist could not answer safely. No governance record has been changed.' });
    } finally { setLoading(false); setQuestion(''); }
  };

  if (!hasAssist) return null;

  return <>
    <button type="button" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}
      style={{ left: pos.x, top: pos.y, touchAction: 'none', margin: 0, width: 'auto' }}
      className="fixed z-40 flex items-center gap-2 rounded-full bg-primary text-primary-foreground px-4 py-3 shadow-lg cursor-grab active:cursor-grabbing select-none"
      title="Drag to move · click to open" aria-label="Open Screen Assist (drag to reposition)">
      <BookOpenCheck className="w-5 h-5" /> Screen Assist
    </button>
    {open && <div className="fixed inset-0 z-50 bg-black/30" onClick={() => setOpen(false)} aria-hidden="true" />}
    <aside className={`fixed inset-y-0 right-0 z-[60] w-full max-w-md bg-card border-l border-border shadow-2xl transition-transform ${open ? 'translate-x-0' : 'translate-x-full pointer-events-none'}`} aria-label="Screen Assist" aria-hidden={!open}>
      <div className="h-full flex flex-col p-5">
      <div className="flex items-start justify-between border-b border-border pb-4"><div><h2 className="font-semibold">Screen Assist</h2><p className="text-xs text-emerald-600 flex items-center gap-1 mt-1"><LockKeyhole className="w-3.5 h-3.5" /> Approved guidance · Read only</p><p className="text-xs text-muted-foreground mt-1">{role.replace(/_/g, ' ')}</p></div><button type="button" onClick={() => setOpen(false)} aria-label="Close Screen Assist"><X className="w-5 h-5" /></button></div>
        <div className="flex-1 overflow-y-auto py-4" aria-live="polite">
          {!reply && <div className="rounded-lg bg-muted p-4 text-sm">Ask how this screen works, what a control means, what your role is or what happens next.</div>}
          {loading && <p className="text-sm text-muted-foreground">Checking approved guidance…</p>}
          {!loading && reply && <div className={`rounded-lg p-4 text-sm ${reply.classification === 'PROHIBITED' ? 'bg-amber-50 text-amber-950' : reply.classification === 'UNSUPPORTED' ? 'bg-slate-100 text-slate-900' : 'bg-muted'}`}>
            {reply.title && <h3 className="font-semibold mb-2">{reply.title}</h3>}<p className="leading-6">{reply.answer}</p>
            {!!reply.steps?.length && <ol className="list-decimal pl-5 mt-3 space-y-2">{reply.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>}
            {reply.source && <p className="border-t border-current/15 mt-4 pt-3 text-xs opacity-75">Approved source: {reply.source.name} v{reply.source.version}</p>}
            <p className="mt-3 text-xs font-medium">Screen Assist cannot interpret clinical information, make governance decisions, or change records.</p>
          </div>}
        </div>
        <div className="flex flex-wrap gap-2 mb-3">{['What is this screen?','What is my role here?','How do I use this screen?','Explain the controls','What happens next?'].map(q => <button type="button" key={q} onClick={() => ask(q)} className="text-xs border border-border rounded-md px-2.5 py-1.5 hover:bg-muted">{q}</button>)}</div>
        <form onSubmit={(e) => { e.preventDefault(); void ask(question); }} className="flex gap-2"><input value={question} onChange={e => setQuestion(e.target.value)} maxLength={500} className="flex-1 rounded-lg border border-input bg-background px-3 py-2 text-sm" placeholder="Ask about this screen…" aria-label="Question" /><button type="submit" disabled={loading || !question.trim()} className="rounded-lg bg-primary text-primary-foreground p-2.5 disabled:opacity-50" aria-label="Send"><Send className="w-4 h-4" /></button></form>
      </div>
    </aside>
  </>;
}

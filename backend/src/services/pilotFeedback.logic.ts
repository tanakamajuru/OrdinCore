/**
 * Pure (DB-free) logic for the pilot weekly feedback surveys — which week it is, which questions a
 * role sees that week, and checking submitted answers against the versioned question bank
 * (config/pilotSurveys.v1.json). Kept separate from pilotFeedback.service so it is unit-testable.
 */
import surveysV1 from '../config/pilotSurveys.v1.json';

export type PilotRole = 'TEAM_LEADER' | 'REGISTERED_MANAGER' | 'DIRECTOR' | 'RESPONSIBLE_INDIVIDUAL';
export const PILOT_ROLES: PilotRole[] = ['TEAM_LEADER', 'REGISTERED_MANAGER', 'DIRECTOR', 'RESPONSIBLE_INDIVIDUAL'];

export type FollowUp = { when?: string[]; whenAnyExcept?: string[]; prompt: string; type: 'text' | 'single'; options?: string[] };
export type SurveyQuestion = {
  id: string;
  prompt: string;
  type: 'single' | 'multi' | 'text';
  options?: string[];
  exclusive?: string[];
  optional?: boolean;
  endSurveyWhen?: string[];
  flagWhen?: string[];
  followUp?: FollowUp;
  section: 'core' | 'role' | 'closing';
};
export type ResolvedSurvey = { version: string; role: PilotRole; week: number; title: string; intro: string; questions: SurveyQuestion[] };
export type Answers = Record<string, string | string[] | undefined>;

const BANKS: Record<string, any> = { v1: surveysV1 };
export const TEXT_MAX = 500;

export const normaliseRole = (role: string): PilotRole | null => {
  const r = String(role || '').toUpperCase().replace(/-/g, '_');
  return (PILOT_ROLES as string[]).includes(r) ? (r as PilotRole) : null;
};

/** 1-based pilot week for `today`, or null before the start date / after the last week. */
export function pilotWeekFor(startDate: string | Date, weeks: number, today: Date = new Date()): number | null {
  const s = new Date(typeof startDate === 'string' ? `${startDate.slice(0, 10)}T00:00:00Z` : startDate);
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const start = Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate());
  if (!Number.isFinite(start) || t < start) return null;
  const week = Math.floor((t - start) / (7 * 86400000)) + 1;
  return week >= 1 && week <= weeks ? week : null;
}

function resolveOptions(bank: any, options: any): string[] | undefined {
  if (Array.isArray(options)) return options;
  if (typeof options === 'string') return bank.optionSets?.[options];
  return undefined;
}

export function resolveSurvey(role: string, week: number, version = 'v1'): ResolvedSurvey | null {
  const bank = BANKS[version];
  const r = normaliseRole(role);
  if (!bank || !r) return null;
  const roleBank = bank.roles?.[r];
  const wk = roleBank?.weeks?.[String(week)];
  if (!wk) return null;
  const q = (raw: any, section: SurveyQuestion['section']): SurveyQuestion => ({
    ...raw,
    type: raw.type || 'single',
    options: resolveOptions(bank, raw.options),
    followUp: raw.followUp ? { ...raw.followUp, options: resolveOptions(bank, raw.followUp.options) } : undefined,
    section,
  });
  const closingPrompt = week === bank.weeks && roleBank.week6Closing ? roleBank.week6Closing : bank.closing.prompt;
  return {
    version, role: r, week, title: wk.title, intro: bank.intro,
    questions: [
      ...bank.core.map((c: any) => q(c, 'core')),
      ...wk.questions.map((c: any) => q(c, 'role')),
      q({ ...bank.closing, prompt: closingPrompt, optional: true }, 'closing'),
    ],
  };
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)]);

export function followUpTriggered(q: SurveyQuestion, answer: unknown): boolean {
  if (!q.followUp) return false;
  const picked = asList(answer);
  if (!picked.length) return false;
  if (q.followUp.when) return picked.some((p) => q.followUp!.when!.includes(p));
  if (q.followUp.whenAnyExcept) return picked.some((p) => !q.followUp!.whenAnyExcept!.includes(p));
  return false;
}

/**
 * Check answers against the survey. Core + role questions are required unless the respondent said
 * they didn't use Ordin Core this week (core_ease "endSurveyWhen"), which ends the survey there —
 * nothing after it (including the closing comment) is kept.
 * Follow-ups and the closing comment are optional. Returns only the known keys (anything else the
 * client sends is dropped) plus whether a serious fault was reported (for the inbox flag).
 */
export function validateAnswers(survey: ResolvedSurvey, answers: Answers): { ok: boolean; errors: string[]; clean: Record<string, string | string[]>; flagged: boolean } {
  const errors: string[] = [];
  const clean: Record<string, string | string[]> = {};
  let flagged = false;
  let ended = false;
  const input = answers && typeof answers === 'object' ? answers : {};

  for (const q of survey.questions) {
    if (ended) continue; // brief: "If didn't use … Then submit. Skip everything else."
    const raw = input[q.id];
    const picked = asList(raw);

    if (q.type === 'text') {
      const text = picked.join(' ').trim();
      if (text.length > TEXT_MAX) errors.push(`${q.id}: keep it under ${TEXT_MAX} characters.`);
      else if (text) clean[q.id] = text;
      else if (!q.optional) errors.push(`${q.id}: an answer is required.`);
      continue;
    }

    if (!picked.length) {
      if (!q.optional) errors.push(`${q.id}: an answer is required.`);
      continue;
    }
    const allowed = q.options || [];
    const bad = picked.filter((p) => !allowed.includes(p));
    if (bad.length) { errors.push(`${q.id}: "${bad[0]}" is not one of the answers.`); continue; }
    if (q.type === 'single' && picked.length > 1) { errors.push(`${q.id}: choose one answer.`); continue; }
    if (q.type === 'multi' && q.exclusive && picked.length > 1 && picked.some((p) => q.exclusive!.includes(p))) {
      errors.push(`${q.id}: "${picked.find((p) => q.exclusive!.includes(p))}" can't be combined with other answers.`);
      continue;
    }
    clean[q.id] = q.type === 'multi' ? Array.from(new Set(picked)) : picked[0];
    if (q.flagWhen && picked.some((p) => q.flagWhen!.includes(p))) flagged = true;

    if (followUpTriggered(q, raw)) {
      const fkey = `${q.id}__followup`;
      const f = asList(input[fkey]).join(' ').trim();
      if (f) {
        if (q.followUp!.type === 'single' && !(q.followUp!.options || []).includes(f)) errors.push(`${fkey}: "${f}" is not one of the answers.`);
        else if (f.length > TEXT_MAX) errors.push(`${fkey}: keep it under ${TEXT_MAX} characters.`);
        else clean[fkey] = f;
      }
    }
    if (q.endSurveyWhen && picked.some((p) => q.endSurveyWhen!.includes(p))) ended = true;
  }
  return { ok: errors.length === 0, errors, clean, flagged };
}

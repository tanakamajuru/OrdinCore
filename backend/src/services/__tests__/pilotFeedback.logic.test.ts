import { pilotWeekFor, resolveSurvey, validateAnswers, normaliseRole } from '../pilotFeedback.logic';

const coreOk = {
  core_ease: 'Easy',
  core_double_recording: 'No, all in Ordin Core',
  core_time: 'About the same',
  core_problems: ['No problems'],
};

describe('pilot feedback — which week', () => {
  it('counts week 1 from the start date and stops after the last week', () => {
    expect(pilotWeekFor('2026-12-07', 6, new Date('2026-12-06T12:00:00Z'))).toBeNull();
    expect(pilotWeekFor('2026-12-07', 6, new Date('2026-12-07T08:00:00Z'))).toBe(1);
    expect(pilotWeekFor('2026-12-07', 6, new Date('2026-12-13T23:00:00Z'))).toBe(1);
    expect(pilotWeekFor('2026-12-07', 6, new Date('2026-12-14T00:30:00Z'))).toBe(2);
    expect(pilotWeekFor('2026-12-07', 6, new Date('2027-01-17T12:00:00Z'))).toBe(6);
    expect(pilotWeekFor('2026-12-07', 6, new Date('2027-01-18T12:00:00Z'))).toBeNull();
  });
});

describe('pilot feedback — the right role gets the right week', () => {
  it('serves 4 core + 2 role + closing in a normal week', () => {
    const s = resolveSurvey('TEAM_LEADER', 1)!;
    expect(s.questions.map((q) => q.id)).toEqual([
      'core_ease', 'core_double_recording', 'core_time', 'core_problems',
      'tl_w1_my_work_visible', 'tl_w1_record_concern', 'closing_fix_one_thing',
    ]);
  });
  it('adds the mid-pilot check in week 3 and keeps core IDs stable', () => {
    const s = resolveSurvey('registered-manager', 3)!;
    expect(s.role).toBe('REGISTERED_MANAGER');
    expect(s.questions.slice(0, 4).map((q) => q.id)).toEqual(['core_ease', 'core_double_recording', 'core_time', 'core_problems']);
    expect(s.questions.map((q) => q.id)).toContain('mid_pilot_keep_using');
  });
  it('uses the role-specific week-6 closing prompt', () => {
    const tl = resolveSurvey('TEAM_LEADER', 6)!;
    expect(tl.questions[tl.questions.length - 1].prompt).toMatch(/helping you spot or follow up/);
    const ri = resolveSurvey('RESPONSIBLE_INDIVIDUAL', 6)!;
    expect(ri.questions.map((q) => q.id)).toContain('end_cqc_confidence');
  });
  it('gives nothing to roles outside the pilot or weeks outside the bank', () => {
    expect(resolveSurvey('ADMIN', 1)).toBeNull();
    expect(resolveSurvey('TEAM_LEADER', 7)).toBeNull();
    expect(normaliseRole('SUPPORT_WORKER')).toBeNull();
  });
  it('resolves shared option sets', () => {
    const q = resolveSurvey('DIRECTOR', 1)!.questions.find((x) => x.id === 'dir_w1_services_visible')!;
    expect(q.options).toEqual(['Yes', 'Partly', 'No', "Didn't come up this week"]);
  });
});

describe('pilot feedback — answer checking', () => {
  const s = resolveSurvey('TEAM_LEADER', 1)!;

  it('accepts a complete survey and drops unknown keys', () => {
    const r = validateAnswers(s, { ...coreOk, tl_w1_my_work_visible: 'Yes', tl_w1_record_concern: 'Partly', tl_w1_record_concern__followup: 'Choosing the person', junk: 'x' } as any);
    expect(r.ok).toBe(true);
    expect(r.clean).not.toHaveProperty('junk');
    expect(r.clean.tl_w1_record_concern__followup).toBe('Choosing the person');
    expect(r.flagged).toBe(false);
  });
  it('requires core and role answers but not the closing comment', () => {
    const r = validateAnswers(s, { ...coreOk, tl_w1_my_work_visible: 'Yes' });
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/tl_w1_record_concern/);
    expect(r.errors.join(' ')).not.toMatch(/closing/);
  });
  it('ends the survey when the user did not use Ordin Core', () => {
    const r = validateAnswers(s, { core_ease: "I didn't use Ordin Core this week", core_ease__followup: 'Access problem', closing_fix_one_thing: 'ignored' });
    expect(r.ok).toBe(true);
    expect(r.clean).toEqual({ core_ease: "I didn't use Ordin Core this week", core_ease__followup: 'Access problem' });
  });
  it('rejects answers that are not offered, and "No problems" combined with a problem', () => {
    expect(validateAnswers(s, { ...coreOk, core_time: 'Forever', tl_w1_my_work_visible: 'Yes', tl_w1_record_concern: 'Yes' }).ok).toBe(false);
    expect(validateAnswers(s, { ...coreOk, core_problems: ['No problems', 'Slow to load'], tl_w1_my_work_visible: 'Yes', tl_w1_record_concern: 'Yes' }).ok).toBe(false);
  });
  it('flags serious faults for the top of the inbox', () => {
    const r = validateAnswers(s, { ...coreOk, core_problems: ['Information wrong or missing'], core_problems__followup: 'My Work', tl_w1_my_work_visible: 'Yes', tl_w1_record_concern: 'Yes' });
    expect(r.ok).toBe(true);
    expect(r.flagged).toBe(true);
  });
  it('ignores a follow-up that was not triggered', () => {
    const r = validateAnswers(s, { ...coreOk, tl_w1_my_work_visible: 'Yes', tl_w1_my_work_visible__followup: 'stale', tl_w1_record_concern: 'Yes' });
    expect(r.clean).not.toHaveProperty('tl_w1_my_work_visible__followup');
  });
});

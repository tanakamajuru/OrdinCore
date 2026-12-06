import React, { useMemo, useState } from 'react';
import { View, Pressable } from 'react-native';
import { useNavigation, useRoute } from '@react-navigation/native';
import { api } from '@/api/client';
import { useTheme } from '@/theme/ThemeProvider';
import { radius } from '@/theme/tokens';
import { Screen, Card, Text, Button, TextArea, Field, Banner } from '@/components/ui';

/**
 * Pilot weekly feedback on the phone (5 Dec 2026 brief §5) — same API and questions as the web:
 * one question per screen, tap answers, follow-up only when triggered, answers kept on failure.
 */
type Q = {
  id: string; prompt: string; type: 'single' | 'multi' | 'text'; options?: string[]; exclusive?: string[];
  optional?: boolean; endSurveyWhen?: string[];
  followUp?: { when?: string[]; whenAnyExcept?: string[]; prompt: string; type: 'text' | 'single'; options?: string[] };
};
type Survey = { title: string; intro: string; questions: Q[] };

const asList = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [String(v)] : []);
const triggered = (q: Q, a: unknown) => {
  const p = asList(a);
  if (!q.followUp || !p.length) return false;
  if (q.followUp.when) return p.some(x => q.followUp!.when!.includes(x));
  if (q.followUp.whenAnyExcept) return p.some(x => !q.followUp!.whenAnyExcept!.includes(x));
  return false;
};

export function PilotFeedbackScreen() {
  const nav = useNavigation<any>();
  const route = useRoute<any>();
  const { c } = useTheme();
  const survey: Survey = route.params?.survey;
  const week: number = route.params?.week;
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({});
  const [i, setI] = useState(-1);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const visible = useMemo(() => {
    const out: Q[] = [];
    for (const q of survey?.questions || []) {
      out.push(q);
      if (q.endSurveyWhen && asList(answers[q.id]).some(p => q.endSurveyWhen!.includes(p))) break;
    }
    return out;
  }, [survey, answers]);

  if (!survey) return <Screen><Text>No survey to show.</Text></Screen>;
  const q = i >= 0 ? visible[i] : null;
  const isLast = i === visible.length - 1;
  const answered = (x: Q) => x.optional || x.type === 'text' || asList(answers[x.id]).length > 0;
  const set = (k: string, v: string | string[]) => setAnswers(a => ({ ...a, [k]: v }));
  const toggle = (x: Q, opt: string) => {
    const cur = asList(answers[x.id]);
    let next = cur.includes(opt) ? cur.filter(o => o !== opt) : [...cur, opt];
    if (x.exclusive?.includes(opt) && !cur.includes(opt)) next = [opt];
    else if (!x.exclusive?.includes(opt)) next = next.filter(o => !x.exclusive?.includes(o));
    set(x.id, next);
  };

  const submit = async () => {
    setSaving(true); setError(null);
    try {
      const payload: Record<string, string | string[]> = {};
      for (const x of visible) {
        if (answers[x.id] != null && answers[x.id] !== '') payload[x.id] = answers[x.id];
        const f = answers[`${x.id}__followup`];
        if (triggered(x, answers[x.id]) && f) payload[`${x.id}__followup`] = f;
      }
      await api.post('/pilot-feedback/responses', { pilot_week: week, answers: payload });
      setDone(true);
    } catch (e: any) {
      setError(e?.message || "Couldn't send your answers.");
    } finally { setSaving(false); }
  };

  const Option = ({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) => (
    <Pressable onPress={onPress} style={{ borderWidth: 2, borderColor: selected ? c.accent : c.line, backgroundColor: selected ? c.accentTint : c.card, borderRadius: radius.md, paddingVertical: 12, paddingHorizontal: 14 }}>
      <Text weight={selected ? '700' : '400'} color={selected ? c.accent : c.ink}>{label}</Text>
    </Pressable>
  );

  return (
    <Screen>
      <Text size={12} weight="700" color={c.accent}>WEEK {week} PILOT FEEDBACK</Text>
      <Text size={12} color={c.muted}>{survey.title}{q && !done ? ` · ${i + 1} of ${visible.length}` : ''}</Text>
      <Card>
        {done ? (
          <View style={{ gap: 8 }}>
            <Text weight="700" size={16}>Thank you — received.</Text>
            <Text color={c.muted}>Your answers go to the pilot team. See you next week.</Text>
            <Button title="Done" onPress={() => nav.goBack()} />
          </View>
        ) : !q ? (
          <View style={{ gap: 12 }}>
            <Text>{survey.intro}</Text>
            <Button title="Start" onPress={() => setI(0)} />
          </View>
        ) : (
          <View style={{ gap: 10 }}>
            <Text weight="700" size={15}>{q.prompt}{q.optional ? ' (optional)' : ''}</Text>
            {q.type === 'text' ? (
              <TextArea value={String(answers[q.id] || '')} onChangeText={(t: string) => set(q.id, t.slice(0, 500))} placeholder="Short answer — please no names or care details" />
            ) : (q.options || []).map(opt => (
              <Option key={opt} label={`${q.type === 'multi' ? (asList(answers[q.id]).includes(opt) ? '☑ ' : '☐ ') : ''}${opt}`}
                selected={asList(answers[q.id]).includes(opt)}
                onPress={() => (q.type === 'multi' ? toggle(q, opt) : set(q.id, opt))} />
            ))}
            {triggered(q, answers[q.id]) && q.followUp && (
              <View style={{ gap: 8, marginTop: 6 }}>
                <Text weight="600">{q.followUp.prompt} (optional)</Text>
                {q.followUp.type === 'single'
                  ? (q.followUp.options || []).map(opt => (
                      <Option key={opt} label={opt} selected={answers[`${q.id}__followup`] === opt} onPress={() => set(`${q.id}__followup`, opt)} />
                    ))
                  : <Field value={String(answers[`${q.id}__followup`] || '')} onChangeText={(t: string) => set(`${q.id}__followup`, t.slice(0, 500))} />}
              </View>
            )}
            {error && <Banner tone="block" title="Not sent">{`${error} Your answers are kept — tap Retry.`}</Banner>}
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 6 }}>
              <Button tone="ghost" title="Back" onPress={() => setI(n => n - 1)} style={{ flex: 1 }} />
              {isLast
                ? <Button title={error ? 'Retry' : 'Submit'} loading={saving} disabled={!answered(q)} onPress={submit} style={{ flex: 1 }} />
                : <Button title="Next" disabled={!answered(q)} onPress={() => setI(n => n + 1)} style={{ flex: 1 }} />}
            </View>
          </View>
        )}
      </Card>
    </Screen>
  );
}

export default PilotFeedbackScreen;

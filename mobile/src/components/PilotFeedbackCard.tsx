import React, { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import { api } from '@/api/client';
import { useTheme } from '@/theme/ThemeProvider';
import { radius } from '@/theme/tokens';
import { Text, Button } from './ui';

/**
 * "Week N pilot feedback" card for the phone (5 Dec 2026 brief §5). Renders nothing unless a
 * survey is due for this user this week. "Remind me later" is allowed twice per week (server-
 * enforced); after that the card stays but the button goes.
 */
const shownThisSession = new Set<string>(); // log "shown" once per app session per pilot week

export function PilotFeedbackCard() {
  const { c } = useTheme();
  const nav = useNavigation<any>();
  const [cur, setCur] = useState<any>(null);
  const [hidden, setHidden] = useState(false);
  const alive = useRef(true);

  const load = async () => {
    try {
      // api.get returns json.data, or the whole body when data is null — so check for a survey.
      const d: any = await api.get('/pilot-feedback/current');
      if (!alive.current) return;
      if (!d?.survey) { setCur(null); return; }
      setCur(d);
      const key = `${d.programme_id}:${d.week}`;
      if (!shownThisSession.has(key)) {
        shownThisSession.add(key);
        api.post('/pilot-feedback/events', { event: 'shown' }).catch(() => undefined);
      }
    } catch { /* optional — never surface an error */ }
  };

  useEffect(() => {
    alive.current = true;
    load();
    // Re-check when returning from the survey so the card disappears after submitting.
    const unsub = nav.addListener?.('focus', load);
    return () => { alive.current = false; unsub?.(); };
  }, []);

  if (!cur || hidden) return null;

  const remindLater = async () => {
    try { await api.post('/pilot-feedback/events', { event: 'remind_later' }); } catch { /* ignore */ }
    setHidden(true);
  };

  return (
    <View style={{ backgroundColor: c.accentTint, borderWidth: 1, borderColor: c.accent + '55', borderRadius: radius.md, padding: 12, gap: 10 }}>
      <View style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
        <Feather name="message-square" size={18} color={c.accent} />
        <View style={{ flex: 1 }}>
          <Text weight="700" color={c.accent}>Week {cur.week} pilot feedback</Text>
          <Text size={12} color={c.muted}>How did Ordin Core work for you this week? About 3 minutes.</Text>
        </View>
      </View>
      <View style={{ flexDirection: 'row', gap: 10 }}>
        {cur.can_remind_later && <Button tone="ghost" title="Remind me later" onPress={remindLater} style={{ flex: 1 }} />}
        <Button title="Start" onPress={() => nav.navigate('PilotFeedback', { survey: cur.survey, week: cur.week })} style={{ flex: 1 }} />
      </View>
    </View>
  );
}

export default PilotFeedbackCard;

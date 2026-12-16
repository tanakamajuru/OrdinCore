import React from 'react';
import { View, Pressable } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import { useAuth } from '@/auth/AuthContext';
import { useTheme } from '@/theme/ThemeProvider';
import { useApi } from '@/api/useApi';
import { radius } from '@/theme/tokens';
import { Screen, Row, Avatar, Text, Button, Loading } from '@/components/ui';
import { OutstandingBanner } from '@/components/OutstandingBanner';
import { PilotFeedbackCard } from '@/components/PilotFeedbackCard';
import { BoardHeader, Metrics, SectionTitle, StatusList, Checklist, PercentDonut, BoardButton, BoardItem, Tone } from '@/components/board';
import { MultiLineChart } from '@/components/MultiLineChart';
import { isOpenEscalation as isOpen } from '@/api/governanceStatus';

const arr = (v: any): any[] => (Array.isArray(v) ? v : v?.data || v?.pulses || v?.actions || v?.escalations || v?.risks || []);
const sevOf = (r: any) => String(r.severity || r.risk_rating || r.current_severity || '').toLowerCase();
const isDone = (a: any) => /complete|done|cancel/i.test(a.status || '');
const domainOf = (s: any) => (Array.isArray(s.risk_domain) ? s.risk_domain[0] : s.risk_domain || s.governance_domain || s.category || 'Other');
const today = () => new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
const THEME_TONES: Tone[] = ['red', 'amber', 'green', 'purple', 'blue'];

const compliancePct = (signals: any[], actions: any[], escs: any[]) => {
  const r = [
    signals.length ? signals.filter((s) => /review|link|closed|valid/i.test(s.review_status || '')).length / signals.length : 1,
    actions.length ? actions.filter(isDone).length / actions.length : 1,
    escs.length ? escs.filter((e) => !isOpen(e)).length / escs.length : 1,
  ];
  return Math.round((r.reduce((a, b) => a + b, 0) / r.length) * 100);
};

/* 1 — Director Overview */
export function DirectorOverviewScreen() {
  const nav = useNavigation<any>();
  // Parity + doctrine: a plain-language governance POSITION from the web's governance-health
  // read-model (no composite "Compliance %"), and attention counts from /my-work so they tally.
  const gh = useApi<any>('/interventions/governance-health');
  const mw = useApi<any>('/my-work');
  const loading = gh.loading && !gh.data;
  const health = gh.data?.data?.health ?? gh.data?.health ?? null;
  const position = health == null ? 'Assessing' : health >= 75 ? 'Stable' : health >= 50 ? 'Attention required' : 'Concern';
  const posTone: Tone = (health == null ? 'slate' : health >= 75 ? 'green' : health >= 50 ? 'amber' : 'red') as Tone;
  const items: any[] = mw.data?.items ?? mw.data?.data?.items ?? [];
  const byKey = (k: string) => items.find((i: any) => i.key === k);
  const n = (v: any) => Number(v || 0);

  if (loading) return <Screen><Loading /></Screen>;
  return (
    <Screen refreshing={gh.loading} onRefresh={() => { gh.refetch(); mw.refetch(); }}>
      <BoardHeader title="Governance Position" subtitle={`All services · Today, ${today()}`} />
      <PilotFeedbackCard />
      <OutstandingBanner onPress={() => nav.navigate('MyWork')} />
      <StatusList items={[{ title: 'Governance position', value: position, tone: posTone }]} />
      <Text size={11.5} muted>This is the organisation-wide position across all services{health != null ? ` (governance health ${Math.round(health)})` : ''} — separate from your personal tasks below. The reasons sit in the evidence: open Reviews and Trends.</Text>
      <SectionTitle>Requires your attention</SectionTitle>
      {(() => {
        const val = n(byKey('weekly_validation')?.count);
        const acts = n(byKey('actions')?.emphasis ?? byKey('actions')?.count);
        return <>
          <Metrics items={[
            { value: val, label: 'Reviews to validate', tone: 'amber', onPress: val > 0 ? () => nav.navigate('DirectorReviews') : undefined },
            { value: acts, label: 'My overdue actions', tone: 'red', onPress: acts > 0 ? () => nav.navigate('MyWork') : undefined },
          ]} />
          {val === 0 && <Text size={11.5} muted>No reviews are awaiting your validation.</Text>}
          {val === 0 && acts === 0 && <Text size={11.5} muted>No personal task is outstanding — this does not mean there are no unresolved concerns across services. Check the position above, Reviews and Trends.</Text>}
        </>;
      })()}
      <BoardButton label="Validate weekly reviews" icon="check-circle" onPress={() => nav.navigate('DirectorReviews')} />
      <BoardButton label="Cross-service trends" onPress={() => nav.navigate('Trends')} />
    </Screen>
  );
}

/* 2 — Cross-Service Trends (mirrors the web Trends: labelled multi-house trajectory + daily
   risk + weekly incident/escalation/safeguarding volumes, from /analytics/trends). */
export function DirectorTrendsScreen() {
  const { data, loading, refetch } = useApi<any>('/analytics/trends');
  const t = (data && typeof data === 'object' ? (data.data ?? data) : {}) as any;

  const crossHouse = t.crossHouseRisk || {};
  const houseNames: string[] = crossHouse.houses || [];
  const houseTrends: any[] = crossHouse.trends || [];

  const history = useApi<any>('/analytics/cross-service-risk-trajectory?days=30');
  const observations: any[] = history.data?.data?.observations ?? history.data?.observations ?? [];
  const latest = [...observations].reverse().find(o => Array.isArray(o.services));

  // Friendly keys for the daily-risk chart legend.
  const daily = (t.dailyRisk || []).map((d: any) => ({ date: d.date, Daily: d.dailyBurden, '7-day avg': d.movingAvg }));

  const esc = t.escalation || { currentWeek: 0, total: 0, average: 0 };
  const sg = t.safeGuarding || { currentWeek: 0, total: 0, average: 0 };

  return (
    <Screen refreshing={loading || history.loading} onRefresh={() => { refetch(); history.refetch(); }}>
      <BoardHeader title="Cross-Service Trends" subtitle="Last 6 weeks · all services" />

      <SectionTitle>Cross-Service Recorded Signal Burden</SectionTitle>
      <MultiLineChart data={houseTrends} series={houseNames} xKey="date" height={210}
        empty="No recorded signal burden in this period." />

      <SectionTitle>Daily recorded signal burden</SectionTitle>
      <MultiLineChart data={daily} series={['Daily', '7-day avg']} xKey="date" height={180}
        empty="No signals in the last 30 days." />

      <SectionTitle>Cross-Service Risk Trajectory</SectionTitle>
      <Text size={11.5} muted>Latest recorded active-risk directions. Open web Trends for historical charts, filters and risk links. Counts are not scores or proof of improvement.</Text>
      {history.error ? <Text muted>Trajectory history unavailable.</Text> : latest ?
        <><Text muted>{latest.date} · {observations.filter(o=>Array.isArray(o.services)).length} of 30 days captured</Text>
          <StatusList items={latest.services.map((s:any)=>({
            title:s.name,
            value:`${s.risks.filter((r:any)=>r.direction==='Deteriorating').length} deteriorating · ${s.risks.filter((r:any)=>r.direction==='Stable').length} stable · ${s.risks.filter((r:any)=>r.direction==='Improving').length} improving · ${s.risks.filter((r:any)=>r.direction==='Insufficient evidence').length} insufficient`,
          }))} /></> : <Text muted>{history.loading?'Loading…':'No captured history yet.'}</Text>}

      <SectionTitle>Weekly volumes</SectionTitle>
      <Metrics items={[
        { value: esc.currentWeek ?? 0, label: 'Escalations this week', tone: 'amber' },
        { value: esc.total ?? 0, label: 'Escalations (6 wks)' },
        { value: sg.currentWeek ?? 0, label: 'Safeguarding this week', tone: 'red' },
        { value: sg.total ?? 0, label: 'Safeguarding (6 wks)' },
      ]} />
    </Screen>
  );
}

/* 3 — Recurring Cross-Site Themes */
export function DirectorThemesScreen() {
  // Parity + doctrine: use the web's real cross-service themes (recurrence across 2+ services
  // with a computed trajectory) — NOT an on-device frequency count of signal categories.
  const { data, loading, refetch } = useApi<any>('/interventions/themes');
  const themes: any[] = data?.themes ?? data?.data ?? (Array.isArray(data) ? data : []);
  const items: BoardItem[] = themes.slice(0, 10).map((t: any) => {
    const dir = t.trajectory?.direction;
    return {
      title: t.theme,
      value: `${t.services || 0} service${(t.services || 0) === 1 ? '' : 's'} · ${t.trajectory?.label || 'Stable'}`,
      tone: (dir === 'Deteriorating' ? 'red' : dir === 'Improving' ? 'green' : 'amber') as Tone,
    };
  });
  return (
    <Screen refreshing={loading} onRefresh={refetch}>
      <BoardHeader title="Recurring Cross-Service Themes" subtitle="Recurrence across two or more services" />
      {loading && !data ? <Loading /> : <StatusList items={items} empty="No cross-service themes yet." />}
    </Screen>
  );
}

/* 4 — Governance Overview */
export function DirectorGovernanceScreen() {
  const nav = useNavigation<any>();
  // Parity + doctrine: expose the actual governance WORKLOAD from /my-work (the same figures
  // as the web) rather than a synthetic "On track %".
  const mw = useApi<any>('/my-work');
  const loading = mw.loading && !mw.data;
  const items: any[] = mw.data?.items ?? mw.data?.data?.items ?? [];
  const toneOf = (t: string): Tone => (t === 'red' ? 'red' : t === 'amber' ? 'amber' : t === 'blue' ? 'blue' : t === 'emerald' ? 'green' : 'slate') as Tone;
  const row = (key: string, label: string, onPress?: () => void): BoardItem | null => {
    const it = items.find((i: any) => i.key === key);
    return it ? { title: label, value: String(it.count), tone: toneOf(it.tone), onPress } : null;
  };
  const workload = [
    row('weekly_validation', 'Weekly reviews awaiting validation', () => nav.navigate('DirectorReviews')),
    // Must open the exact underlying work, not just show a count (Director Mobile My Work
    // Navigation correction, 13 Oct 2026). My Work is the same canonical queue the count derives from.
    row('actions', 'My assigned actions requiring attention', () => nav.navigate('MyWork')),
  ].filter(Boolean) as BoardItem[];

  if (loading) return <Screen><Loading /></Screen>;
  return (
    <Screen refreshing={mw.loading} onRefresh={mw.refetch}>
      <BoardHeader title="Governance Overview" subtitle="The governance workload across services" />
      <StatusList items={workload} empty="No outstanding governance assurance work." />
      <BoardButton label="Validate weekly reviews" icon="check-circle" onPress={() => nav.navigate('DirectorReviews')} />
      <BoardButton label="View reports" icon="file-text" onPress={() => nav.navigate('DirectorReports')} />
    </Screen>
  );
}

/* 5 — Strategic Reports (open live on-device summaries, like the RM reports) */
export function DirectorReportsScreen() {
  const nav = useNavigation<any>();
  const reports: { title: string; type: string; meta: string }[] = [
    { title: '30-day governance summary', type: 'monthly', meta: 'Last 30 days across all services' },
    { title: '7-day governance summary', type: 'weekly', meta: 'Last 7 days' },
    { title: 'Signals by domain', type: 'signals-domain', meta: 'Where signals are coming from' },
    { title: 'Actions by status', type: 'actions-status', meta: 'To do · done · overdue' },
    { title: 'Escalations report', type: 'escalations', meta: 'Open · overdue · closed' },
  ];
  const items: BoardItem[] = reports.map((r) => ({
    title: r.title, meta: r.meta, tone: 'neutral',
    onPress: () => nav.navigate('ReportDetail', { type: r.type, title: r.title }),
  }));
  return (
    <Screen>
      <BoardHeader title="Strategic Reports" />
      <StatusList items={items} />
    </Screen>
  );
}

/* More — hub */
export function DirectorMoreScreen() {
  const { c } = useTheme();
  const nav = useNavigation<any>();
  const { user, logout } = useAuth();
  const name = `${user?.first_name || ''} ${user?.last_name || ''}`.trim() || 'You';
  const inits = `${(user?.first_name?.[0] || '')}${(user?.last_name?.[0] || '')}`.toUpperCase() || '·';
  const items: { icon: any; label: string; sub: string; go: () => void }[] = [
    { icon: 'pie-chart', label: 'Governance Overview', sub: 'This month', go: () => nav.navigate('DirectorGovernance') },
    { icon: 'file-text', label: 'Strategic Reports', sub: 'Board-ready packs', go: () => nav.navigate('DirectorReports') },
    { icon: 'user', label: 'Profile', sub: 'Account & security', go: () => nav.navigate('Profile') },
  ];
  return (
    <Screen>
      <Row gap={12} style={{ paddingVertical: 4 }}>
        <Avatar initials={inits} />
        <View style={{ flex: 1 }}><Text size={17} weight="700">{name}</Text><Text size={12.5} muted>Director</Text></View>
      </Row>
      <View style={{ backgroundColor: c.card, borderWidth: 1, borderColor: c.line, borderRadius: radius.lg, overflow: 'hidden' }}>
        {items.map((it, i) => (
          <Pressable key={it.label} onPress={it.go} style={{ flexDirection: 'row', alignItems: 'center', gap: 13, padding: 14, borderTopWidth: i ? 1 : 0, borderTopColor: c.lineSoft }}>
            <View style={{ width: 36, height: 36, borderRadius: radius.md, backgroundColor: c.accentTint, alignItems: 'center', justifyContent: 'center' }}>
              <Feather name={it.icon} size={17} color={c.accent} />
            </View>
            <View style={{ flex: 1 }}><Text size={14.5} weight="600">{it.label}</Text><Text size={11.5} muted>{it.sub}</Text></View>
            <Feather name="chevron-right" size={18} color={c.faint} />
          </Pressable>
        ))}
      </View>
      <Button title="Log out" tone="block" icon="log-out" onPress={() => logout()} style={{ marginTop: 6 }} />
    </Screen>
  );
}

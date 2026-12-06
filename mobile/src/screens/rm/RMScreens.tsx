import React, { useState } from 'react';
import { View, Pressable } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useNavigation, useRoute } from '@react-navigation/native';
import { useAuth } from '@/auth/AuthContext';
import { useTheme } from '@/theme/ThemeProvider';
import { useApi } from '@/api/useApi';
import { radius } from '@/theme/tokens';
import { Screen, Row, Chip, Avatar, Text, Button, Field, Loading, ErrorNote } from '@/components/ui';
import { OutstandingBanner } from '@/components/OutstandingBanner';
import { PilotFeedbackCard } from '@/components/PilotFeedbackCard';
import { BoardHeader, Metrics, SectionTitle, StatusList, Checklist, DetailCard, PercentDonut, BoardButton, BoardItem, Tone } from '@/components/board';
import { isOpenEscalation as isOpen } from '@/api/governanceStatus';

const arr = (v: any): any[] => (Array.isArray(v) ? v : v?.data || v?.pulses || v?.actions || v?.escalations || v?.risks || v?.houses || []);
const sevOf = (r: any) => String(r.severity || r.risk_rating || r.current_severity || r.risk_level || '').toLowerCase();
const isDone = (a: any) => /complete|done|cancel/i.test(a.status || '');
const isOverdue = (a: any) => /overdue/i.test(a.status || '') || (a.due_date && new Date(a.due_date) < new Date() && !isDone(a));
const ago = (x?: string) => {
  if (!x) return '';
  const days = Math.floor((Date.now() - new Date(x).getTime()) / 86400000);
  return days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : `${days} days ago`;
};
const riskTone = (r: any): Tone => (/(high|critical)/.test(sevOf(r)) ? 'red' : /(med|mod)/.test(sevOf(r)) ? 'amber' : 'green');
const today = () => new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
const dateKey = (value?: string) => value ? String(value).slice(0, 10) : '';
const riskDate = (value?: string) => value ? new Date(`${dateKey(value)}T12:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '';

/* 1 — RM Dashboard */
export function RMDashboardScreen() {
  const nav = useNavigation<any>();
  const { user } = useAuth();
  // Numbers come from the authoritative read-models (/my-work, /rm/counts). The layout matches
  // the RM design: a personal greeting, "Needs your attention" as a drill-through list, and the
  // governance pipeline below. /my-work only includes items that actually need attention.
  const mw = useApi<any>('/my-work');
  const counts = useApi<any>('/rm/counts');
  const loading = mw.loading && !mw.data;
  const refetch = () => { mw.refetch(); counts.refetch(); };

  const items: any[] = mw.data?.items ?? mw.data?.data?.items ?? [];
  const byKey = (k: string) => items.find((i: any) => i.key === k);
  const cts: any = counts.data?.data ?? counts.data ?? {};
  const n = (v: any) => Number(v || 0);
  const hr = new Date().getHours();
  const greet = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';

  const attention: BoardItem[] = ([
    byKey('escalations') && { title: 'Escalations awaiting response', value: String(n(byKey('escalations')?.count)), tone: 'red', onPress: () => nav.navigate('RMEscalations') },
    byKey('signals') && { title: 'Signals awaiting review', value: String(n(byKey('signals')?.count)), tone: 'amber', onPress: () => nav.navigate('RMSignalQueue', { tab: 'needs' }) },
    n(byKey('actions')?.emphasis) > 0 && { title: 'Overdue actions', value: String(n(byKey('actions')?.emphasis)), tone: 'red', onPress: () => nav.navigate('RMMyActions') },
    byKey('effectiveness') && { title: 'Effectiveness reviews due', value: String(n(byKey('effectiveness')?.count)), tone: 'blue', onPress: () => nav.navigate('RMActionsList', { lens: 'effectiveness' }) },
    byKey('weekly') && { title: 'Weekly governance', value: 'Due', tone: 'slate', onPress: () => nav.navigate('RMWeeklyReview') },
  ].filter(Boolean) as BoardItem[]);

  if (loading) return <Screen><Loading /></Screen>;
  return (
    <Screen refreshing={mw.loading} onRefresh={refetch}>
      <BoardHeader title={`${greet}${user?.first_name ? `, ${user.first_name}` : ''}`} subtitle={`Registered Manager · ${today()}`} />
      <PilotFeedbackCard />
      <OutstandingBanner onPress={() => nav.navigate('RMMyActions')} />
      <SectionTitle>Needs your attention</SectionTitle>
      <StatusList items={attention} empty="You're all caught up — nothing needs your decision." />
      <SectionTitle>Governance pipeline</SectionTitle>
      <StatusList
        items={[
          { title: 'Patterns', value: String(n(cts.patterns)), tone: 'amber', onPress: () => nav.navigate('RMPatterns') },
          { title: 'Risks', value: String(n(cts.risks)), tone: 'red', onPress: () => nav.navigate('RMRiskRegister', { tab: 'open' }) },
          // "My actions" = actions assigned to me (count and list both personal), so the number
          // matches what opens. The whole-service actions view lives in the Action Tracker.
          { title: 'My actions', value: String(n(byKey('actions')?.count)), tone: 'blue', onPress: () => nav.navigate('RMMyActions') },
        ]}
        button="View risk register" onButton={() => nav.navigate('RMRiskRegister')}
      />
    </Screen>
  );
}

/* 2 — Risk Register */
export function RMRiskRegisterScreen() {
  const nav = useNavigation<any>();
  const route = useRoute<any>();
  const params = route.params || {};
  const { data, loading, error, refetch } = useApi<any>('/risks/oversight-summary');
  const [tab, setTab] = useState<'all' | 'high' | 'open' | 'closed'>(params.tab || 'all');
  const [closedMonth, setClosedMonth] = useState('all');
  // Free-text filter — matches house/service name OR a date (e.g. "grafton", "jul", "16/07").
  const [q, setQ] = useState<string>(params.house || '');

  // Apply an incoming deep-link filter (from the dashboard risk summary or house overview) once.
  React.useEffect(() => { if (params.tab) setTab(params.tab); }, [params.tab]);
  React.useEffect(() => { if (params.house != null) setQ(params.house); }, [params.house]);

  const summary = data?.data ?? data;
  const all: any[] = Array.isArray(summary?.all) ? summary.all : [];
  const closed: any[] = Array.isArray(summary?.closed) ? summary.closed : [];
  const open: any[] = [...(Array.isArray(summary?.active) ? summary.active : []), ...(Array.isArray(summary?.strategic) ? summary.strategic : [])];
  const high = all.filter((r) => /(high|critical)/.test(sevOf(r)));
  const closedIds = new Set(closed.map((r) => r.id));
  const closedMonths = [...new Set(closed.map((r) => dateKey(r.closed_at).slice(0, 7)).filter(Boolean))].sort((a, b) => b.localeCompare(a));
  const monthName = (month: string) => new Date(`${month}-01T12:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  let shown = tab === 'high' ? high : tab === 'open' ? open : tab === 'closed' ? closed : all;
  if (tab === 'closed' && closedMonth !== 'all') shown = shown.filter((r) => dateKey(r.closed_at).startsWith(closedMonth));
  const beforeTextFilter = shown.length;

  const needle = q.trim().toLowerCase();
  if (needle) {
    shown = shown.filter((r) => {
      const house = String(r.service || r.house_name || r.service_name || '').toLowerCase();
      const when = [r.updated_at, r.lastUpdated, r.created_at, r.closed_at, r.reviewDate]
        .filter(Boolean).map((value) => `${value} ${riskDate(value)}`).join(' ').toLowerCase();
      return house.includes(needle) || when.includes(needle) || String(r.concern || r.title || '').toLowerCase().includes(needle);
    });
  }

  const trajLabel = (t?: string) => { const s = String(t || '').toLowerCase(); return /deteriorat|escalat|worsen/.test(s) ? 'Deteriorating' : /improv/.test(s) ? 'Improving' : s ? 'Stable' : ''; };
  const items: BoardItem[] = shown.map((r) => {
    const sev = String(r.severity || r.risk_rating || r.current_severity || '');
    const traj = trajLabel(r.trajectory || r.trend);
    const isClosed = closedIds.has(r.id);
    const reviewDate = r.reviewDate || r.next_review_date || r.review_due_date || r.nextReview;
    const reviewKey = dateKey(reviewDate);
    const reviewState = String(r.reviewState || '').toUpperCase();
    const due = !isClosed && (reviewState === 'DUE' || reviewState === 'OVERDUE'
      || (!!reviewKey && reviewKey <= new Date().toISOString().slice(0, 10) && reviewState !== 'UNDER_REVIEW'));
    const overdue = reviewState === 'OVERDUE' || (due && reviewKey < new Date().toISOString().slice(0, 10));
    const lastActivity = r.lastUpdated || r.updated_at || r.created_at;
    const metaParts = [r.service || r.house_name || r.service_name, sev, traj].filter(Boolean);
    if (isClosed) metaParts.push(r.closed_at ? `Closed ${riskDate(r.closed_at)}` : 'Closed date unavailable');
    else {
      metaParts.push(reviewDate ? `Review ${riskDate(reviewDate)}` : 'Review date not set');
      if (lastActivity) metaParts.push(ago(lastActivity));
    }
    return {
      title: r.concern || r.title || r.risk_title || r.theme || 'Risk',
      meta: metaParts.join(' · '),
      metaTone: due ? 'red' : !isClosed && !reviewDate ? 'amber' : undefined,
      value: due ? (overdue ? 'Overdue' : 'Due') : reviewState === 'UNDER_REVIEW' ? 'Under review' : undefined,
      valueTone: due ? 'red' : reviewState === 'UNDER_REVIEW' ? 'blue' : undefined,
      tone: riskTone(r),
      onPress: () => nav.navigate('RiskDetail', { risk: r }),
    };
  });
  return (
    <Screen refreshing={loading} onRefresh={refetch}>
      <BoardHeader title="Risk Register" />
      <Row gap={7}>
        <Chip label={`All · ${all.length}`} active={tab === 'all'} onPress={() => setTab('all')} />
        <Chip label={`High · ${high.length}`} active={tab === 'high'} onPress={() => setTab('high')} />
        <Chip label={`Open · ${open.length}`} active={tab === 'open'} onPress={() => setTab('open')} />
        <Chip label={`Closed · ${closed.length}`} active={tab === 'closed'} onPress={() => setTab('closed')} />
      </Row>
      {tab === 'closed' && closedMonths.length > 0 && <View>
        <Text size={11.5} muted style={{ marginBottom: 5 }}>Closed month</Text>
        <Row gap={7} style={{ flexWrap: 'wrap' }}>
          <Chip label="All months" active={closedMonth === 'all'} onPress={() => setClosedMonth('all')} />
          {closedMonths.map((month) => <Chip key={month} label={monthName(month)} active={closedMonth === month} onPress={() => setClosedMonth(month)} />)}
        </Row>
      </View>}
      {/* Search by house or date */}
      <View>
        <Field value={q} onChangeText={setQ} placeholder="Filter by site or date…" autoCapitalize="none" />
        {!!needle && (
          <Row style={{ marginTop: 4 }} gap={6}>
            <Text size={11.5} muted>Showing {shown.length} of {beforeTextFilter}</Text>
            <Pressable onPress={() => setQ('')} hitSlop={6}><Text size={11.5} weight="600" color="#2f6cb5">clear</Text></Pressable>
          </Row>
        )}
      </View>
      {loading && !data ? <Loading /> : error ? <ErrorNote message={error} onRetry={refetch} /> : (
        <StatusList key={`${tab}:${closedMonth}`} items={items} empty={tab === 'closed' && closedMonth !== 'all' ? `No risks closed in ${monthName(closedMonth)}.` : 'No risks to show.'} />
      )}
    </Screen>
  );
}

/* 3 — Escalations */
export function RMEscalationsScreen() {
  const nav = useNavigation<any>();
  const { data, loading, error, refetch } = useApi<any>('/escalations?limit=200');
  const [tab, setTab] = useState<'open' | 'overdue' | 'closed'>('open');
  const [range, setRange] = useState<'all' | '7' | '30' | 'month'>('30');
  const inRange = (e: any) => {
    if (range === 'all') return true;
    const t = new Date(e.closed_at || e.resolved_at || e.created_at || e.escalated_at || 0).getTime();
    if (range === 'month') { const d = new Date(); return t >= new Date(d.getFullYear(), d.getMonth(), 1).getTime(); }
    return t >= Date.now() - Number(range) * 86400000;
  };
  // Open work is never hidden by a date filter — an escalation raised weeks ago that is still open
  // stays in the live queue. The date range only narrows the Closed (history) view. Open/overdue are
  // ordered by deadline (oldest/overdue first).
  const byDeadline = (a: any, b: any) => (a.due_by ? new Date(a.due_by).getTime() : Infinity) - (b.due_by ? new Date(b.due_by).getTime() : Infinity);
  const rows = arr(data);
  const open = rows.filter(isOpen).sort(byDeadline);
  const overdue = open.filter((e) => e.overdue);
  const closed = rows.filter((e) => !isOpen(e)).filter(inRange);
  const shown = tab === 'overdue' ? overdue : tab === 'closed' ? closed : open;
  const items: BoardItem[] = shown.map((e) => {
    const sev = String(e.priority || e.severity || '');
    const status = e.escalated_to_name ? `Assigned to ${e.escalated_to_name}` : 'Awaiting response';
    // Card content mirrors the design: site · severity · raised · who must respond.
    const meta = [e.house_name, sev, e.created_at ? `raised ${ago(e.created_at)}` : '', status].filter(Boolean).join(' · ');
    return {
      title: e.risk_title || e.reason || 'Escalation',
      meta,
      value: e.overdue ? 'Overdue' : undefined,
      tone: (e.overdue ? 'red' : 'amber') as Tone,
      onPress: () => nav.navigate('EscalationDetail', { id: e.id }),
    };
  });
  return (
    <Screen refreshing={loading} onRefresh={refetch}>
      <BoardHeader title="Escalations" />
      <Row gap={7} style={{ flexWrap: 'wrap' }}>
        <Chip label={`Open · ${open.length}`} active={tab === 'open'} onPress={() => setTab('open')} />
        <Chip label={`Overdue · ${overdue.length}`} active={tab === 'overdue'} onPress={() => setTab('overdue')} />
        <Chip label="Closed" active={tab === 'closed'} onPress={() => setTab('closed')} />
      </Row>
      {tab === 'closed' ? (
        <Row gap={6} style={{ flexWrap: 'wrap' }}>
          {([['30','Last 30 days'],['7','Last 7 days'],['month','This month'],['all','All']] as const).map(([v,l]) => (
            <Chip key={v} label={l} active={range === v} onPress={() => setRange(v)} />
          ))}
        </Row>
      ) : <Text size={11} muted>All open escalations are shown, oldest deadline first — never hidden by date.</Text>}
      {loading && !data ? <Loading /> : error ? <ErrorNote message={error} onRetry={refetch} /> : (
        <StatusList items={items} empty={tab === 'closed' ? 'No closed escalations in this period.' : 'No escalations here.'} />
      )}
    </Screen>
  );
}

/* 4 — Governance Review */
export function RMGovernanceReviewScreen() {
  const nav = useNavigation<any>();
  // Server-computed readiness (same figures + verdict as the web) — not capped-list counting.
  const { data, loading, refetch } = useApi<any>('/rm/weekly-readiness');
  const d: any = data?.data ?? data ?? {};

  if (loading && !data) return <Screen><Loading /></Screen>;
  return (
    <Screen refreshing={loading} onRefresh={refetch}>
      <BoardHeader title="Weekly Governance" subtitle="Review readiness" />
      <StatusList items={[{ title: d.ready ? 'Ready to finalise' : 'Not ready', value: d.ready ? 'READY' : 'NOT READY', tone: (d.ready ? 'green' : 'amber') as any }]} />
      <Checklist items={[
        { label: 'Signals reviewed', value: `${d.signals_reviewed ?? 0} / ${d.signals_total ?? 0}`, showCheck: true },
        { label: 'Escalations reviewed', value: `${d.escalations_reviewed ?? 0} / ${d.escalations_total ?? 0}`, showCheck: true },
        { label: 'Actions requiring review', value: String(d.actions_requiring_review ?? 0), showCheck: true },
        { label: 'Effectiveness reviews due', value: String(d.effectiveness_reviews_due ?? 0), showCheck: true },
        { label: 'Risks requiring decision', value: String(d.risks_requiring_decision ?? 0), showCheck: true },
      ]} />
      <BoardButton label="View 7-day governance summary" icon="file-text" onPress={() => nav.navigate('ReportDetail', { type: 'weekly', title: '7-day governance summary' })} />
    </Screen>
  );
}

/* 5 — Reports (open a live on-device summary for each) */
export function RMReportsScreen() {
  const nav = useNavigation<any>();
  const reports: { title: string; type: string; meta: string }[] = [
    { title: 'Daily summary', type: 'daily', meta: "Today's signals, actions & escalations" },
    { title: '7-day governance summary', type: 'weekly', meta: 'Last 7 days' },
    { title: '30-day governance summary', type: 'monthly', meta: 'Last 30 days' },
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
      <BoardHeader title="Reports" />
      <StatusList items={items} />
    </Screen>
  );
}

/* 6 — Site Overview */
export function RMHouseOverviewScreen() {
  const nav = useNavigation<any>();
  const houses = useApi<any>('/houses');
  const risks = useApi<any>('/risks?limit=300');
  const loading = houses.loading && !houses.data;
  const riskList = arr(risks.data).filter(isOpen);

  const items: BoardItem[] = arr(houses.data).map((h) => {
    const hr = riskList.filter((r) => r.house_id === h.id || r.service_id === h.id);
    const hasHigh = hr.some((r) => /(high|critical)/.test(sevOf(r)));
    const hasMed = hr.some((r) => /(med|mod)/.test(sevOf(r)));
    const tone: Tone = hasHigh ? 'red' : hasMed ? 'amber' : 'green';
    return {
      title: h.name || 'House',
      meta: `${hr.length} open risk${hr.length === 1 ? '' : 's'} · ${hasHigh ? 'High' : hasMed ? 'Medium' : 'Low'}`,
      tone,
      // Tap a house to see its risks in the register, filtered to that house.
      onPress: () => nav.navigate('Tabs', { screen: 'Signals', params: { house: h.name } }),
    };
  });
  return (
    <Screen refreshing={houses.loading} onRefresh={() => { houses.refetch(); risks.refetch(); }}>
      <BoardHeader title="Site Overview" menu={false} />
      {loading ? <Loading /> : houses.error ? <ErrorNote message={houses.error} onRetry={houses.refetch} /> : (
        <StatusList items={items} empty="No houses assigned." />
      )}
    </Screen>
  );
}

/* 7 — Compliance (Governance Compliance: per-staff traffic light + overdue aging) */
const ragTone = (rag?: string): Tone => (rag === 'red' ? 'red' : rag === 'amber' ? 'amber' : 'green');

export function RMComplianceScreen() {
  const { data, loading, error, refetch } = useApi<any>('/governance/compliance');
  const summary = (data && typeof data === 'object' ? (data.data ?? data) : {}) as any;
  const people: any[] = summary.people || [];
  const tracked = summary.staff_tracked ?? people.length;
  // Overall compliance = share of tracked staff with nothing overdue (green).
  const pct = tracked ? Math.round(((summary.green ?? 0) / tracked) * 100) : 100;

  const items: BoardItem[] = people.map((p) => ({
    title: p.name || 'Staff',
    meta: [
      `${p.open} open`,
      p.overdue > 0 ? `${p.overdue} overdue${p.oldest_overdue_days != null ? ` · oldest ${p.oldest_overdue_days}d` : ''}` : null,
      p.due_today > 0 ? `${p.due_today} due today` : null,
    ].filter(Boolean).join(' · '),
    value: p.overdue > 0 ? `${p.overdue}` : '✓',
    tone: ragTone(p.rag),
  }));

  if (loading && !data) return <Screen><Loading /></Screen>;
  return (
    <Screen refreshing={loading} onRefresh={refetch}>
      <BoardHeader title="Action Tracker" subtitle="Actions done on time, per person" />
      {error ? <ErrorNote message={error} onRetry={refetch} /> : (
        <>
          <PercentDonut value={isNaN(pct) ? 0 : pct} label="Compliant" tone={pct >= 80 ? 'green' : pct >= 60 ? 'amber' : 'red'} />
          <Metrics items={[
            { value: summary.green ?? 0, label: 'On track', tone: 'green' },
            { value: summary.amber ?? 0, label: 'Falling behind', tone: 'amber' },
            { value: summary.red ?? 0, label: 'Needs chasing', tone: 'red' },
          ]} />
          <SectionTitle>By staff member{summary.overdue_total ? ` · ${summary.overdue_total} overdue` : ''}</SectionTitle>
          <StatusList items={items} empty="No actions assigned yet." />
        </>
      )}
    </Screen>
  );
}

/* 8 — My Actions */
export function RMMyActionsScreen() {
  const nav = useNavigation<any>();
  const { data, loading, error, refetch } = useApi<any>('/actions/my');
  const [tab, setTab] = useState<'todo' | 'done'>('todo');
  const all = arr(data);
  const todo = all.filter((a) => !isDone(a));
  const done = all.filter(isDone);
  const shown = tab === 'todo' ? todo : done;
  const dueBadge = (a: any): string | undefined => {
    if (isDone(a)) return undefined;
    if (isOverdue(a)) return 'Overdue';
    if (!a.due_date) return undefined;
    const days = Math.ceil((new Date(a.due_date).getTime() - Date.now()) / 86400000);
    return days <= 0 ? 'Due today' : days <= 2 ? 'Due soon' : undefined;
  };
  const items: BoardItem[] = shown.map((a) => ({
    title: a.title,
    // Linked concern + due date (design: "Linked concern: … · due 12 Aug").
    meta: [a.risk_title || a.related_person || a.house_name, a.due_date ? `due ${new Date(a.due_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}` : ''].filter(Boolean).join(' · '),
    value: dueBadge(a),
    tone: isDone(a) ? 'green' : isOverdue(a) ? 'red' : 'amber',
    onPress: () => nav.navigate('ActionDetail', { action: a }),
  }));
  return (
    <Screen refreshing={loading} onRefresh={refetch}>
      <BoardHeader title="My Actions" />
      <Row gap={7}>
        <Chip label={`To do (${todo.length})`} active={tab === 'todo'} onPress={() => setTab('todo')} />
        <Chip label="Done" active={tab === 'done'} onPress={() => setTab('done')} />
      </Row>
      {loading && !data ? <Loading /> : error ? <ErrorNote message={error} onRetry={refetch} /> : (
        <StatusList items={items} empty={tab === 'done' ? 'Nothing completed yet.' : 'No outstanding actions assigned to you.'} />
      )}
    </Screen>
  );
}

/* More — hub for the screens not on the tab bar */
export function RMMoreScreen() {
  const { c } = useTheme();
  const nav = useNavigation<any>();
  const { user, logout } = useAuth();
  const name = `${user?.first_name || ''} ${user?.last_name || ''}`.trim() || 'You';
  const inits = `${(user?.first_name?.[0] || '')}${(user?.last_name?.[0] || '')}`.toUpperCase() || '·';
  const items: { icon: any; label: string; sub: string; go: () => void }[] = [
    { icon: 'trending-up', label: 'Escalations', sub: 'Open & overdue', go: () => nav.navigate('RMEscalations') },
    { icon: 'clipboard', label: 'Governance Review', sub: 'Weekly review', go: () => nav.navigate('RMGovernanceReview') },
    { icon: 'home', label: 'Site Overview', sub: 'Risk by site', go: () => nav.navigate('RMHouseOverview') },
    { icon: 'shield', label: 'Action Tracker', sub: 'Actions done on time, per person', go: () => nav.navigate('RMCompliance') },
    { icon: 'check-square', label: 'My Actions', sub: 'Tasks allocated to you', go: () => nav.navigate('RMMyActions') },
    { icon: 'user', label: 'Profile', sub: 'Account & security', go: () => nav.navigate('Profile') },
  ];
  return (
    <Screen>
      <Row gap={12} style={{ paddingVertical: 4 }}>
        <Avatar initials={inits} />
        <View style={{ flex: 1 }}>
          <Text size={17} weight="700">{name}</Text>
          <Text size={12.5} muted>Registered Manager</Text>
        </View>
      </Row>
      <View style={{ backgroundColor: c.card, borderWidth: 1, borderColor: c.line, borderRadius: radius.lg, overflow: 'hidden' }}>
        {items.map((it, i) => (
          <Pressable key={it.label} onPress={it.go}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 13, padding: 14, borderTopWidth: i ? 1 : 0, borderTopColor: c.lineSoft }}>
            <View style={{ width: 36, height: 36, borderRadius: radius.md, backgroundColor: c.accentTint, alignItems: 'center', justifyContent: 'center' }}>
              <Feather name={it.icon} size={17} color={c.accent} />
            </View>
            <View style={{ flex: 1 }}>
              <Text size={14.5} weight="600">{it.label}</Text>
              <Text size={11.5} muted>{it.sub}</Text>
            </View>
            <Feather name="chevron-right" size={18} color={c.faint} />
          </Pressable>
        ))}
      </View>
      <Button title="Log out" tone="block" icon="log-out" onPress={() => logout()} style={{ marginTop: 6 }} />
    </Screen>
  );
}

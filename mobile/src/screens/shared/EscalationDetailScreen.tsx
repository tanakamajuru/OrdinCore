import React, { useState } from 'react';
import { Alert, View, Modal, Pressable, ScrollView } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useRoute, RouteProp } from '@react-navigation/native';
import { useApi } from '@/api/useApi';
import { api } from '@/api/client';
import { useAuth, normalizeRole } from '@/auth/AuthContext';
import { useTheme } from '@/theme/ThemeProvider';
import { radius } from '@/theme/tokens';
import { RootStackParams } from '@/navigation/types';
import { Screen, Card, Row, Label, Text, Pill, TextArea, Button, Loading, ErrorNote, Banner, Chip, Field } from '@/components/ui';
import { CalendarField } from '@/components/CalendarField';

// Searchable single-select picker — used for the monitoring owner, which at a large service can
// list 20+ colleagues. Collapsed to one row by default; opens a searchable sheet on tap, so the
// whole staff list never floods the screen as chips.
function PersonPicker({ people, value, onSelect, placeholder, title }: {
  people: any[]; value: string; onSelect: (id: string) => void; placeholder: string; title: string;
}) {
  const { c } = useTheme();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const nameOf = (u: any) => `${u.first_name || ''} ${u.last_name || ''}`.trim() || u.name || u.email || 'Unnamed';
  const selected = people.find((u) => u.id === value);
  const ql = q.trim().toLowerCase();
  const filtered = ql ? people.filter((u) => `${nameOf(u)} ${u.email || ''}`.toLowerCase().includes(ql)) : people;
  return (
    <View>
      <Pressable onPress={() => { setQ(''); setOpen(true); }}
        style={{ backgroundColor: c.card, borderWidth: 1, borderColor: c.line, borderRadius: radius.md, paddingHorizontal: 12, paddingVertical: 13, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text size={14} color={selected ? c.ink : c.muted}>{selected ? nameOf(selected) : placeholder}</Text>
        <Feather name="chevron-down" size={18} color={c.muted} />
      </Pressable>
      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <View style={{ flex: 1, backgroundColor: '#00000066', justifyContent: 'flex-end' }}>
          <View style={{ backgroundColor: c.card, borderTopLeftRadius: 16, borderTopRightRadius: 16, maxHeight: '80%', padding: 16 }}>
            <Row style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <Text size={17} weight="700">{title}</Text>
              <Button title="Close" tone="ghost" onPress={() => setOpen(false)} />
            </Row>
            <Field value={q} onChangeText={setQ} placeholder="Search by name" />
            <ScrollView style={{ marginTop: 8 }} keyboardShouldPersistTaps="handled">
              {filtered.length === 0
                ? <Text muted style={{ padding: 12 }}>No matching colleague.</Text>
                : filtered.map((u) => (
                  <Pressable key={u.id} onPress={() => { onSelect(u.id); setOpen(false); }}
                    style={{ paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: c.lineSoft, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text size={14} color={u.id === value ? c.accent : c.ink}>{nameOf(u)}</Text>
                    {u.id === value && <Feather name="check" size={16} color={c.accent} />}
                  </Pressable>
                ))}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const done = (s?: string) => /complete|completed|cancelled/i.test(s || '');
const reviewed = (a: any) => !!(a.effectiveness_outcome || a.effectiveness);
const fmt = (v?: string) => v ? new Date(v).toLocaleString('en-GB') : '—';
// Never show a raw id as a heading. Prefer a real title; otherwise a concise line from the basis;
// otherwise a plain label. (No UUIDs anywhere in the UI.)
const escalationTitle = (e: any) => {
  const named = e.risk_title || e.incident_title || e.title || e.cluster_label;
  if (named) return String(named);
  const first = String(e.reason || '').split(/\r?\n/).map((x: string) => x.trim()).find(Boolean) || '';
  if (first) return first.length > 60 ? `${first.slice(0, 57)}…` : first;
  return 'Escalation';
};

export function EscalationDetailScreen() {
  const { id } = useRoute<RouteProp<RootStackParams, 'EscalationDetail'>>().params;
  const { role } = useAuth();
  const activeRole = normalizeRole(role || '');
  const canManage = activeRole === 'REGISTERED_MANAGER' || activeRole === 'ADMIN' || activeRole === 'SUPER_ADMIN';
  const isDirector = activeRole === 'DIRECTOR';
  const isFrontline = activeRole === 'TEAM_LEADER' || activeRole === 'SUPPORT_WORKER';
  const q = useApi<any>(`/escalations/${id}`);
  const aq = useApi<any[]>(`/escalations/${id}/actions`);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [postOutcome, setPostOutcome] = useState('Keep Open');
  const [progress, setProgress] = useState('');
  const [urgent, setUrgent] = useState(false);
  const [urgentReason, setUrgentReason] = useState('');
  // RM "Continue monitoring" — keep open, time-bound and accountable (named owner + trigger).
  const [monNote, setMonNote] = useState('');
  const [monDate, setMonDate] = useState('');
  const [monOwner, setMonOwner] = useState('');
  const [monTrigger, setMonTrigger] = useState('');
  const [showMonCal, setShowMonCal] = useState(false);
  // Explicit closure assessment — the RM actively judges whether the reason was addressed and
  // whether further escalation is needed; these are never preset (the server enforces both).
  const [closureOpen, setClosureOpen] = useState(false);
  const [patternReduced, setPatternReduced] = useState<'yes' | 'no' | ''>('');
  const [furtherEsc, setFurtherEsc] = useState<'yes' | 'no' | ''>('');
  const e = q.data;
  // Backend-supplied role capabilities on the ONE canonical record (Escalation Doctrine). Fall back
  // to role checks if an older backend didn't send them.
  const caps = e?.capabilities || {};
  const canAddUpdate = caps.can_add_update ?? (isFrontline || canManage);
  const canDecide = caps.can_make_governance_decision ?? canManage;
  const dir = useApi<any>(canManage ? '/users/directory' : null);
  const owners: any[] = Array.isArray(dir.data) ? dir.data : (dir.data?.data || dir.data?.users || []);
  const actions = Array.isArray(aq.data) ? aq.data : (Array.isArray(e?.actions) ? e.actions : []);
  const lifecycle = e?.lifecycle_status || e?.status || 'Open';
  const closed = /closed|resolved/i.test(lifecycle);
  const incomplete = actions.filter((a: any) => !done(a.status)).length;
  const awaitingEffectiveness = actions.filter((a: any) => done(a.status) && !reviewed(a)).length;
  const due = e?.due_by ? new Date(e.due_by) : null;
  const remainingHours = due ? Math.ceil((due.getTime() - Date.now()) / 3600000) : null;

  const post = async (path: string, body: any, success: string) => {
    setBusy(true);
    try { await api.post(path, body); Alert.alert(success); setNote(''); await Promise.all([q.refetch(), aq.refetch()]); }
    catch (err: any) { Alert.alert("Couldn't update escalation", err?.message || 'Please try again.'); }
    finally { setBusy(false); }
  };

  if (q.loading && !e) return <Screen><Loading /></Screen>;
  if (q.error || !e) return <Screen><ErrorNote message={q.error || 'Escalation unavailable'} onRetry={q.refetch} /></Screen>;
  return <Screen>
    <Row style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
      <View style={{ flex: 1 }}><Text size={19} weight="700">{escalationTitle(e)}</Text><Text size={11} muted>{e.service_name || e.house_name || 'Organisation-wide'}</Text></View>
      <Pill tone={e.overdue ? 'crit' : closed ? 'low' : 'high'}>{e.overdue ? 'Overdue' : lifecycle}</Pill>
    </Row>
    <Card><Label>Escalation basis</Label><Text size={13}>{e.reason || 'No basis recorded.'}</Text></Card>
    {e.observation && <Card><Label>Originating signal</Label><Text size={13}>{e.observation}</Text><Text size={11} muted>{e.signal_risk_domain || 'Signal'} · logged {fmt(e.signal_logged_at)} by {e.signal_logged_by_name || 'staff'}</Text></Card>}
    <Card>
      <Text size={12}>Owner: {e.escalated_to_name || 'Unassigned'}</Text><Text size={12}>Raised: {fmt(e.created_at || e.escalated_at)}</Text><Text size={12}>Due: {fmt(e.due_by)}</Text>
      {remainingHours != null && <Text size={12} color={remainingHours < 0 ? '#c92a2a' : undefined}>{remainingHours < 0 ? `${Math.abs(remainingHours)} hours overdue` : `${remainingHours} hours remaining`}</Text>}
      <Text size={12}>Acknowledged: {fmt(e.acknowledged_at)}</Text>
    </Card>
    <Label>Linked actions · {actions.length}</Label>
    {actions.length === 0 ? <Banner tone="warn" icon="alert-circle" title="No linked action evidence">Closure remains blocked until a control/action is linked and completed.</Banner>
      : actions.map((a: any) => <Card key={a.id}><Text size={13} weight="600">{a.title || a.description || a.action_type}</Text><Text size={11} muted>{a.status || 'Recorded'}{reviewed(a) ? ` · effectiveness: ${a.effectiveness_outcome || a.effectiveness}` : done(a.status) ? ' · effectiveness pending' : ''}</Text></Card>)}
    {!e.acknowledged_at && !closed && (isFrontline || canManage) && <Button title={isFrontline ? 'Acknowledge management instruction' : 'Acknowledge escalation'} tone="ghost" onPress={() => post(`/escalations/${id}/acknowledge`, {}, 'Acknowledgement recorded')} loading={busy} />}
    {/* 18 Dec 2026: per-recipient update acknowledgement (escalation_update_acknowledgements) —
        this user has a named, unacknowledged update on this escalation. Without this button the
        item never leaves My Work, since the update view (Guided Work) has no acknowledge action. */}
    {e.pending_ack_for_me && <Card>
      <Banner tone="warn" icon="bell" title="Update needs your acknowledgement">An update on this escalation needs your acknowledgement — see the history below.</Banner>
      <Button title="Acknowledge update" onPress={() => post(`/escalations/${id}/acknowledge-update`, { ackIds: e.pending_ack_ids }, 'Update acknowledged.')} loading={busy} />
    </Card>}
    {/* Team Leader / delivery: add a factual progress update or evidence. This is EVIDENCE for the RM,
        not a governance decision — the escalation stays open with no action-count change. */}
    {canAddUpdate && !canDecide && !closed && <Card>
      <Label>Add progress update or evidence</Label>
      <Text size={11} muted>What happened and what changed. This is evidence for the Registered Manager — it does not close or decide the escalation.</Text>
      <TextArea value={progress} onChangeText={setProgress} placeholder="Progress, observation, communication or external response…" minHeight={80} required />
      <Chip label={urgent ? 'Urgent RM attention required ✓' : 'Flag urgent RM attention'} active={urgent} onPress={() => setUrgent(!urgent)} />
      {urgent && <TextArea value={urgentReason} onChangeText={setUrgentReason} placeholder="Why does the Registered Manager need to act now?" minHeight={50} required />}
      <Button title="Add update" icon="edit-3" onPress={async () => {
        if (progress.trim().length < 3) { Alert.alert('Add a note', 'A brief factual update is needed.'); return; }
        if (urgent && urgentReason.trim().length < 3) { Alert.alert('Add a reason', 'Say why this needs urgent RM attention.'); return; }
        await post(`/escalations/${id}/progress`, { note: progress.trim(), urgent, urgent_reason: urgent ? urgentReason.trim() : undefined }, urgent ? 'Update added and RM attention flagged.' : 'Progress update added.');
        setProgress(''); setUrgent(false); setUrgentReason('');
      }} loading={busy} />
    </Card>}
    {isFrontline && <Banner tone="ok" icon="eye" title="Your operational role">Add progress and evidence above, and complete actions assigned to you. Escalation ownership, monitoring decisions and closure remain the Registered Manager's.</Banner>}
    {isDirector && <Banner tone="warn" icon="shield" title="Director assurance view">Review and challenge through weekly or strategic governance. Operational ownership remains with the Registered Manager.</Banner>}
    {/* Corrective plan (18 Dec 2026): RI can now add factual progress/oversight updates (the
        card above), matching the server's can_add_update grant — only governance decisions,
        action creation, escalate-further and closure stay out of scope for RI. */}
    {activeRole === 'RESPONSIBLE_INDIVIDUAL' && <Banner tone="warn" icon="shield" title="Independent assurance view">You can add factual oversight updates here. Governance decisions, actions and closure remain the Registered Manager's. Record conclusions through Provider Sign-off.</Banner>}
    {canDecide && !closed && <Card>
      <Label>Continue monitoring · keep open</Label>
      <Text size={11} muted>Time-bound and accountable: a named owner watches this until the next review date.</Text>
      <TextArea value={monNote} onChangeText={setMonNote} placeholder="Rationale — why monitoring (not an action) is the right decision now…" minHeight={64} required />
      <Label>Monitoring owner</Label>
      {owners.length === 0 ? <Text size={12} muted>{dir.loading ? 'Loading colleagues…' : 'No colleagues available.'}</Text>
        : <PersonPicker
            people={owners.filter((u:any)=>['TEAM_LEADER','REGISTERED_MANAGER'].includes(normalizeRole(u.role||'')))}
            value={monOwner} onSelect={setMonOwner}
            placeholder="Select monitoring owner…" title="Monitoring owner" />}
      <Label>Next review date</Label>
      <Row gap={6} style={{ flexWrap: 'wrap' }}>
        {[['In 1 week',7],['In 2 weeks',14],['In 30 days',30]].map(([lbl,n]) => { const d=new Date(); d.setDate(d.getDate()+(n as number)); const iso=d.toISOString().slice(0,10); return <Chip key={lbl as string} label={lbl as string} active={monDate===iso} onPress={()=>{setMonDate(iso); setShowMonCal(false);}} />; })}
        <Chip label={showMonCal?'Hide calendar':'Pick a date'} active={showMonCal} onPress={()=>setShowMonCal(v=>!v)} />
      </Row>
      {showMonCal && <View style={{ marginTop: 8 }}><CalendarField value={monDate} onChange={(v)=>{setMonDate(v); setShowMonCal(false);}} minDate={new Date(Date.now()+86400000).toISOString().slice(0,10)} /></View>}
      {!!monDate && <Text size={11.5} muted>Next review {fmt(monDate)}</Text>}
      <Label>Trigger for action / further escalation (optional)</Label>
      <TextArea value={monTrigger} onChangeText={setMonTrigger} placeholder="e.g. any recurrence within 14 days → allocate an action" minHeight={44} />
      <Button title="Keep open · continue monitoring" icon="clock" onPress={async () => {
        if (monNote.trim().length < 10) { Alert.alert('Add a rationale','Record why monitoring is appropriate (min 10 characters).'); return; }
        if (!monOwner) { Alert.alert('Name the owner','Someone must be accountable for the watch.'); return; }
        if (!monDate) { Alert.alert('Set a review date','Continuing oversight must be time-bound.'); return; }
        await post(`/escalations/${id}/actions`, { action_type: 'update', description: monNote.trim(), next_review_at: monDate, monitoring_owner_id: monOwner, monitoring_trigger: monTrigger.trim() || undefined }, 'Oversight continued — monitoring owner and next review set.');
        setMonNote(''); setMonDate(''); setMonOwner(''); setMonTrigger(''); setShowMonCal(false);
      }} loading={busy} />
    </Card>}
    {canManage && !closed && <Card>
      <Label>Registered Manager decision</Label><TextArea value={note} onChangeText={setNote} placeholder="Evidence and rationale…" minHeight={80} required />
      <Button title="Actions implemented" onPress={() => post(`/escalations/${id}/transition`, { lifecycle_status: 'Actions Implemented', rationale: note.trim() }, 'Lifecycle updated')} disabled={note.trim().length < 10 || incomplete > 0 || busy} />
      <Button title="Monitor effectiveness" tone="ghost" onPress={() => post(`/escalations/${id}/transition`, { lifecycle_status: 'Monitoring Effectiveness', rationale: note.trim() }, 'Effectiveness monitoring started')} disabled={note.trim().length < 10 || incomplete > 0 || busy} />
      {!closureOpen && <Button title="Start closure review" tone="block" onPress={() => { setClosureOpen(true); setPatternReduced(''); setFurtherEsc(''); }} disabled={actions.length === 0 || incomplete > 0 || awaitingEffectiveness > 0 || busy} />}
      {closureOpen && <View style={{ borderTopWidth: 1, borderTopColor: '#dde6ee', marginTop: 10, paddingTop: 10 }}>
        <Label>Closure assessment</Label>
        <Text size={11} muted>Record your judgement — these are not assumed. Closure is only possible when the reason has been addressed and no further escalation is needed.</Text>
        <Label>Has the reason for escalation been addressed (risk/pattern reduced)?</Label>
        <Row gap={6}><Chip label="Yes" active={patternReduced === 'yes'} onPress={() => setPatternReduced('yes')} /><Chip label="No" active={patternReduced === 'no'} onPress={() => setPatternReduced('no')} /></Row>
        <Label>Is further escalation required instead of closing?</Label>
        <Row gap={6}><Chip label="No" active={furtherEsc === 'no'} onPress={() => setFurtherEsc('no')} /><Chip label="Yes" active={furtherEsc === 'yes'} onPress={() => setFurtherEsc('yes')} /></Row>
        {(patternReduced === 'no' || furtherEsc === 'yes') && <Banner tone="warn" icon="alert-circle" title="Closure is not appropriate">{furtherEsc === 'yes' ? 'Use "Escalate further" below instead of closing.' : 'The reason has not been addressed — keep monitoring or allocate further action rather than closing.'}</Banner>}
        <Button title="Submit closure" tone="block" onPress={() => {
          if (patternReduced !== 'yes' || furtherEsc !== 'no') { Alert.alert('Closure assessment', 'Closure needs the reason addressed and no further escalation required.'); return; }
          post(`/escalations/${id}/closure-review`, { pattern_reduced: true, actions_completed: incomplete === 0, effectiveness_reviewed: awaitingEffectiveness === 0, further_escalation_required: false, closure_reason: note.trim(), evidence: note.trim() }, 'Escalation closed; post-closure risk review is required');
          setClosureOpen(false);
        }} disabled={note.trim().length < 10 || patternReduced !== 'yes' || furtherEsc !== 'no' || busy} />
        <Button title="Cancel closure" tone="ghost" onPress={() => setClosureOpen(false)} />
      </View>}
      <Button title="Escalate further" tone="ghost" onPress={() => post(`/escalations/${id}/escalate-further`, { reason: note.trim() }, 'Escalated further')} disabled={note.trim().length < 10 || busy} />
      {(incomplete > 0 || awaitingEffectiveness > 0) && <Text size={11} muted>Closure blocked: {incomplete} incomplete action(s), {awaitingEffectiveness} effectiveness review(s) pending.</Text>}
    </Card>}
    {canManage && closed && e.post_closure_risk_review_required && <Card>
      <Label>Mandatory post-closure risk review</Label><Text size={12} muted>Closing the urgent response does not close the underlying risk.</Text>
      <Row gap={6} style={{ flexWrap: 'wrap' }}>{['Keep Open', 'Add Controls', 'Re-escalate', 'Request Risk Closure'].map((o) => <Chip key={o} label={o} active={postOutcome === o} onPress={() => setPostOutcome(o)} />)}</Row>
      <TextArea value={note} onChangeText={setNote} placeholder="Rationale and next governance step…" minHeight={75} required />
      <Button title="Record risk review" onPress={() => post(`/escalations/${id}/post-closure-risk-review`, { outcome: postOutcome, rationale: note.trim() }, 'Post-closure risk review recorded')} disabled={note.trim().length < 10 || busy} />
    </Card>}
    <Label>Activity history</Label>
    {(e.actions || []).map((a: any) => <Card key={a.id}><Text size={12} weight="600">{a.action_type}</Text><Text size={12}>{a.description}</Text><Text size={10} muted>{a.taken_by_name || 'System'} · {fmt(a.created_at)}</Text></Card>)}
  </Screen>;
}

export default EscalationDetailScreen;

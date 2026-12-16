import { catalogue } from './reviewCatalogue';

// Display guidance only. The database and active service library remain authoritative.
export type Group = 'A'|'B'|'C'|'D'|'E';
export const groups: Group[] = ['A','B','C','D','E'];
export const names = { A:'Urgent review', B:'Concern', C:'Check context', D:'Completion', E:'Progress' };
export const prompts = {
  A:'Is everyone safe? What response has been taken and what remains outstanding?',
  B:'Who is affected, what is the impact and why is this response appropriate?',
  C:'Is this a choice, an ordinary event or an emerging concern? What needs clarifying?',
  D:'What was checked, by whom and when? What was found and who owns any outstanding work?',
  E:'What improved, what helped and what support should continue?'
};
export const returns = {
  A:'Is the immediate risk controlled? What still needs attention?',
  B:'What changed and what action was taken?',
  C:'What has been established and what is still uncertain?',
  D:'What was the outcome of the completed work? What remains open?',
  E:'Has the improvement lasted? What evidence supports that assessment?'
};
const key = (theme:string,label:string) => JSON.stringify([theme,label]);
const byPair = new Map(catalogue.map(r=>[key(r[1],r[2]),r] as const));
export function lookup(theme:string,label:string,sector?:string) {
  const row = byPair.get(key(theme,label));
  if (!row || !sector) return row;
  return row[0] === ({SUPPORTED_LIVING:'SL',DOMICILIARY:'HC'} as Record<string,string>)[sector] ? row : undefined;
}
type Signal = {governance_domain?:string;signal_label?:string;signal_type?:string;requires_immediate_action?:boolean;
 escalation_required?:boolean|string;severity?:string;review_sector?:string};
export function context(s:Signal, urgent=false):Group {
  const row=lookup(s.governance_domain || '',s.signal_label || '',s.review_sector);
  if (urgent || s.requires_immediate_action || s.escalation_required===true || /^(immediate escalation|urgent review)$/i.test(String(s.escalation_required)) || s.severity==='Critical'
      || row?.[3]==='A' || row?.[4]==='IMMEDIATE' || /safeguard/i.test(s.governance_domain||'') || s.signal_type==='Safeguarding') return 'A';
  if (s.severity==='High' || /manager review/i.test(String(s.escalation_required))) return 'B';
  // Only explicit progress can become E. Never turn a compliment stored as Concern into progress automatically.
  if (s.signal_type==='Positive signal' && (!s.severity || s.severity==='Unrated')
      && (!s.signal_label || s.signal_label===s.governance_domain || row?.[3]==='E')) return 'E';
  if (row?.[3]==='C' || row?.[3]==='D') return row[3];
  return 'B';
}
export function wording(group:Group,d:string,returning:boolean) {
  if(d==='Monitor' && returning) return 'Continue monitoring';
  if(d==='Close') return group==='E'||group==='C'?'Acknowledge & Close':group==='D'?'Confirm & Close':'Close';
  if(d==='Monitor') return group==='D'?'Monitor Outcome':group==='E'?'Monitor Sustainability':'Monitor';
  if(d==='Create Action' && (group==='D'||group==='E')) return 'Create Follow-up Action';
  return d;
}
export function isDue(latest:{decision?:string;due_at?:string;rm_attention?:boolean}|undefined,end:Date) {
  return latest?.decision==='Monitor' && (!!latest.rm_attention || (!!latest.due_at && new Date(latest.due_at)<=end));
}
export function matches(term:string,theme:string,label:string,display:string) {
  const row=lookup(theme,label);
  const hay=[theme,label,display,row?.[5],row?.[6]].join(' ').toLowerCase();
  return term.trim().toLowerCase().replace(/meds/g,'med').split(/\s+/).every(word=>hay.includes(word));
}

export async function loadPages(read:(page:number)=>Promise<any>) {
  const rows = new Map<string,any>();
  for(let page=1; ;page++){
    const res = await read(page);
    const raw=res?.data?.data ?? res?.data;
    const batch=Array.isArray(raw)?raw:(raw?.items ?? raw?.pulses);
    if(!Array.isArray(batch)) throw new Error('Invalid signal page');
    for(const r of batch){
      if(!r?.id || rows.has(r.id)) throw new Error('Signal list changed. Reload.');
      rows.set(r.id,r);
    }
    if(batch.length<500) return Array.from(rows.values());
  }
}

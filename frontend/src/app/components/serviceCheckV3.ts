// No scheduler. Only the manager-confirmed occurrence becomes an existing service task.
export const workTypes=['Routine repair','Audit','Team meeting','Staff file check','Client file check',
  'Supervision','Appraisal','Medicines records audit','Visit spot check','Call monitoring review',
  'Incident and safeguarding review','Follow-up finding'];
export function nextCheck(day:string,months:number) {
  if(!day || ![1,3,6,12].includes(months) || !/^\d{4}-\d\d-\d\d$/.test(day)) return '';
  const d=new Date(day+'T00:00:00Z');
  if(!Number.isFinite(+d) || d.toISOString().slice(0,10)!==day) return '';
  const end=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+months+1,0));
  end.setUTCDate(Math.min(d.getUTCDate(),end.getUTCDate()));
  return end.toISOString().slice(0,10);
}
export function taskTitle(kind:string,period:string,what:string){
  if(!kind) return what.trim();
  const scope=period.trim();
  if(!workTypes.includes(kind) || !scope || !what.trim()) throw new Error('Enter a scope or period and the work required.');
  const label=`[${kind} · ${scope}] ${what.trim()}`;
  if(label.length>240) throw new Error('Shorten the task title and put detail in the reason.');
  return label;
}

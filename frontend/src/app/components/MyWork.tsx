import { AssurancePanel } from "./AssurancePanel";
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { AlertTriangle, CheckCircle2, ChevronRight, Clock3, ListChecks, RefreshCw, ShieldCheck } from 'lucide-react';
import apiClient from '@/services/apiClient';
import { RoleBasedNavigation } from './RoleBasedNavigation';
import { useGovernanceRefresh } from '@/hooks/useGovernanceRefresh';
import { useCanonicalEvidenceSummary } from '@/hooks/useCanonicalEvidenceSummary';
import { CanonicalEvidenceStrip } from './canonical/CanonicalEvidenceStrip';
import { setGuidedWorkActive } from '@/lib/guidedWorkSession';

type Priority='URGENT'|'DUE'|'NORMAL';
type State='NEEDS_YOU'|'WAITING'|'COMPLETE';
type GuidedWorkItem={
  id:string; state:State; priority:Priority; taskType:string; title:string; summary:string; reason:string;
  dueAt?:string|null; completedAt?:string|null; completedByName?:string|null; ownerName?:string|null; followUp?:{status:'DONE'|'PENDING';label:string}|null; serviceName?:string|null; canonicalEntityType:string; canonicalEntityId:string;
  category?:'ASSIGNED'|'DECISION'; route:string; actionLabel:string; whyAmISeeingThis:string;
};
type QueueData={needsYou:GuidedWorkItem[];waiting:GuidedWorkItem[];completedToday:GuidedWorkItem[];counts:{needsYou:number;waiting:number;completedToday:number};next?:GuidedWorkItem|null;degraded?:boolean;degradedSources?:string[];staleAt?:string};

const priorityClass:Record<Priority,string>={URGENT:'border-danger-border bg-danger-soft',DUE:'border-warning-border bg-warning-soft',NORMAL:'border-border bg-card'};
const priorityText:Record<Priority,string>={URGENT:'text-danger',DUE:'text-warning-ink',NORMAL:'text-primary'};
const fmt=(v?:string|null)=>v?new Date(v).toLocaleString(undefined,{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}):'';

export function MyWork(){
  const navigate=useNavigate();
  const location=useLocation();
  const [data,setData]=useState<QueueData>({needsYou:[],waiting:[],completedToday:[],counts:{needsYou:0,waiting:0,completedToday:0}});
  const [tab,setTab]=useState<State>('NEEDS_YOU');
  const [loading,setLoading]=useState(true);
  const [expanded,setExpanded]=useState<string|null>(null);
  const PAGE_SIZE=20;
  const [pMy,setPMy]=useState(1);
  const [pDec,setPDec]=useState(1);
  const [pList,setPList]=useState(1);
  const goTab=(t:State)=>{setTab(t);setPMy(1);setPDec(1);setPList(1);};
  const user=useMemo(()=>{try{return JSON.parse(localStorage.getItem('user')||'{}')}catch{return {}}},[]);
  const role=String(user.role||localStorage.getItem('userRole')||'').toUpperCase().replace(/-/g,'_');
  const canDoDailyGovernance=['REGISTERED_MANAGER','ADMIN','SUPER_ADMIN'].includes(role);
  const {data:evidenceSummary}=useCanonicalEvidenceSummary();
  const firstName=user.first_name||(user.name?String(user.name).split(' ')[0]:'');

  // Only the FIRST load shows the full-screen spinner. Every later call (the governance-refresh poll
  // / socket event) updates the list silently — otherwise each refresh blanked the page to a spinner
  // and back, which reads as the screen "twitching"/reloading itself.
  const didInitialLoadRef=useRef(false);
  // V06 (31 Dec 2026 outstanding corrections): a failed INITIAL request used to default counts to
  // zero with no degraded flag -- indistinguishable on screen from a genuine "nothing due" state.
  // On a failed REFRESH (not the first load), keep the last known data rather than discarding it,
  // but stamp staleAt so the UI can say "as of HH:MM" instead of silently going quiet.
  const load=async()=>{
    const first=!didInitialLoadRef.current;
    if(first)setLoading(true);
    try{
      const res=await apiClient.get('/guided-work');
      setData({...(res.data?.data||data),staleAt:undefined});
    }catch{
      if(first) setData({needsYou:[],waiting:[],completedToday:[],counts:{needsYou:0,waiting:0,completedToday:0},degraded:true});
      else setData(prev=>({...prev,staleAt:new Date().toISOString()}));
    }finally{
      if(first)setLoading(false);
      didInitialLoadRef.current=true;
    }
  };
  useEffect(()=>{load();},[location.key]);
  useGovernanceRefresh(load);

  const list=tab==='NEEDS_YOU'?data.needsYou:tab==='WAITING'?data.waiting:data.completedToday;
  // Opening an item is an ordinary record link — it must never flip guided mode on by itself
  // (26 Oct, "Guided Work: optional display"). Only the explicit button below does that.
  const open=(item:GuidedWorkItem)=>navigate(item.route);
  const startGuidedWork=()=>{
    const first=data.next||data.needsYou[0];
    if(!first){return;}
    setGuidedWorkActive(true);
    navigate(first.route);
  };
  const nextId=data.next?.id;
  // Simplified Work Model: within "Needs you", separate personally-assigned work ("My Work")
  // from role decisions that are due ("Decisions Due"). Falls back gracefully if the backend
  // hasn't tagged an item (treated as a decision).
  const myWork=data.needsYou.filter(i=>i.category==='ASSIGNED');
  const decisions=data.needsYou.filter(i=>i.category!=='ASSIGNED');
  // Secondary label (Nov 2026 brief: "Needs you: ... Use secondary labels Upcoming, In progress,
  // Due today and Overdue"). Cosmetic only — never gates state/priority, which the backend already
  // computes with UK calendar-day semantics; this is a lightweight same-page hint, not a second
  // source of truth, so a browser in a non-UK timezone seeing it off by one day near midnight is a
  // display nuance, not a governance decision.
  const stageLabel=(item:GuidedWorkItem):string|null=>{
    if(item.state!=='NEEDS_YOU'||item.completedAt||!item.dueAt) return null;
    const today=new Date().toISOString().slice(0,10);
    const due=new Date(item.dueAt).toISOString().slice(0,10);
    return due<today?'Overdue':due===today?'Due today':'Upcoming';
  };
  const stageLabelClass:Record<string,string>={Overdue:'bg-danger-soft text-danger','Due today':'bg-warning-soft text-warning-ink',Upcoming:'bg-primary/10 text-primary'};
  const card=(item:GuidedWorkItem)=>{const stage=stageLabel(item);return <article key={item.id} className={`rounded-lg border p-4 ${item.state==='NEEDS_YOU'?priorityClass[item.priority]:'border-border bg-card'}`}>
        <div className="flex gap-4 items-start">
          <div className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${item.priority==='URGENT'?'bg-[var(--oc-danger-solid)] text-white':item.priority==='DUE'?'bg-[var(--oc-warning-solid)] text-white':'bg-primary/10 text-primary'}`}>{item.state==='WAITING'?<Clock3 size={18}/>:item.priority==='URGENT'?<AlertTriangle size={18}/>:<ListChecks size={18}/>}</div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2"><span className={`text-xs font-bold ${priorityText[item.priority]}`}>{item.priority}</span>{stage&&<span className={`rounded-full px-2 py-1 text-xs font-semibold ${stageLabelClass[stage]}`}>{stage}</span>}{item.serviceName&&<span className="text-xs text-muted-foreground">• {item.serviceName}</span>}{item.id===nextId&&tab==='NEEDS_YOU'&&<span className="rounded-full bg-primary/10 text-primary px-2 py-1 text-xs font-semibold">Next</span>}</div>
            <h2 className="font-semibold text-foreground mt-1">{item.title}</h2><p className="text-sm text-muted-foreground mt-1">{item.summary}</p>
            {item.followUp&&<div className={`mt-2 inline-flex items-center gap-2 rounded-lg border px-3 py-1 text-xs font-semibold ${item.followUp.status==='DONE'?'border-success-border bg-success-soft text-success-ink':'border-danger-border bg-danger-soft text-danger'}`}>{item.followUp.status==='DONE'?<CheckCircle2 size={14}/>:<Clock3 size={14}/>}{item.followUp.label}</div>}
            {item.completedAt?<div className="text-xs text-muted-foreground mt-2">Completed: {fmt(item.completedAt)}{item.completedByName?` · by ${item.completedByName}`:' · Completed by: Not recorded'}</div>
              :item.dueAt&&<div className="text-xs text-muted-foreground mt-2">{item.taskType==='EVALUATION_FAILED'?'Raised':'Due/review'}: {fmt(item.dueAt)}</div>}
            {expanded===item.id&&<div className="mt-3 rounded-lg bg-background/70 border border-border p-3 text-sm"><div className="font-semibold">Why am I seeing this?</div><div className="text-muted-foreground mt-1">{item.whyAmISeeingThis}</div><div className="font-semibold mt-3">What happens next?</div><div className="text-muted-foreground mt-1">Open the existing canonical screen and complete the normal Ordin Core function there.</div></div>}
          </div>
          <div className="flex flex-col gap-2 shrink-0"><button onClick={()=>open(item)} className="min-h-10 px-3 rounded-lg bg-primary text-primary-foreground text-sm font-semibold inline-flex items-center gap-1">{item.actionLabel}<ChevronRight size={15}/></button><button onClick={()=>setExpanded(expanded===item.id?null:item.id)} className="text-xs text-primary">Why?</button></div>
        </div>
      </article>;};
  const paged=(items:GuidedWorkItem[],page:number)=>{const tp=Math.max(1,Math.ceil(items.length/PAGE_SIZE));const sp=Math.min(page,tp);return items.slice((sp-1)*PAGE_SIZE,sp*PAGE_SIZE);};
  const pager=(page:number,setPage:(n:number)=>void,total:number)=>{const tp=Math.max(1,Math.ceil(total/PAGE_SIZE));const sp=Math.min(page,tp);return total>PAGE_SIZE?<div className="flex items-center justify-between mt-3 text-sm"><button disabled={sp<=1} onClick={()=>setPage(sp-1)} className="px-3 py-2 rounded-lg border border-border disabled:opacity-40">Prev</button><span className="text-muted-foreground">Page {sp} of {tp} · {total} items</span><button disabled={sp>=tp} onClick={()=>setPage(sp+1)} className="px-3 py-2 rounded-lg border border-border disabled:opacity-40">Next</button></div>:null;};
  const section=(label:string,desc:string,items:GuidedWorkItem[],page:number,setPage:(n:number)=>void)=>items.length>0&&<div><div className="flex items-baseline gap-2 mt-6 mb-2"><h2 className="text-sm font-bold uppercase tracking-[0.08em] text-primary">{label}</h2><span className="text-xs text-muted-foreground">{items.length} · {desc}</span></div><div className="space-y-3">{paged(items,page).map(card)}</div>{pager(page,setPage,items.length)}</div>;

  return <div className="min-h-screen bg-background">
    <RoleBasedNavigation/>
    <div className="p-5 lg:px-10 pt-24 max-w-5xl mx-auto">
        <AssurancePanel />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div><div className="text-xs font-semibold uppercase tracking-[0.12em] text-primary">Guided Work</div><h1 className="text-3xl font-bold text-foreground mt-1">{firstName?`${firstName}, `:''}here's what needs you.</h1><p className="text-muted-foreground mt-2">Ordin Core is showing the next work derived from existing governance records. No separate task lifecycle is created here.</p></div>
        <div className="flex items-center gap-2">
          {(data.next||data.needsYou.length>0) && <button onClick={startGuidedWork} className="min-h-10 px-3 rounded-lg bg-primary text-primary-foreground inline-flex items-center gap-2 text-sm font-semibold"><ListChecks size={15}/>Start Guided Work</button>}
          <button onClick={load} className="min-h-10 px-3 rounded-lg border border-border inline-flex items-center gap-2 text-sm font-medium"><RefreshCw size={15}/>Refresh</button>
        </div>
      </div>

      <div className="mt-6"><CanonicalEvidenceStrip summary={evidenceSummary} compact /></div>

      {data.degraded && <div className="mt-6 rounded-lg border border-danger-border bg-danger-soft p-4 flex items-start gap-3"><AlertTriangle size={20} className="text-danger shrink-0 mt-1"/><div><div className="font-semibold text-danger">Work list incomplete — data unavailable</div><div className="text-sm text-danger mt-1">Some governance sources could not be loaded, so this list may be missing work. This is not a "nothing due" state. Refresh; if it persists, report it.</div></div></div>}
      {!data.degraded && data.staleAt && <div className="mt-6 rounded-lg border border-warning-border bg-warning-soft p-4 flex items-start gap-3"><AlertTriangle size={20} className="text-warning-ink shrink-0 mt-1"/><div><div className="font-semibold text-warning-ink">Showing last known counts, as of {new Date(data.staleAt).toLocaleTimeString("en-GB")}</div><div className="text-sm text-warning-ink mt-1">The latest refresh failed, so this list may be out of date. Refresh to try again.</div></div></div>}

      {canDoDailyGovernance && !loading && <button onClick={()=>navigate('/governance-dashboard')} className="mt-6 w-full text-left bg-primary/5 border border-primary/30 rounded-lg p-4 flex items-center gap-4 hover:bg-primary/10">
        <div className="w-11 h-11 rounded-full bg-primary text-primary-foreground flex items-center justify-center"><ShieldCheck size={20}/></div><div className="flex-1"><div className="font-semibold">Do Daily Governance</div><div className="text-xs text-muted-foreground">Existing RM Daily Oversight functions remain unchanged.</div></div><ChevronRight size={18} className="text-primary"/>
      </button>}

      {['REGISTERED_MANAGER','DIRECTOR','ADMIN','SUPER_ADMIN'].includes(role) && !loading && <div className="mt-3 w-full bg-card border border-border rounded-lg p-4">
        <div className="flex items-center gap-4">
          <div className="w-11 h-11 rounded-full bg-muted text-foreground flex items-center justify-center shrink-0"><RefreshCw size={20}/></div>
          <div className="flex-1 min-w-0">
            <div className="font-bold text-primary">Recurring Governance Activities</div>
            <div className="text-xs text-muted-foreground">Schedule and manage routine governance checks.</div>
            <div className="text-xs text-muted-foreground mt-0.5">Staff supervisions • Appraisals • Team meetings • Audits</div>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button onClick={()=>navigate('/governance-rhythm?create=1')} className="min-h-10 px-3 rounded-lg bg-primary text-primary-foreground text-sm font-semibold">+ Create Recurring Activity</button>
          <button onClick={()=>navigate('/governance-rhythm')} className="min-h-10 px-3 rounded-lg border border-border text-sm font-medium">Manage Schedules</button>
        </div>
      </div>}

      <div className="mt-6 grid grid-cols-3 gap-3">
        <button onClick={()=>goTab('NEEDS_YOU')} className={`rounded-lg border p-4 text-left ${tab==='NEEDS_YOU'?'border-primary bg-primary/5':'border-border bg-card'}`}><div className="text-xs font-semibold text-muted-foreground">NEEDS YOU</div><div className="text-3xl font-bold mt-1">{data.counts.needsYou}</div></button>
        <button onClick={()=>goTab('WAITING')} className={`rounded-lg border p-4 text-left ${tab==='WAITING'?'border-primary bg-primary/5':'border-border bg-card'}`}><div className="text-xs font-semibold text-muted-foreground">WAITING</div><div className="text-3xl font-bold mt-1">{data.counts.waiting}</div></button>
        <button onClick={()=>goTab('COMPLETE')} className={`rounded-lg border p-4 text-left ${tab==='COMPLETE'?'border-primary bg-primary/5':'border-border bg-card'}`}><div className="text-xs font-semibold text-muted-foreground">COMPLETED TODAY</div><div className="text-3xl font-bold mt-1">{data.counts.completedToday}</div></button>
      </div>

      {loading?<div className="py-20 flex justify-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"/></div>:
      list.length===0?(data.degraded?<div className="mt-6 rounded-lg border border-danger-border bg-card p-10 text-center"><AlertTriangle size={30} className="mx-auto text-danger"/><h2 className="text-xl font-semibold mt-3">List incomplete</h2><p className="text-muted-foreground mt-1">Governance data could not be loaded — this is not confirmation that nothing is due.</p></div>:<div className="mt-6 rounded-lg border border-border bg-card p-10 text-center"><CheckCircle2 size={30} className="mx-auto text-success-ink"/><h2 className="text-xl font-semibold mt-3">Nothing in this queue</h2><p className="text-muted-foreground mt-1">There is no work in this state right now.</p></div>):
      tab==='NEEDS_YOU'?<div>{section('My Work','assigned to you',myWork,pMy,setPMy)}{section('Decisions Due','governance decisions you own',decisions,pDec,setPDec)}</div>:
      <div className="mt-6"><div className="space-y-3">{paged(list,pList).map(card)}</div>{pager(pList,setPList,list.length)}</div>}

      <div className="mt-6 rounded-lg border border-border bg-card p-4 text-xs text-muted-foreground">Guided Work only <strong>reads, prioritises, routes and refreshes</strong>. Governance decisions, completions, escalations, effectiveness ratings, closures and approvals still occur through the existing canonical Ordin Core screens and APIs.</div>
    </div>
  </div>
}
export default MyWork;

import { PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../config/database';
import { reviewObligationsService } from './reviewObligations.service';
import { escalationLifecycleService } from './escalationLifecycle.service';

export type ActionReviewRequirement='COMPLETION_ONLY'|'EFFECTIVENESS_REQUIRED';
export type GovernanceActionInput={
  companyId:string; createdBy:string; title:string; description?:string|null;
  assignedTo?:string|null; dueDate?:Date|string|null; houseId?:string|null; riskId?:string|null;
  governanceReviewId?:string|null; sourcePulseId?:string|null; sourceClusterId?:string|null;
  escalationId?:string|null; incidentId?:string|null; governanceDomain?:string|null;
  // A14/A15: links this task back to the RI finding it was delegated from as a supporting
  // action, so completing it can stamp a "returned" marker on the finding.
  riFindingId?:string|null;
  reviewRequirement:ActionReviewRequirement; intendedOutcome?:string|null;
  // When will effectiveness be reviewed? — distinct from dueDate (the action's own deadline).
  // Optional: if not set at creation, the existing completion-time scheduling flow
  // (actions.controller.ts 'complete') still lets the RM set it then.
  effectivenessDueAt?:Date|string|null;
  // A stable key for THIS allocation attempt (regenerated only after a successful submit, reused
  // across retries of the same attempt) — a double-click or dropped-connection retry resolves
  // atomically to the one row already created instead of racing the SELECT-before-INSERT check.
  idempotencyKey?:string|null;
  // Explicit override: the caller has already shown the similar-work warning and the user chose
  // to create a separate task anyway. Skips the duplicate-candidate check below.
  force?:boolean;
  // Opt-in (Nov 2026 duplicate-prevention brief): throw DuplicateActionCandidateError instead of
  // silently returning the existing match. Default stays off so the other call sites (risks,
  // incidents, governanceDecisions — out of this brief's scope) keep their existing behaviour
  // unchanged; only escalations.service.ts's addTask opts in.
  warnOnDuplicate?:boolean;
};

// Thrown when an open action with the same normalised title and source lineage already exists
// and this is NOT a replay of the same allocation attempt (no/different idempotencyKey). The
// caller must show the existing action and let a human choose (view/reassign/create separate),
// never silently return it as if a new allocation had succeeded.
export class DuplicateActionCandidateError extends Error {
  statusCode = 409;
  code = 'DUPLICATE_CANDIDATE';
  existing: any;
  constructor(existing: any) {
    super('A similar open task already exists for this source.');
    this.existing = existing;
  }
}

const validate=(i:GovernanceActionInput)=>{
  if(!i.companyId||!i.createdBy) throw new Error('Canonical action requires company and creator.');
  if(!String(i.title||'').trim()) throw new Error('Canonical action requires a title.');
  if(!i.reviewRequirement) throw new Error('Choose whether this action is completion-only or requires effectiveness review.');
  if(i.reviewRequirement==='EFFECTIVENESS_REQUIRED' && !String(i.intendedOutcome||'').trim())
    throw new Error('Effectiveness-bearing actions require an intended outcome before work starts.');
  const hasSource=!!(i.riskId||i.governanceReviewId||i.sourcePulseId||i.sourceClusterId||i.escalationId);
  if(i.reviewRequirement==='EFFECTIVENESS_REQUIRED'&&!hasSource)
    throw new Error('Effectiveness-bearing actions require canonical governance lineage.');
};

const insertSql=`INSERT INTO risk_actions
 (id,risk_id,company_id,house_id,title,description,assigned_to,due_date,created_by,status,
  governance_review_id,source_pulse_id,source_cluster_id,intended_outcome,escalation_id,
  governance_domain,review_requirement,incident_id,evidence_contract_version,effectiveness_due_at,idempotency_key,ri_finding_id)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Open',$10,$11,$12,$13,$14,$15,$16,$17,'action-evidence-v1',$18,$19,$20)
 ON CONFLICT (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
 RETURNING *`;

export const canonicalGovernanceActionService={
  async create(input:GovernanceActionInput, client?:PoolClient){
    validate(input);
    const runner=client?client.query.bind(client):query;
    const idemKey=input.idempotencyKey||null;

    // Atomic idempotent replay: the SAME allocation attempt retried (double-click, dropped
    // connection). Resolves to the one row already created — never a duplicate, never silently
    // treated as a fresh allocation (no re-notification, no second audit event upstream).
    if(idemKey){
      const byKey=(await runner(`SELECT * FROM risk_actions WHERE company_id=$1 AND idempotency_key=$2`,[input.companyId,idemKey])).rows[0];
      if(byKey) return {...byKey,__replayed:true};
    }

    // Similar-work warning (doctrine §7.5 / Nov 2026 duplicate-prevention brief): tenant +
    // source decision + normalised title + active lifecycle. This is now a WARNING, not silent
    // suppression — a genuinely new allocation attempt (different/no idempotency key) that
    // matches is surfaced to the caller as a duplicate candidate so a human can view the
    // existing one, reassign/reschedule it, or explicitly create a separate task (force=true).
    // Ad-hoc actions with no source lineage are not deduped.
    const idemTitle=String(input.title||'').trim().toLowerCase();
    const hasLineage=!!(input.governanceReviewId||input.sourcePulseId||input.sourceClusterId||input.escalationId||input.incidentId);
    if(hasLineage && !input.force){
      const existing=(await runner(
        `SELECT ra.*, COALESCE(NULLIF(TRIM(u.first_name||' '||u.last_name),''),'Unassigned') AS assigned_to_name
           FROM risk_actions ra LEFT JOIN users u ON u.id=ra.assigned_to
          WHERE ra.company_id=$1
            AND LOWER(BTRIM(ra.title))=$2
            AND ra.completed_at IS NULL
            AND COALESCE(ra.status,'') NOT IN ('Completed','Complete','Closed','Resolved','Cancelled')
            AND ( ($3::uuid IS NOT NULL AND ra.governance_review_id=$3)
               OR ($4::uuid IS NOT NULL AND ra.source_pulse_id=$4)
               OR ($5::uuid IS NOT NULL AND ra.source_cluster_id=$5)
               OR ($6::uuid IS NOT NULL AND ra.escalation_id=$6)
               OR ($7::uuid IS NOT NULL AND ra.incident_id=$7) )
          ORDER BY ra.created_at LIMIT 1`,
        [input.companyId,idemTitle,input.governanceReviewId||null,input.sourcePulseId||null,input.sourceClusterId||null,input.escalationId||null,input.incidentId||null]
      )).rows[0];
      if(existing){
        if(input.warnOnDuplicate) throw new DuplicateActionCandidateError(existing);
        return existing;
      }
    }
    const params=[uuidv4(),input.riskId||null,input.companyId,input.houseId||null,String(input.title).trim().slice(0,255),
      input.description||null,input.assignedTo||null,input.dueDate||null,input.createdBy,input.governanceReviewId||null,
      input.sourcePulseId||null,input.sourceClusterId||null,input.reviewRequirement==='EFFECTIVENESS_REQUIRED'?String(input.intendedOutcome).trim():null,
      input.escalationId||null,input.governanceDomain||null,input.reviewRequirement,input.incidentId||null,
      input.reviewRequirement==='EFFECTIVENESS_REQUIRED'?(input.effectivenessDueAt||null):null,idemKey,input.riFindingId||null];
    const inserted=(await runner(insertSql,params)).rows[0];
    if(!inserted && idemKey){
      // Lost the race to a concurrent request with the same key — fetch what it created.
      const raced=(await runner(`SELECT * FROM risk_actions WHERE company_id=$1 AND idempotency_key=$2`,[input.companyId,idemKey])).rows[0];
      return {...raced,__replayed:true};
    }
    return inserted;
  },

  async complete(input:{companyId:string;actionId:string;completedBy:string;completionNote?:string|null;completionOutcome:string;completionRationale:string}){
    if(!input.completionOutcome) throw new Error('Outcome is mandatory for action completion.');
    if(!String(input.completionRationale||'').trim()) throw new Error('Completion rationale is required.');
    const action=(await query(`SELECT * FROM risk_actions WHERE id=$1 AND company_id=$2`,[input.actionId,input.companyId])).rows[0];
    if(!action) throw new Error('Action not found.');
    if(/complete|completed|closed|resolved/i.test(String(action.status||''))||action.completed_at) throw new Error('Action is already completed.');
    if(action.review_requirement==='EFFECTIVENESS_REQUIRED' && !String(action.intended_outcome||'').trim())
      throw new Error('Governance Block: this effectiveness-bearing action has no pre-existing intended outcome.');
    const evidence=String(input.completionNote||'').trim()||String(input.completionRationale).trim();
    if(!evidence) throw new Error('Completion evidence is required.');
    const updated=(await query(`UPDATE risk_actions SET status='Completed',completion_note=$1,completion_outcome=$2,
      completion_rationale=$3,completion_evidence=$4,completed_at=NOW(),completed_by=$5
      WHERE id=$6 AND company_id=$7 RETURNING *`,
      [input.completionNote||null,input.completionOutcome,input.completionRationale,evidence,input.completedBy,input.actionId,input.companyId])).rows[0];
    await escalationLifecycleService.syncForAction(input.actionId,input.companyId);
    if(updated.review_requirement==='EFFECTIVENESS_REQUIRED'){
      await reviewObligationsService.open({companyId:input.companyId,type:'ACTION_EFFECTIVENESS',subjectType:'ACTION',subjectId:input.actionId,
        actionId:input.actionId,riskId:updated.risk_id||null,dueAt:updated.effectiveness_due_at||updated.completed_at||new Date(),
        ownerRole:'REGISTERED_MANAGER',reason:'Effectiveness-bearing action completed and requires an effectiveness decision.'});
    } else {
      await reviewObligationsService.complete(input.companyId,'ACTION_EFFECTIVENESS',input.actionId,input.completedBy,'Completion-only action: no effectiveness review required.');
    }
    // A14/A15 return flow: a delegated supporting action reports back onto the finding it was
    // spun off from -- stamped here rather than re-assumed on the finding itself, so it reflects
    // the real work completion, not a client-sent claim.
    if(updated.ri_finding_id){
      await query(`UPDATE ri_findings SET supporting_action_returned_at=NOW(),supporting_action_return_note=$1 WHERE id=$2 AND company_id=$3`,
        [evidence,updated.ri_finding_id,input.companyId]);
    }
    return updated;
  },

  async remediateLegacyEvidence(input:{companyId:string;actionId:string;userId:string;evidence:string;reason:string;source:string;intendedOutcome?:string|null;reviewRequirement:ActionReviewRequirement}){
    const action=(await query(`SELECT * FROM risk_actions WHERE id=$1 AND company_id=$2`,[input.actionId,input.companyId])).rows[0];
    if(!action) throw new Error('Action not found.');
    if(action.evidence_contract_version==='action-evidence-v1') throw new Error('This is not a legacy evidence-gap action.');
    if(!String(input.evidence||'').trim()||!String(input.reason||'').trim()||!String(input.source||'').trim())
      throw new Error('Historical remediation requires evidence, source and a clear reason.');
    if(input.reviewRequirement==='EFFECTIVENESS_REQUIRED'&&!String(input.intendedOutcome||action.intended_outcome||'').trim())
      throw new Error('Historical effectiveness remediation requires a reconstructed intended outcome.');
    const updated=(await query(`UPDATE risk_actions SET
      completion_evidence=COALESCE(NULLIF(completion_evidence,''),$1),
      intended_outcome=CASE WHEN $2='EFFECTIVENESS_REQUIRED' THEN COALESCE(NULLIF(intended_outcome,''),NULLIF($3,'')) ELSE intended_outcome END,
      review_requirement=$2,evidence_contract_version='legacy-remediated-v1',
      evidence_remediated_at=NOW(),evidence_remediated_by=$4,evidence_remediation_reason=$5,evidence_remediation_source=$6
      WHERE id=$7 AND company_id=$8 RETURNING *`,
      [input.evidence.trim(),input.reviewRequirement,input.intendedOutcome||null,input.userId,input.reason.trim(),input.source.trim(),input.actionId,input.companyId])).rows[0];
    if(updated.review_requirement==='EFFECTIVENESS_REQUIRED'&&updated.completed_at&&!updated.effectiveness_outcome)
      await reviewObligationsService.open({companyId:input.companyId,type:'ACTION_EFFECTIVENESS',subjectType:'ACTION',subjectId:input.actionId,
        actionId:input.actionId,riskId:updated.risk_id||null,dueAt:updated.effectiveness_due_at||new Date(),ownerRole:'REGISTERED_MANAGER',
        reason:'Legacy evidence remediated; effectiveness review now requires a documented decision.'});
    return updated;
  }
};

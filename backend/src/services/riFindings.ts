import type { PoolClient } from "pg";
import { canonicalGovernanceActionService } from "./canonicalGovernanceAction.service";
type DB = Pick<PoolClient, "query">;
export type Actor = {
  company_id: string;
  user_id: string;
  role: string;
  assigned_house_ids?: string[];
};
const RI = "RESPONSIBLE_INDIVIDUAL",
  D = "DIRECTOR",
  RM = "REGISTERED_MANAGER";
const leadership = (u: Actor) =>
  [RI, D, "ADMIN", "SUPER_ADMIN"].includes(u.role);
export class FindingError extends Error {}
function check(
  ok: unknown,
  msg = "This operation is unavailable. Refresh the record.",
): asserts ok {
  if (!ok) throw new FindingError(msg);
}
function value(s: unknown) {
  check(
    typeof s === "string" && s.trim() && s.length <= 5000,
    "Enter a description of up to 5,000 characters.",
  );
  return s.trim();
}
function uuid(s: any) {
  check(
    typeof s === "string" &&
      /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(s),
    "Choose a valid record.",
  );
  return s;
}
async function date(db: DB, s: string) {
  check(
    typeof s === "string" &&
      /^\d{4}-\d\d-\d\d$/.test(s) &&
      Number.isFinite(Date.parse(s)) &&
      new Date(s).toISOString().slice(0, 10) === s,
    "Choose a valid deadline.",
  );
  check(
    (
      await db.query(
        "SELECT $1::date >= (now() AT TIME ZONE 'Europe/London')::date AS ok",
        [s],
      )
    ).rows[0].ok,
    "Deadline cannot be in the past.",
  );
  return s;
}
const peopleSQL = `SELECT u.id,concat_ws(' ',u.first_name,u.last_name) AS name,r.capacity,
 u.can_view_all_houses AS wide,ARRAY(SELECT house_id FROM user_houses WHERE user_id=u.id UNION SELECT id FROM houses WHERE manager_id=u.id AND company_id=u.company_id AND NOT EXISTS(SELECT 1 FROM user_houses WHERE user_id=u.id)) AS houses
 FROM users u CROSS JOIN (VALUES ('DIRECTOR'),('REGISTERED_MANAGER')) r(capacity)
 WHERE u.company_id=$1 AND u.status='active' AND
 (EXISTS(SELECT 1 FROM user_roles ur WHERE ur.user_id=u.id AND ur.role::text=r.capacity)
 OR (u.role::text=r.capacity AND NOT EXISTS(SELECT 1 FROM user_roles ur WHERE ur.user_id=u.id)))`;
function eligible(
  people: any[],
  id: string,
  role: string,
  house: string | null,
) {
  check(
    people.some(
      (p) =>
        p.id === id &&
        p.capacity === role &&
        (role === D || (house && (p.wide || p.houses.includes(house)))),
    ),
    "Choose an active Director or an eligible service manager.",
  );
  return id;
}
// Brief (30 Dec 2026, P1 Outstanding Assurance Matters): notifications must be event-linked and
// navigate to the exact record, and overdue items must read distinctly from a routine update --
// both require a real finding id and link, not the previous generic fire-and-forget row.
async function notify(
  db: DB,
  company: string,
  id: string,
  finding: { id: string; overdue?: boolean } | null,
  title: string,
  body: string,
) {
  await db.query(
    `INSERT INTO notifications(id,company_id,user_id,type,title,body,data,link)
 VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7)`,
    [
      company,
      id,
      finding?.overdue ? "ri_assurance_overdue" : "ri_assurance_update",
      title,
      body,
      JSON.stringify(finding ? { finding_id: finding.id } : {}),
      finding ? `/my-work?assuranceFocus=${finding.id}` : null,
    ],
  );
}
async function event(
  db: DB,
  f: any,
  actor: string,
  role: string,
  decision: string,
  note: string,
) {
  await db.query(
    "INSERT INTO ri_finding_events(finding_id,version,actor,capacity,decision,note,snapshot) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [f.id, f.version, actor, role, decision, note, JSON.stringify(f)],
  );
}
async function escalation(db: DB, co: string, h: string | null, id: string) {
  check(
    (
      await db.query(
        `SELECT 1 FROM canonical_escalation_state_v WHERE company_id=$1 AND house_id IS NOT DISTINCT FROM $2::uuid AND id=$3 AND is_open`,
        [co, h, uuid(id)],
      )
    ).rowCount,
    "Choose an open escalation in the same scope.",
  );
  return id;
}
export async function createFindings(
  db: DB,
  co: string,
  actor: string,
  sign: any,
  sites: any[],
  draft: any,
  position: string,
  capacity: string,
) {
  const items = draft?.items ?? [];
  check(
    Array.isArray(items) &&
      items.length <= 50 &&
      items.every(
        (x) => x && ["Request", "Recognition", "Learning"].includes(x.kind),
      ),
    "Invalid findings.",
  );
  const requests = items.filter((x) => x.kind === "Request");
  check(
    position === "Assured" || requests.length,
    "Add at least one response request.",
  );
  check(
    position !== "Not assured" || requests.some((x) => x.escalation_id),
    "Link an open formal escalation.",
  );
  const people = (await db.query(peopleSQL, [co])).rows;
  if (!items.length) {
    const directorsOnce = new Set<string>();
    for (const p of people.filter((p) => p.capacity === D)) {
      if (directorsOnce.has(p.id)) continue;
      directorsOnce.add(p.id);
      await notify(db, co, p.id, null, "Weekly assurance: signed off", `${sign.position} recorded with no response items.`);
    }
  }
  for (const x of items) {
    const site = sites.find((s) => s.house_id === x.house_id);
    const request = x.kind === "Request";
    check(
      site || (!x.house_id && request),
      "Choose an included service for this item.",
    );
    const h = site?.house_id ?? null;
    const director = eligible(people, x.director_id, D, h);
    const owner = x.owner_id ? eligible(people, x.owner_id, RM, h) : null;
    check(request || owner, "Choose a manager to approve team wording.");
    const esc =
      request && x.escalation_id
        ? await escalation(db, co, h, x.escalation_id)
        : null;
    if (request && x.action_id)
      check(
        (
          await db.query(
            "SELECT 1 FROM risk_actions WHERE company_id=$1 AND house_id=$2 AND id=$3",
            [co, h, uuid(x.action_id)],
          )
        ).rowCount,
        "Invalid action scope.",
      );
    const f = (
      await db.query(
        `INSERT INTO ri_findings(company_id,signoff_id,house_id,review_id,director_id,owner_id,kind,question,expected,due,stage,escalation_id,action_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *,due::text AS due`,
        [
          co,
          sign.id,
          h,
          site?.review_id ?? null,
          director,
          owner,
          x.kind,
          value(x.question),
          request ? value(x.expected) : "",
          request ? await date(db, x.due) : null,
          request ? "Response" : "Brief review",
          esc,
          (request && x.action_id) || null,
        ],
      )
    ).rows[0];
    await event(db, f, actor, capacity, "Created", "");
    const title = x.kind === "Request" ? "Weekly assurance: new request" : "Weekly assurance: new item";
    const body = `${x.kind} recorded for ${site?.house || "the provider"}.`;
    // A11 (31 Dec 2026 outstanding corrections): notifications must be sent per MATTER, not
    // deduplicated per recipient across the whole sign-off -- a Director responsible for several
    // houses previously got only the first item's notification and silently missed every other
    // matter raised against them in the same sign-off.
    await notify(db, co, director, f, title, body);
    if (owner) await notify(db, co, owner, f, title, body);
  }
}
// Assurance workflow corrective plan V2 (29 Dec 2026): interim communication (progress updates,
// reminders, leadership commentary, extension requests) must be available to the actors who are
// currently waiting, as actions distinct from the formal Submit/Validate/Accept stage transitions
// ("Acknowledge confirms receipt only; a progress note does not advance a stage").
function choices(u: Actor, f: any) {
  const director = u.role === D && u.user_id === f.director_id;
  const rm =
    u.role === RM &&
    u.user_id === f.owner_id &&
    u.assigned_house_ids?.includes(f.house_id);
  const ri = u.role === RI;
  const a: string[] = [];
  // No silent bypass: Director's direct-to-RI "Submit" is only offered when no RM is assigned, or
  // the Director has formally taken ownership of the response (owner_id === the Director's own
  // id) -- otherwise the RM holds the response and the Director must wait for the RM's own Submit.
  const directorMaySubmit = director && (!f.owner_id || f.owner_id === u.user_id);
  if (f.stage === "Response" && (rm || directorMaySubmit)) {
    a.push("Submit");
  }
  if (f.stage === "Response" && (rm || director)) {
    a.push("Record Progress Update", "Request Deadline Extension");
    // A12: receipt is a one-time, explicit confirmation of the assignment itself -- distinct from
    // Acknowledge Update (interim progress), and only ever offered until someone actually does it.
    if (!f.receipt_acknowledged_at) a.push("Acknowledge Receipt");
    // A14/A15: spin off operational legwork to another service manager without handing over the
    // matter itself (distinct from "Delegate", which reassigns ownership) -- offered again once
    // any previous one has come back, not while one is still outstanding.
    if (f.house_id && (!f.supporting_action_id || f.supporting_action_returned_at))
      a.push("Delegate Supporting Action");
  }
  if (f.stage === "Response" && director && f.owner_id) {
    // Director has delegated to an RM: Director can chase, acknowledge the RM's updates, or
    // formally take the response back over.
    a.push("Request Progress Update", "Remind RM", "Take Ownership");
    // A04: only offer Acknowledge Update when there is actually a pending one to acknowledge --
    // otherwise it acknowledges nothing and the action is meaningless.
    if (f.pending_update_at) a.push("Acknowledge Update");
    // A06: only offer Approve/Decline Extension when an RM has actually requested one -- previously
    // both were always available, letting a Director "approve" an extension nobody asked for.
    if (f.pending_extension_by) a.push("Approve Extension", "Decline Extension");
  }
  if (f.stage === "Director review" && director) a.push("Validate", "Return");
  if (f.stage === "RI review" && ri)
    a.push("Accept", "Request evidence", "Return for action", "Escalate");
  if (["Response", "Director review", "Brief review"].includes(f.stage) && ri) {
    // RI oversight before its own formal review stage: request/chase the Director, record
    // commentary, or escalate a live concern -- but never accept/close before a validated response.
    a.push("Request Progress Update", "Remind Director", "Escalate");
    if (f.pending_update_at) a.push("Acknowledge Update"); // A04: only when one is actually pending
  }
  if ((director || ri) && f.stage !== "Accepted") a.push("Record Leadership Commentary");
  if (["Response", "Brief review"].includes(f.stage) && director && f.house_id)
    a.push("Delegate");
  if (["Response", "Director review", "Brief review"].includes(f.stage) && ri)
    a.push("Change Director");
  if (f.stage === "Brief review" && rm) a.push("Publish", "Withhold");
  if (rm && !f.learning_id && f.review_id) a.push("Link learning");
  return Array.from(new Set(a));
}
export async function listFindings(db: DB, u: Actor) {
  const co = u.company_id;
  check(co);
  const houses = u.assigned_house_ids || [];
  if (["TEAM_LEADER", "SUPPORT_WORKER"].includes(u.role)) {
    const briefs = (
      await db.query(
        `SELECT f.id,h.name AS house,f.published_text,e.recorded_at FROM ri_findings f JOIN houses h ON h.id=f.house_id AND h.company_id=f.company_id JOIN ri_finding_events e ON e.finding_id=f.id AND e.decision='Publish' WHERE f.company_id=$1 AND f.house_id=ANY($2::uuid[]) AND f.stage='Published' ORDER BY e.recorded_at DESC`,
        [co, houses],
      )
    ).rows;
    return { briefs };
  }
  check(leadership(u) || u.role === RM);
  const admin = leadership(u);
  const rows = (
    await db.query(
      `SELECT f.*,f.due::text AS due,f.pending_extension_requested_due::text AS pending_extension_requested_due,h.name AS house,s.week_ending::text AS week,s.acknowledged_by AS signer,
 CASE WHEN $2 THEN s.position END AS conclusion,CASE WHEN $2 THEN s.rationale END AS rationale,
 concat_ws(' ',d.first_name,d.last_name) AS director,concat_ws(' ',m.first_name,m.last_name) AS owner,
 (f.stage='Response' AND f.due<(now() AT TIME ZONE 'Europe/London')::date) AS overdue,
 (SELECT jsonb_agg(jsonb_build_object(
   'actor',concat_ws(' ',a.first_name,a.last_name),'role',e.capacity,'at',e.recorded_at,'decision',e.decision,'note',e.note,
   'stage',e.snapshot->>'stage','due',e.snapshot->>'due',
   'director',concat_ws(' ',ed.first_name,ed.last_name),
   'owner',CASE WHEN e.snapshot->>'owner_id' IS NOT NULL THEN concat_ws(' ',eo.first_name,eo.last_name) END
 ) ORDER BY e.version)
 FROM ri_finding_events e JOIN users a ON a.id=e.actor
 LEFT JOIN users ed ON ed.id=(e.snapshot->>'director_id')::uuid
 LEFT JOIN users eo ON eo.id=(e.snapshot->>'owner_id')::uuid
 WHERE e.finding_id=f.id) AS history
 FROM ri_findings f JOIN provider_review_signoffs s ON s.id=f.signoff_id AND s.company_id=f.company_id
 JOIN users d ON d.id=f.director_id LEFT JOIN users m ON m.id=f.owner_id LEFT JOIN houses h ON h.id=f.house_id
 WHERE f.company_id=$1 AND ($2::boolean OR (f.owner_id=$3 AND f.house_id=ANY($4::uuid[])))
 ORDER BY overdue DESC NULLS LAST,f.due,s.week_ending DESC`,
      [co, admin, u.user_id, houses],
    )
  ).rows;
  const people = admin ? (await db.query(peopleSQL, [co])).rows : [];
  const escalations = admin
    ? (
        await db.query(
          "SELECT id,house_id,reason FROM canonical_escalation_state_v WHERE company_id=$1 AND is_open ORDER BY created_at DESC",
          [co],
        )
      ).rows
    : [];
  const actions = admin
    ? (
        await db.query(
          "SELECT id,house_id,title FROM risk_actions WHERE company_id=$1 AND house_id IS NOT NULL ORDER BY created_at DESC",
          [co],
        )
      ).rows
    : [];
  // Brief (30 Dec 2026, P1 Outstanding Assurance Matters, "Robert's RM interface"): an RM must see
  // that other assurance matters exist in their own service even when they are not the assigned
  // owner, or "all clear" is only ever true of their own slice -- never silently true of the
  // service as a whole. Kept read-only and stripped of confidential content (no question/expected
  // text, no history) so it is awareness only, not a second route to act on someone else's item.
  const oversight =
    !admin && houses.length
      ? (
          await db.query(
            `SELECT f.id,f.kind,f.stage,f.due::text AS due,h.name AS house,
                    (f.stage='Response' AND f.due<(now() AT TIME ZONE 'Europe/London')::date) AS overdue,
                    concat_ws(' ',d.first_name,d.last_name) AS director,
                    concat_ws(' ',m.first_name,m.last_name) AS owner
               FROM ri_findings f
               JOIN houses h ON h.id=f.house_id AND h.company_id=f.company_id
               JOIN users d ON d.id=f.director_id
               LEFT JOIN users m ON m.id=f.owner_id
              WHERE f.company_id=$1 AND f.house_id=ANY($2::uuid[])
                AND f.owner_id IS DISTINCT FROM $3
                AND f.stage NOT IN ('Accepted','Published','Withheld')
              ORDER BY overdue DESC NULLS LAST, f.due`,
            [co, houses, u.user_id],
          )
        ).rows
      : [];
  return {
    people,
    escalations,
    actions,
    oversight,
    rows: rows.map((f) => ({ ...f, choices: choices(u, f) })),
  };
}
export async function changeFinding(db: DB, u: Actor, id: string, b: any) {
  const co = u.company_id;
  check(co);
  const f = (
    await db.query(
      `SELECT f.*,f.due::text AS due,f.pending_extension_requested_due::text AS pending_extension_requested_due,s.acknowledged_by AS signer FROM ri_findings f JOIN provider_review_signoffs s ON f.signoff_id=s.id AND s.company_id=f.company_id WHERE f.company_id=$1 AND f.id=$2 FOR UPDATE OF f`,
      [co, uuid(id)],
    )
  ).rows[0];
  check(
    f && b && f.version === b.version && choices(u, f).includes(b.decision),
  );
  const action = b.decision,
    note = value(b.note);
  let who = f.director_id;
  switch (action) {
    case "Submit":
      // A05: a formal submission must carry a factual outcome, an evidence reference, and an
      // explicit completion confirmation -- not just a free-text note -- before it leaves the
      // responding party's hands.
      check(String(b.outcome || "").trim(), "Record a factual outcome before submitting.");
      check(String(b.evidenceReference || "").trim(), "Provide an evidence reference before submitting.");
      check(b.confirmed === true, "Confirm the response is complete before submitting.");
      f.submission_outcome = value(b.outcome);
      f.submission_evidence_reference = String(b.evidenceReference).trim().slice(0, 500);
      f.submission_confirmed_by = u.user_id;
      f.submission_confirmed_at = new Date().toISOString();
      if (u.role === D) {
        f.stage = "RI review";
        who = f.signer;
      } else f.stage = "Director review";
      break;
    case "Validate":
      f.stage = "RI review";
      who = f.signer;
      break;
    case "Accept":
      f.stage = "Accepted";
      break;
    case "Escalate":
      f.escalation_id = await escalation(db, co, f.house_id, b.escalation_id);
    // fall through
    case "Return":
    case "Request evidence":
    case "Return for action":
      f.stage = "Response";
      f.due = await date(db, b.due);
      break;
    case "Change Director":
      f.director_id = who = eligible(
        (await db.query(peopleSQL, [co])).rows,
        b.person,
        D,
        f.house_id,
      );
      break;
    case "Delegate":
      f.owner_id = eligible(
        (await db.query(peopleSQL, [co])).rows,
        b.person,
        RM,
        f.house_id,
      );
      break;
    case "Publish":
      f.stage = "Published";
      f.published_text = note;
      break;
    case "Withhold":
      f.stage = "Withheld";
      break;
    // Interim communication -- never advances or returns a stage, only logs the event and
    // notifies the relevant recipient ("Acknowledge confirms receipt only; a progress note does
    // not advance a stage").
    case "Record Progress Update":
      who = u.role === RM ? f.director_id : f.owner_id || f.signer;
      // A03/A04: make the update durably visible on the finding itself (a blue "review required"
      // indicator, independent of any overdue warning -- A17), not just a notification that
      // disappears once read, and give "Acknowledge Update" something specific to point at.
      f.pending_update_by = u.user_id;
      f.pending_update_at = new Date().toISOString();
      f.pending_update_note = note;
      break;
    case "Request Progress Update":
    case "Remind RM":
      who = u.role === RI ? f.director_id : f.owner_id || f.director_id;
      break;
    case "Remind Director":
      who = f.director_id;
      break;
    case "Acknowledge Update":
      // A04: persist exactly which update this acknowledges (who raised it, when, and its note),
      // and who acknowledged it and when -- then clear the pending flag so it stops showing as
      // outstanding. Receipt only; does not advance the stage (no f.stage change here).
      check(f.pending_update_at, "There is no pending update to acknowledge.");
      f.acknowledged_update_by = f.pending_update_by;
      f.acknowledged_update_at = f.pending_update_at;
      f.acknowledged_update_note = f.pending_update_note;
      f.acknowledged_update_recipient = u.user_id;
      f.acknowledged_update_recorded_at = new Date().toISOString();
      f.pending_update_by = null;
      f.pending_update_at = null;
      f.pending_update_note = null;
      who = null as any;
      break;
    case "Record Leadership Commentary":
      who = null as any;
      break;
    case "Acknowledge Receipt":
      // A12: confirms receipt of the assignment only -- distinct event, distinct timestamp, never
      // advances the stage (same "receipt is not progress" rule as Acknowledge Update).
      check(!f.receipt_acknowledged_at, "Receipt has already been acknowledged.");
      f.receipt_acknowledged_by = u.user_id;
      f.receipt_acknowledged_at = new Date().toISOString();
      who = null as any;
      break;
    case "Request Deadline Extension":
      // A06: previously recorded no requested date at all -- Approve Extension then accepted
      // whatever date the client happened to send, unconnected to any actual request.
      f.pending_extension_by = u.user_id;
      f.pending_extension_requested_due = await date(db, b.due);
      f.pending_extension_note = note;
      who = f.director_id;
      break;
    case "Approve Extension":
      check(f.pending_extension_by, "There is no pending extension request to approve.");
      f.due = await date(db, f.pending_extension_requested_due);
      who = f.pending_extension_by;
      f.pending_extension_by = null;
      f.pending_extension_requested_due = null;
      f.pending_extension_note = null;
      break;
    case "Decline Extension":
      check(f.pending_extension_by, "There is no pending extension request to decline.");
      who = f.pending_extension_by;
      f.pending_extension_by = null;
      f.pending_extension_requested_due = null;
      f.pending_extension_note = null;
      break;
    case "Take Ownership":
      f.owner_id = u.user_id;
      who = f.signer;
      break;
    case "Delegate Supporting Action": {
      // A14/A15: creates a real, separately-tracked task (completed via the normal Action
      // Tracker/My Work flow, never by this endpoint), linked back to this finding so its
      // completion can report back -- the finding's own owner_id and stage are untouched.
      const delegateTo = eligible(
        (await db.query(peopleSQL, [co])).rows,
        b.person,
        RM,
        f.house_id,
      );
      const task = await canonicalGovernanceActionService.create({
        companyId: co,
        createdBy: u.user_id,
        title: note.slice(0, 255),
        description: note,
        assignedTo: delegateTo,
        houseId: f.house_id,
        dueDate: b.due ? await date(db, b.due) : null,
        reviewRequirement: "COMPLETION_ONLY",
        riFindingId: f.id,
      });
      f.supporting_action_id = task.id;
      f.supporting_action_delegated_to = delegateTo;
      f.supporting_action_delegated_at = new Date().toISOString();
      f.supporting_action_returned_at = null;
      f.supporting_action_return_note = null;
      who = delegateTo;
      break;
    }
    case "Link learning":
      check(
        (
          await db.query(
            "SELECT 1 FROM learning_records WHERE company_id=$1 AND house_id=$2 AND source_type='WEEKLY_REVIEW' AND source_id=$3 AND id=$4",
            [co, f.house_id, f.review_id, uuid(b.learning_id)],
          )
        ).rowCount,
        "Learning must belong to the same service review.",
      );
      f.learning_id = b.learning_id;
      break;
    default:
      throw new FindingError("Unknown decision.");
  }
  const updated = (
    await db.query(
      `UPDATE ri_findings SET version=version+1,stage=$3,due=$4,director_id=$5,owner_id=$6,escalation_id=$7,learning_id=$8,published_text=$9,
         pending_update_by=$10,pending_update_at=$11,pending_update_note=$12,
         acknowledged_update_by=$13,acknowledged_update_at=$14,acknowledged_update_note=$15,
         acknowledged_update_recipient=$16,acknowledged_update_recorded_at=$17,
         pending_extension_by=$18,pending_extension_requested_due=$19,pending_extension_note=$20,
         submission_outcome=$21,submission_evidence_reference=$22,submission_confirmed_by=$23,submission_confirmed_at=$24,
         receipt_acknowledged_by=$25,receipt_acknowledged_at=$26,
         supporting_action_id=$27,supporting_action_delegated_to=$28,supporting_action_delegated_at=$29,
         supporting_action_returned_at=$30,supporting_action_return_note=$31
       WHERE company_id=$1 AND id=$2 RETURNING *,due::text AS due`,
      [
        co,
        id,
        f.stage,
        f.due,
        f.director_id,
        f.owner_id,
        f.escalation_id,
        f.learning_id,
        f.published_text,
        f.pending_update_by || null,
        f.pending_update_at || null,
        f.pending_update_note || null,
        f.acknowledged_update_by || null,
        f.acknowledged_update_at || null,
        f.acknowledged_update_note || null,
        f.acknowledged_update_recipient || null,
        f.acknowledged_update_recorded_at || null,
        f.pending_extension_by || null,
        f.pending_extension_requested_due || null,
        f.pending_extension_note || null,
        f.submission_outcome || null,
        f.submission_evidence_reference || null,
        f.submission_confirmed_by || null,
        f.submission_confirmed_at || null,
        f.receipt_acknowledged_by || null,
        f.receipt_acknowledged_at || null,
        f.supporting_action_id || null,
        f.supporting_action_delegated_to || null,
        f.supporting_action_delegated_at || null,
        f.supporting_action_returned_at || null,
        f.supporting_action_return_note || null,
      ],
    )
  ).rows[0];
  await event(db, updated, u.user_id, u.role, action, note);
  const overdue = updated.stage === "Response" && updated.due && new Date(updated.due) < new Date();
  const title = action === "Acknowledge Update" ? "Weekly assurance: receipt acknowledged" : `Weekly assurance: ${action.toLowerCase()}`;
  for (const recipient of new Set([who, f.owner_id]))
    if (recipient && recipient !== u.user_id)
      await notify(db, co, recipient, { id: updated.id, overdue }, title, note || `${action} recorded.`);
}

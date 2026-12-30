import { useState, useEffect } from "react";
import { apiClient } from "@/services/api";
import { LearningCapture } from "./LearningCapture";
import { toast } from "sonner";
const url = "/weekly-reviews/assurance-items";
const field = "block w-full border rounded-lg bg-background p-2 my-2 text-sm";
const btn =
  "rounded-lg bg-primary text-primary-foreground px-3 py-2 text-sm mr-2 disabled:opacity-50";
function useItems() {
  const [data, set] = useState<any>(),
    [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let alive = true;
    apiClient
      .get(url)
      .then((r) => {
        if (alive) set(r.data);
      })
      .catch(() => {
        if (alive) set({ failed: true });
      });
    return () => {
      alive = false;
    };
  }, [refresh]);
  return { data, reload: () => setRefresh((n) => n + 1) };
}
function pick(
  label: string,
  rows: any[],
  val: string,
  set: (v: string) => void,
) {
  return (
    <label className="block text-xs font-medium">
      {label}
      <select
        className={field}
        value={val || ""}
        onChange={(e) => set(e.target.value)}
      >
        <option value="">Select…</option>
        {rows.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name || r.reason || r.title || r.id}
          </option>
        ))}
      </select>
    </label>
  );
}
function managers(data: any, h: string) {
  return data.people.filter(
    (p: any) =>
      p.capacity === "REGISTERED_MANAGER" &&
      h &&
      (p.wide || p.houses.includes(h)),
  );
}
function directors(data: any) {
  return data.people.filter((p: any) => p.capacity === "DIRECTOR");
}
export function FindingEditor({ sites, items, setItems, conclusion }: any) {
  const { data, reload } = useItems();
  if (!data) return <p>Loading assurance options…</p>;
  if (!data.people)
    return (
      <button type="button" onClick={reload}>
        Unable to load options. Retry
      </button>
    );
  return (
    <section className="my-4 space-y-3 text-sm">
      <strong>Requests and team feedback</strong>
      <p>
        Keep confidential commentary above. Each item below is visible to its
        assigned manager. Team drafts need manager approval.
      </p>
      {conclusion && conclusion !== "Assured" && (
        <p className="font-semibold">
          Add a response request
          {conclusion === "Not assured"
            ? " and link an open escalation. Use the Escalation Log to create it first."
            : "."}
        </p>
      )}
      {items.map((x: any, i: number) => {
        const update = (patch: any) =>
          setItems(
            items.map((v: any, j: number) =>
              i === j ? { ...v, ...patch } : v,
            ),
          );
        const req = x.kind === "Request";
        return (
          <fieldset key={i} className="border p-3 rounded-xl">
            <legend>
              {i + 1}. {x.kind}
            </legend>
            {pick(
              "Service",
              [
                ...(req ? [{ id: "provider", name: "Provider-wide" }] : []),
                ...sites.map((s: any) => ({ id: s.house_id, name: s.house })),
              ],
              x.house_id || (req ? "provider" : ""),
              (v) =>
                update({
                  house_id: v === "provider" ? "" : v,
                  owner_id: "",
                  action_id: "",
                  escalation_id: "",
                }),
            )}
            {pick("Accountable Director", directors(data), x.director_id, (v) =>
              update({ director_id: v }),
            )}
            {x.house_id &&
              pick(
                req
                  ? "Delegate to RM (optional)"
                  : "Manager approving team wording",
                managers(data, x.house_id),
                x.owner_id,
                (v) => update({ owner_id: v }),
              )}
            <label>
              {req ? "Question or gap" : "Suggested wording for this service"}
              <textarea
                className={field}
                value={x.question || ""}
                onChange={(e) => update({ question: e.target.value })}
              />
            </label>
            {req && (
              <>
                <label>
                  Evidence or response required
                  <textarea
                    className={field}
                    value={x.expected || ""}
                    onChange={(e) => update({ expected: e.target.value })}
                  />
                </label>
                <label>
                  Response due
                  <input
                    className={field}
                    type="date"
                    value={x.due || ""}
                    onChange={(e) => update({ due: e.target.value })}
                  />
                </label>
                {pick(
                  "Link open escalation",
                  data.escalations.filter(
                    (e: any) => e.house_id === (x.house_id || null),
                  ),
                  x.escalation_id,
                  (v) => update({ escalation_id: v }),
                )}
                {x.house_id &&
                  pick(
                    "Link existing action (optional)",
                    data.actions.filter((e: any) => e.house_id === x.house_id),
                    x.action_id,
                    (v) => update({ action_id: v }),
                  )}
              </>
            )}
            <button
              type="button"
              className="underline"
              onClick={() =>
                setItems(items.filter((_: any, j: number) => i !== j))
              }
            >
              Remove item
            </button>
          </fieldset>
        );
      })}
      <div>
        {["Request", "Recognition", "Learning"].map((kind) => (
          <button
            type="button"
            key={kind}
            className="mr-3 underline"
            onClick={() => setItems([...items, { kind }])}
          >
            + {kind}
          </button>
        ))}
      </div>
    </section>
  );
}
function Item({ f, data, reload }: any) {
  const [decision, choose] = useState(""),
    [note, setNote] = useState(""),
    [due, setDue] = useState(""),
    [person, setPerson] = useState(""),
    [esc, setEsc] = useState(""),
    [learning, setLearning] = useState(""),
    [busy, setBusy] = useState(false);
  async function send() {
    if (!note.trim())
      return toast.error("Enter the response or decision reason.");
    if (
      decision === "Publish" &&
      !window.confirm(
        "Publish this wording to the whole service at " +
          f.house +
          "?\n\n" +
          note,
      )
    )
      return;
    setBusy(true);
    try {
      await apiClient.post(url + "/" + f.id, {
        decision,
        note,
        due,
        person,
        version: f.version,
        escalation_id: esc,
        learning_id: learning,
      });
      toast.success("Recorded");
      choose("");
      reload();
    } catch (e: any) {
      toast.error(e.message || "Unable to save. Refresh and try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="border-t py-3">
      <summary className="cursor-pointer">
        <b>
          {f.house || "Provider"} · {f.kind}
        </b>{" "}
        · {f.week} · {f.stage}{" "}
        {f.overdue && <strong className="text-red-600">Overdue</strong>}{" "}
        {f.due && " · Due " + f.due}
        <br />
        {f.director} {f.owner && " / " + f.owner}
      </summary>
      {f.conclusion && (
        <a
          className="underline"
          href={"/service-review-rollup?weekEnding=" + f.week}
        >
          Signed review · {f.conclusion}
        </a>
      )}
      <p className="whitespace-pre-wrap my-2">{f.question}</p>
      <p className="font-semibold">{f.expected}</p>
      {f.escalation_id && (
        <a
          className="underline mr-4"
          href={"/escalation-log?escalationId=" + f.escalation_id}
        >
          Escalation history
        </a>
      )}
      {f.action_id && (
        <a className="underline mr-3" href={"/my-actions?focus=" + f.action_id}>
          Linked action
        </a>
      )}
      {f.learning_id && (
        <a className="underline" href={"/learning?focus=" + f.learning_id}>
          Learning record
        </a>
      )}
      <details className="my-3">
        <summary>Decision history</summary>
        {f.history.map((e: any) => (
          <div key={e.state.version} className="p-2 border-l-2 my-2">
            <b>
              {e.decision} · {e.actor} ({e.role})
            </b>{" "}
            · {new Date(e.at).toLocaleString("en-GB")}
            <p>{e.note}</p>
            <small>
              {e.state.stage} {e.state.due && " · Due " + e.state.due} ·
              Director {e.state.director_id}{" "}
              {e.state.owner_id && " · RM " + e.state.owner_id}
            </small>
          </div>
        ))}
      </details>
      {f.choices.length > 0 &&
        pick(
          "Next step",
          f.choices.map((id: string) => ({ id, name: id })),
          decision,
          (v) => {
            choose(v);
            setNote(v === "Publish" ? f.question : "");
            setPerson("");
            setDue("");
            setEsc("");
          },
        )}
      {decision && (
        <fieldset disabled={busy}>
          {decision === "Delegate" &&
            pick(
              "Service manager",
              managers(data, f.house_id),
              person,
              setPerson,
            )}
          {decision === "Change Director" &&
            pick("New Director", directors(data), person, setPerson)}
          {decision === "Escalate" &&
            pick(
              "Existing open escalation",
              data.escalations.filter((e: any) => e.house_id === f.house_id),
              esc,
              setEsc,
            )}
          {[
            "Escalate",
            "Return",
            "Request evidence",
            "Return for action",
          ].includes(decision) && (
            <label>
              New deadline
              <input
                type="date"
                className={field}
                value={due}
                onChange={(e) => setDue(e.target.value)}
              />
            </label>
          )}
          {decision === "Request Deadline Extension" && (
            <label>
              Requested deadline
              <input
                type="date"
                className={field}
                value={due}
                onChange={(e) => setDue(e.target.value)}
              />
            </label>
          )}
          {decision === "Approve Extension" && (
            <label>
              Approved deadline
              <input
                type="date"
                className={field}
                value={due}
                onChange={(e) => setDue(e.target.value)}
              />
            </label>
          )}
          {decision === "Link learning" && (
            <>
              <LearningCapture
                sourceType="WEEKLY_REVIEW"
                sourceId={f.review_id}
                houseId={f.house_id}
                sourceContext={{ label: f.question, service: f.house }}
                onDone={(id) => {
                  if (id) {
                    setLearning(id);
                    setNote("Linked weekly learning");
                  }
                }}
              />
              <label>
                Saved learning ID
                <input
                  className={field}
                  value={learning}
                  onChange={(e) => setLearning(e.target.value)}
                />
              </label>
            </>
          )}
          <label>
            {decision === "Publish"
              ? "Approved text for all staff in this service. Remove identifying details."
              : "Response, evidence or decision reason"}
            <textarea
              className={field}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <button type="button" className={btn} onClick={send}>
            {decision}
          </button>
        </fieldset>
      )}
    </details>
  );
}
export function AssurancePanel() {
  const { data, reload } = useItems();
  const [archive, toggle] = useState(false);
  if (!data) return null;
  if (data.failed)
    return (
      <button type="button" onClick={reload}>
        Assurance unavailable · Retry
      </button>
    );
  if (data.briefs)
    return data.briefs.length ? (
      <details className="p-4 bg-card border rounded-xl my-3">
        <summary>
          Team Brief · Approved leadership feedback ({data.briefs.length})
        </summary>
        {data.briefs.map((b: any) => (
          <div key={b.id} className="py-2">
            <strong>
              {b.house} · {new Date(b.recorded_at).toLocaleDateString("en-GB")}
            </strong>
            <p className="whitespace-pre-wrap">{b.published_text}</p>
          </div>
        ))}
      </details>
    ) : null;
  const open = data.rows.filter(
    (f: any) => !["Accepted", "Published", "Withheld"].includes(f.stage),
  );
  return (
    <section className="bg-card border p-4 rounded-xl text-sm my-4 break-words">
      <div className="flex gap-3 flex-wrap">
        <strong>Outstanding Assurance Matters ({open.length})</strong>
        <button
          type="button"
          className="underline"
          onClick={() => toggle(!archive)}
        >
          {archive ? "Outstanding only" : "Include history"}
        </button>
        <button type="button" onClick={reload}>
          Refresh
        </button>
      </div>
      {(archive ? data.rows : open).map((f: any) => (
        <Item key={f.id + ":" + f.version} f={f} data={data} reload={reload} />
      ))}
    </section>
  );
}

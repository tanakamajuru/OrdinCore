import { AssurancePanel } from "./AssurancePanel";
import { useState, useEffect } from "react";
import { RoleBasedNavigation } from "./RoleBasedNavigation";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { toast } from "sonner";
import apiClient from "@/services/apiClient";
import { Shield, Activity, Check, Lock, ArrowLeft, ArrowRight, Send, Clock, Users, FileDown, History, Sparkles } from "lucide-react";
import { WeeklyGovernanceTeamReport } from "./weeklyGovernanceTeamReport/WeeklyGovernanceTeamReport";
import { mapWeeklyReviewToTeamReport } from "./weeklyGovernanceTeamReport/mapWeeklyReviewToTeamReport";
import { RMWeeklyGovernanceWorkspace } from "./RMWeeklyGovernanceWorkspace";
import { useConfirmDialog } from "@/hooks/useConfirmDialog";

// 13-step Weekly Governance Review wizard. Steps unlock in order; steps 2–10
// auto-populate from the week's data; the RM supplies overall position and
// narrative, then finalises (locks) for RI/Director validation.
//
// The three "domain spotlight" steps (8–10) are sector-aware: a Supported Living
// service reviews Safeguarding / Medication / Workforce, while a Domiciliary round
// reviews Safeguarding / Visit Reliability / Care Continuity — the domains its
// sector-specific signal library actually captures.
const buildSteps = (isDomiciliary: boolean) => [
  "Scope", "Signal Volume", "Pattern Summary", "Cluster Review", "Risk Touchpoint",
  "Action Effectiveness", "Escalations",
  "Safeguarding",
  isDomiciliary ? "Visit Reliability" : "Medication",
  isDomiciliary ? "Care Continuity" : "Workforce",
  "Daily Oversight", "Overall Position", "Narrative",
];
const POSITIONS = ["Stable", "Watch", "Concern", "Escalating", "Serious Concern"];

export function WeeklyReview() {
  const navigate = useNavigate();
  const { confirm, ConfirmModal } = useConfirmDialog();
  const { id } = useParams();
  // Guided Work deep-links carry the EXACT service + week to review (?houseId=&weekEnding=).
  // Honour them so opening "24 Hurst Grove" opens 24 Hurst Grove, not the RM's default house.
  const [searchParams] = useSearchParams();
  const urlHouseId = searchParams.get("houseId") || "";
  const urlWeekEnding = searchParams.get("weekEnding") || "";
  const user = JSON.parse(localStorage.getItem("user") || "{}");
  const userRole = (localStorage.getItem("userRole") || user.role || "").toUpperCase().replace(/-/g, "_");
  const isSenior = ["DIRECTOR", "ADMIN", "SUPER_ADMIN", "RESPONSIBLE_INDIVIDUAL"].includes(userRole);

  const [houses, setHouses] = useState<any[]>([]);
  const [houseId, setHouseId] = useState("");
  // "Show the work first": RM lands on the per-service status list; opening a card shows the editor.
  const [view, setView] = useState<"list" | "editor">("list");
  const [overview, setOverview] = useState<any>(null);
  const [wrTab, setWrTab] = useState<"outstanding" | "completed" | "history">("outstanding");
  const [weekEnding, setWeekEnding] = useState(searchParams.get("weekEnding") || new Date().toISOString().split("T")[0]);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [preview, setPreview] = useState<any>(null);
  const [escStats, setEscStats] = useState<any>(null);
  const [form, setForm] = useState<any>({});
  const [status, setStatus] = useState("Draft");
  const [validation, setValidation] = useState<any>(null);
  const [aiDrafting, setAiDrafting] = useState(false);
  const [step, setStep] = useState(0);
  const [doneStep, setDoneStep] = useState(0);
  const [acks, setAcks] = useState<{ total: number; acknowledged: number; roster: any[] } | null>(null);
  const [priorWeeks, setPriorWeeks] = useState<any[]>([]);
  const [showPrior, setShowPrior] = useState(false);
  // Step 11 — the week's daily governance oversight (the daily Team Briefs signed off for this
  // site across the review week), so the weekly review is grounded in the daily record.
  const [weekLogs, setWeekLogs] = useState<any[]>([]);
  const [weekLogsBusy, setWeekLogsBusy] = useState(false);
  const [, setTlNoReview] = useState(false);
  // The full published review (incl. the backend-enriched team_report) for the Team Leader's
  // structured Weekly Governance Team Report view.
  const [teamReview, setTeamReview] = useState<any>(null);

  const isTeamLeader = userRole === "TEAM_LEADER";
  // Director / Responsible Individual VALIDATE reviews (approve / challenge / reopen) — they do not
  // author them, so they must never hit the RM-only authoring preview (which 403s). They get a
  // read-only view of the finalised review plus the validation actions. ADMIN/SUPER_ADMIN retain
  // authoring access.
  const isValidator = ["DIRECTOR", "RESPONSIBLE_INDIVIDUAL"].includes(userRole);

  const [tlReviews, setTlReviews] = useState<any[]>([]);
  // Published-reviews list: default to the last 24 hours, widen with a date range, paginate.
  const [wkFrom, setWkFrom] = useState("");
  const [wkTo, setWkTo] = useState("");
  const [wkPage, setWkPage] = useState(1);
  const WK_PAGE_SIZE = 10;

  // A Team Leader doesn't author reviews — they READ the ones published for their service(s)
  // and acknowledge them. Landing on /weekly-review (no id), show a list of published reviews
  // to view (by date & house); an empty state if none exist yet.
  useEffect(() => {
    if (!isTeamLeader || (id && id !== "new")) { setTlNoReview(false); return; }
    (async () => {
      try {
        const res: any = await apiClient.get(`/weekly-reviews/for-me`);
        const list: any[] = res.data?.data || res.data || [];
        setTlReviews(Array.isArray(list) ? list : []);
        setTlNoReview((Array.isArray(list) ? list : []).length === 0);
      } catch { setTlReviews([]); setTlNoReview(true); }
      finally { setIsLoading(false); }
    })();
  }, [isTeamLeader, id]);

  const set = (k: string, v: any) => setForm((p: any) => ({ ...p, [k]: v }));
  const statusU = (status || "").toUpperCase();
  const locked = statusU === "LOCKED" || status === "pending_validation" || statusU === "PUBLISHED";
  const isValidatedLocked = statusU === "LOCKED" || validation?.validation_status === "Approved";
  const isPublished = statusU === "PUBLISHED";
  const myId = user.id || user.user_id;
  const myAck = acks?.roster?.find((r: any) => r.id === myId);

  useEffect(() => { if (!isTeamLeader && !isValidator) loadHouses(); else setIsLoading(false); }, [isTeamLeader, isValidator]);
  // Authoring loader (preview + wizard) is RM/ADMIN/SUPER_ADMIN only — never fire it for a Team
  // Leader OR a Director/RI, whose /preview call is access-denied. They get a read-only view.
  useEffect(() => { if (houseId && !isTeamLeader && !isValidator) loadReview(houseId); }, [houseId, id, weekEnding, isTeamLeader, isValidator]);

  // Team Leader (read+acknowledge) or Director/RI (read+validate) opening a specific review: load it
  // READ-ONLY via findById (no preview) — never the authoring wizard. "validate" is the queue
  // route (My Work "reviews to validate"), not a real id — don't fetch /weekly-reviews/validate.
  useEffect(() => {
    if ((!isTeamLeader && !isValidator) || !id || id === "new" || id === "validate") return;
    (async () => {
      try {
        setIsLoading(true);
        const rv = (await apiClient.get(`/weekly-reviews/${id}`)).data?.data;
        setReviewId(rv.id);
        setTeamReview(rv);
        setForm(rv.content || {});
        setStatus(rv.status || "Draft");
        setValidation({ validation_status: rv.validation_status, validation_comment: rv.validation_comment });
      } catch (e: any) { toast.error(e?.response?.data?.message || "Failed to load review"); }
      finally { setIsLoading(false); }
    })();
  }, [isTeamLeader, isValidator, id]);

  // Validator queue: the finalised reviews awaiting a decision, shown when no specific review is open.
  const [valQueue, setValQueue] = useState<any[]>([]);
  useEffect(() => {
    if (!isValidator || (id && id !== "new" && id !== "validate")) return;
    apiClient.get("/weekly-reviews/awaiting-validation")
      .then((r: any) => setValQueue(r.data?.data ?? r.data ?? []))
      .catch(() => setValQueue([]));
  }, [isValidator, id]);

  const loadHouses = async () => {
    try {
      // Site-scoped, not cross-site: the weekly review is a per-site governance record, so the
      // picker offers only the services THIS manager is assigned to. Fall back to all company
      // houses only when the user has no explicit house assignments (e.g. a fresh Director).
      const uid = user.id || user.user_id;
      let list: any[] = [];
      if (uid) {
        try {
          const scoped = await apiClient.get(`/users/${uid}/houses`);
          const sd = scoped.data?.data || scoped.data || [];
          list = Array.isArray(sd) ? sd : (sd.items || []);
        } catch { list = []; }
      }
      if (!Array.isArray(list) || list.length === 0) {
        const res = await apiClient.get("/houses?limit=100");
        const data = res.data?.data || res.data || [];
        list = Array.isArray(data) ? data : (data.items || []);
      } else if (uid) {
        // Field report 19 Oct 2026: the Weekly Review Outstanding queue correctly listed a service
        // where this RM is the ASSIGNED REVIEWER (houses.assigned_reviewer_id), but this picker only
        // offered their operational user_houses sites — a different assignment mechanism. Being the
        // designated weekly reviewer for a service must be enough to open its review even if the RM
        // isn't also given everyday operational access to it via user_houses.
        try {
          const all = await apiClient.get("/houses?limit=100");
          const allHouses = all.data?.data || all.data || [];
          const allList: any[] = Array.isArray(allHouses) ? allHouses : (allHouses.items || []);
          const known = new Set(list.map((h: any) => h.id));
          for (const h of allList) {
            if (!known.has(h.id) && h.assigned_reviewer_id === uid) { list.push(h); known.add(h.id); }
          }
        } catch { /* scoped list alone still works */ }
      }
      setHouses(list);
      // A guided-work deep-link's houseId wins (open the service the RM actually clicked), as long
      // as it is one this manager may review; otherwise fall back to their assigned/first house.
      const fromUrl = urlHouseId && list.find((h: any) => h.id === urlHouseId) ? urlHouseId : "";
      const def = fromUrl || (list.find((h: any) => h.id === user.assigned_house_id) ? user.assigned_house_id : list[0]?.id);
      // A My Work deep-link opens that service directly; otherwise show the service list first.
      setView(fromUrl ? "editor" : "list");
      if (def) setHouseId(def); else setIsLoading(false);
    } catch { toast.error("Failed to load services"); setIsLoading(false); }
  };

  const loadOverview = async () => {
    try { const r: any = await apiClient.get("/weekly-reviews/overview"); setOverview(r?.data?.data ?? r?.data ?? null); }
    catch { setOverview(null); }
  };
  useEffect(() => {
    if (!isTeamLeader && !isValidator && view === "list") loadOverview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTeamLeader, isValidator, view]);

  const loadReview = async (hid: string) => {
    try {
      setIsLoading(true);
      const [pv, es] = await Promise.all([
        apiClient.get(`/weekly-reviews/preview?house_id=${hid}&week_ending=${weekEnding}`),
        apiClient.get(`/escalations/stats`).catch(() => ({})),
      ]);
      setPreview(pv.data?.data || {});
      setEscStats((es as any)?.data?.data || (es as any)?.data || {});
      const auto = pv.data?.data?.auto_population || {};
      const activeId = id && id !== "new" ? id : null;
      if (activeId) {
        const rv = (await apiClient.get(`/weekly-reviews/${activeId}`)).data?.data;
        // Fix list #15: an empty response used to throw on rv.id and show "hit a snag".
        if (!rv || typeof rv !== "object") throw new Error("This weekly review could not be loaded.");
        setReviewId(rv.id);
        setForm(rv.content || {});
        setStatus(rv.status || "Draft");
        setStep(Math.min(12, rv.step_reached ? rv.step_reached - 1 : 0));
        setDoneStep(Math.min(12, rv.step_reached ? rv.step_reached - 1 : 0));
        setValidation({ validation_status: rv.validation_status, validation_comment: rv.validation_comment });
      } else {
        setForm({
          step1_services: [hid],
          step3_pulse_count: auto.pulse_count,
          step4_signals: auto.signals,
          step5_repeats: auto.repeats,
          step6_worsening: auto.worsening,
          step7_improvements: auto.improvements,
          step10_risk_analysis: (auto.active_risks || []),
        });
        setStep(0); setDoneStep(0); setStatus("Draft"); setReviewId(null); setValidation(null);
      }
    } catch (e: any) { toast.error(e?.response?.data?.message || e?.message || "Failed to prepare review"); }
    finally { setIsLoading(false); }
  };

  // Pull the seven daily governance logs for the week ending on `weekEnding` for this site.
  // Reuses the by-date endpoint (per day) so it works against the live daily-log store; only
  // completed/ signed-off briefs are shown.
  const loadWeekLogs = async () => {
    if (!houseId) return;
    setWeekLogsBusy(true);
    try {
      const end = new Date(`${weekEnding}T00:00:00`);
      const days: string[] = [];
      for (let i = 6; i >= 0; i--) { const d = new Date(end); d.setDate(end.getDate() - i); days.push(d.toISOString().slice(0, 10)); }
      const results = await Promise.all(days.map((date) =>
        apiClient.get(`/governance/daily-log/by-date?house_id=${houseId}&date=${date}`)
          .then((r) => ({ date, log: r.data?.data }))
          .catch(() => ({ date, log: null }))
      ));
      setWeekLogs(results.filter((r) => r.log && (r.log.completed || r.log.team_brief || r.log.leadership_narrative)));
    } catch { setWeekLogs([]); }
    finally { setWeekLogsBusy(false); }
  };
  useEffect(() => {
    if (step === 10 && houseId) loadWeekLogs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, houseId, weekEnding]);

  const auto = preview?.auto_population || {};
  // Every one of these MUST be an array before it reaches a .map/.filter in render. The
  // backend returns some auto-population fields (repeats/worsening/improvements) as summary
  // STRINGS, and the form persists whatever it was given — so guard against a string slipping
  // through as `repeats`, which previously crashed the whole review with "map is not a function".
  const asArr = (...cands: any[]): any[] => { for (const c of cands) if (Array.isArray(c)) return c; return []; };
  const signals: any[] = asArr(auto.signals, form.step4_signals);
  const hi = signals.filter((s) => ["High", "Critical"].includes(s.severity)).length;
  const repeats: any[] = asArr(auto.repeats, form.step5_repeats);
  const activeRisks: any[] = asArr(auto.active_risks, form.step10_risk_analysis);
  const domainCount = (needle: string) => signals.filter((s) => {
    const ds = Array.isArray(s.risk_domain) ? s.risk_domain : [s.risk_domain];
    return ds.some((d: any) => String(d || "").toLowerCase().includes(needle));
  }).length;

  // The selected service's sector drives the sector-aware step labels and the three
  // domain spotlight steps. Domiciliary rounds and Supported Living houses both live in
  // the houses list, distinguished by house.sector.
  const selectedSector = String(houses.find((h) => h.id === houseId)?.sector || "SUPPORTED_LIVING").toUpperCase();
  const isDomiciliary = selectedSector === "DOMICILIARY";
  const STEPS = buildSteps(isDomiciliary);

  // AI draft — fills the narrative + lessons from the week's live data. The manager reviews and
  // edits before signing off; nothing is finalised by AI.
  // 24 Nov 2026 brief ("Weekly Review: minimal-risk corrections"): this used to overwrite
  // step15_narrative/lessons_learnt unconditionally, silently discarding whatever the RM had
  // already typed. Now asks before replacing any non-empty existing text.
  const generateAiDraft = async () => {
    if (!houseId) { toast.error("Select a service first."); return; }
    const hasExisting = !!(form.step15_narrative?.trim() || form.lessons_learnt?.trim());
    if (hasExisting) {
      const ok = await confirm({ message: "This will replace your existing narrative and/or lessons learnt with the AI draft. Continue?", confirmLabel: "Replace" });
      if (ok === null) return;
    }
    setAiDrafting(true);
    try {
      const res = await apiClient.post(`/weekly-reviews/ai-draft`, { house_id: houseId, week_ending: weekEnding });
      const d = res.data?.data || res.data;
      if (d?.narrative) { set("step15_narrative", d.narrative); set("step15_narrative_ai", d.narrative); }
      if (d?.provenance) set("step15_narrative_provenance", d.provenance);
      if (d?.lessons_learnt) set("lessons_learnt", d.lessons_learnt);
      toast.success("AI draft generated — review and edit before signing off.");
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Couldn't generate an AI draft.");
    } finally { setAiDrafting(false); }
  };

  const persist = async (nextStep: number, extra: any = {}) => {
    const res = await apiClient.post(`/weekly-reviews`, {
      house_id: houseId,
      week_ending: weekEnding,
      content: form,
      step_reached: nextStep + 1,
      ...extra,
    });
    const saved = res.data?.data || res.data;
    if (saved?.id) setReviewId(saved.id);
    return saved;
  };

  const validateStep = (s: number): string | null => {
    if (s === 11 && !form.step14_overall_position) return "Choose an overall governance position.";
    return null;
  };

  const advance = async () => {
    const err = validateStep(step);
    if (err) { toast.error(err); return; }
    setIsSaving(true);
    try {
      if (step < 12) { await persist(step + 1); setStep(step + 1); setDoneStep(Math.max(doneStep, step + 1)); window.scrollTo(0, 0); }
    } catch { toast.error("Failed to save progress"); }
    finally { setIsSaving(false); }
  };

  const finalise = async () => {
    setIsSaving(true);
    try {
      // The wizard has 13 steps (index 0–12). Finalising from the last step marks all 13 done
      // → step_reached = 13 (persist adds 1). Passing 13 here would produce step_reached 14 → a
      // "Step 14 of 13" glitch, so pass the last index (12).
      const saved = await persist(12);
      const activeId = id && id !== "new" ? id : (reviewId || saved?.id);
      if (userRole === "REGISTERED_MANAGER") {
        await apiClient.post(`/weekly-reviews/${activeId}/finalise`, {});
        toast.success("Weekly Review finalised & sent for RI validation");
        setStatus("pending_validation");
      } else {
        await persist(12, { status: "LOCKED" });
        toast.success("Weekly Review locked & published");
        setStatus("Locked");
      }
      navigate("/dashboard");
    } catch (e: any) { toast.error(e?.response?.data?.message || e?.message || "Failed to finalise review"); }
    finally { setIsSaving(false); }
  };

  const saveWorkspaceDraft = async () => {
    setIsSaving(true);
    try { await persist(12); toast.success("Weekly governance draft saved"); }
    catch (e: any) { toast.error(e?.response?.data?.message || "Failed to save draft"); }
    finally { setIsSaving(false); }
  };

  const loadAcks = async (rid: string) => {
    try {
      const res = await apiClient.get(`/weekly-reviews/${rid}/acknowledgements`);
      const ak = res.data?.data;
      setAcks(ak && typeof ak === "object" ? { ...ak, roster: Array.isArray(ak.roster) ? ak.roster : [] } : null);
    } catch { /* roster optional */ }
  };

  useEffect(() => {
    const rid = (id && id !== "new") ? id : reviewId;
    if (rid && (isPublished || isValidatedLocked)) loadAcks(rid);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, reviewId, id]);

  const publishToTeam = async () => {
    const rid = (id && id !== "new") ? id : reviewId;
    if (!rid) return;
    setIsSaving(true);
    try {
      const res = await apiClient.post(`/weekly-reviews/${rid}/publish`, {});
      const n = res.data?.data?.recipients;
      toast.success(`Published to the team${typeof n === "number" ? ` · ${n} notified` : ""}`);
      setStatus("published");
      loadAcks(rid);
    } catch { toast.error("Failed to publish — the review must be validated first."); }
    finally { setIsSaving(false); }
  };

  const acknowledge = async () => {
    const rid = (id && id !== "new") ? id : reviewId;
    if (!rid) return;
    try {
      await apiClient.post(`/weekly-reviews/${rid}/acknowledge`, {});
      toast.success("Marked as read");
      loadAcks(rid);
    } catch { toast.error("Failed to acknowledge"); }
  };

  const downloadPdf = async () => {
    const rid = (id && id !== "new") ? id : reviewId;
    if (!rid) return;
    try {
      const base = (import.meta as any).env?.VITE_API_URL || "http://localhost:3001/api/v1";
      const resp = await fetch(`${base}/weekly-reviews/${rid}/pdf`, {
        headers: { Authorization: `Bearer ${localStorage.getItem("authToken")}` },
      });
      if (!resp.ok) throw new Error();
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = `weekly-review-${new Date().toISOString().slice(0, 10)}.pdf`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch { toast.error("Failed to download PDF"); }
  };

  const togglePrior = async () => {
    if (showPrior) { setShowPrior(false); return; }
    setShowPrior(true);
    if (priorWeeks.length || !houseId) return;
    try {
      const res = await apiClient.get(`/weekly-reviews/house/${houseId}`);
      const rid = (id && id !== "new") ? id : reviewId;
      const prior = res.data?.data;
      setPriorWeeks((Array.isArray(prior) ? prior : []).filter((r: any) => r && r.id !== rid));
    } catch { /* archive optional */ }
  };

  const doValidate = async (vStatus: string) => {
    // Guard against a missing id — without one the URL becomes /weekly-reviews//validate and 404s.
    const rid = (id && id !== "new") ? id : reviewId;
    if (!rid) { toast.error("Open a specific finalised review before validating."); return; }
    const comment = await confirm({ message: `Enter ${vStatus.toLowerCase()} comment:`, requireReason: true, confirmLabel: "Submit" });
    if (comment === null) return;
    setIsSaving(true);
    try {
      await apiClient.post(`/weekly-reviews/${rid}/validate`, { validation_status: vStatus, validation_comment: comment });
      toast.success(`Review ${vStatus.toLowerCase()}`);
      // Directors/RI reload the read-only record (findById); they must not hit the RM-only preview.
      if (isValidator) {
        const rv = (await apiClient.get(`/weekly-reviews/${rid}`)).data?.data;
        setTeamReview(rv); setForm(rv.content || {}); setStatus(rv.status || "Draft");
        setValidation({ validation_status: rv.validation_status, validation_comment: rv.validation_comment });
      } else if (houseId) { loadReview(houseId); }
    } catch (e: any) { toast.error(e?.response?.data?.message || e?.message || "Failed to validate"); }
    finally { setIsSaving(false); }
  };

  const card = "bg-card border border-border rounded-lg p-6 shadow-sm";
  const area = "w-full h-32 px-4 py-3 bg-input-background border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary resize-none";
  const isAuto = step >= 1 && step <= 9;

  if (isLoading) return <div className="min-h-screen bg-background"><RoleBasedNavigation /><div className="pt-28 text-center text-muted-foreground">Preparing review…</div></div>;

  // Team Leaders (and viewers) landing without a specific review see the READ list, by date &
  // house — never the authoring wizard.
  if (isTeamLeader && (!id || id === "new")) {
    const wkTime = (r: any) => new Date(r.published_at || r.updated_at || r.week_ending || r.created_at || 0).getTime();
    const wkUsingRange = !!(wkFrom || wkTo);
    const wkFiltered = [...tlReviews]
      .sort((a, b) => wkTime(b) - wkTime(a))
      .filter((r) => {
        const t = wkTime(r);
        if (wkUsingRange) {
          if (wkFrom && t < new Date(wkFrom + "T00:00:00").getTime()) return false;
          if (wkTo && t > new Date(wkTo + "T23:59:59").getTime()) return false;
          return true;
        }
        return Date.now() - t <= 24 * 60 * 60 * 1000; // default: last 24 hours
      });
    const wkTotalPages = Math.max(1, Math.ceil(wkFiltered.length / WK_PAGE_SIZE));
    const wkSafePage = Math.min(wkPage, wkTotalPages);
    const wkPaged = wkFiltered.slice((wkSafePage - 1) * WK_PAGE_SIZE, wkSafePage * WK_PAGE_SIZE);
    return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="w-full pt-28 p-6 max-w-3xl mx-auto">
        <AssurancePanel />
        <div className="flex items-center gap-3 mb-5">
          <div className="p-3 bg-primary/10 rounded-lg text-primary"><Shield size={22} /></div>
          <div>
            <h1 className="text-2xl font-semibold text-foreground">Weekly Governance Review</h1>
            <p className="text-sm text-muted-foreground">Published reviews for your service — open one to read and acknowledge.</p>
          </div>
        </div>

        {/* Date-range filter — defaults to the last 24 hours until a range is chosen. */}
        <div className="flex flex-wrap items-end gap-4 mb-5">
          <div className="flex flex-col gap-1">
            <label className="text-xs uppercase tracking-wide text-muted-foreground">From</label>
            <input type="date" value={wkFrom} onChange={(e) => { setWkFrom(e.target.value); setWkPage(1); }}
              className="border border-border rounded-lg p-2 text-sm bg-background" />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs uppercase tracking-wide text-muted-foreground">To</label>
            <input type="date" value={wkTo} onChange={(e) => { setWkTo(e.target.value); setWkPage(1); }}
              className="border border-border rounded-lg p-2 text-sm bg-background" />
          </div>
          {wkUsingRange ? (
            <button onClick={() => { setWkFrom(""); setWkTo(""); setWkPage(1); }} className="text-sm text-primary hover:underline pb-2">Reset to last 24h</button>
          ) : (
            <span className="text-sm text-muted-foreground pb-2">Showing the last 24 hours — pick a range to see earlier reviews.</span>
          )}
        </div>

        {wkFiltered.length === 0 ? (
          <div className="bg-card border border-dashed border-border rounded-lg p-12 text-center text-muted-foreground">
            {tlReviews.length === 0
              ? "No weekly review has been published for your service yet. When your Registered Manager finalises and publishes it, it will appear here to read and acknowledge."
              : wkUsingRange ? "No reviews in this date range — try widening it." : "No reviews published in the last 24 hours. Pick a date range to see earlier ones."}
          </div>
        ) : (
          <div className="bg-card border border-border rounded-lg divide-y divide-border">
            {wkPaged.map((r: any) => (
              <button key={r.id} onClick={() => navigate(`/weekly-review/${r.id}`)}
                className="w-full text-left px-4 py-3 flex items-center justify-between gap-3 hover:bg-muted/40">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">Week ending {r.week_ending ? new Date(r.week_ending).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "—"}</div>
                  <div className="text-xs text-muted-foreground">{r.house_name}{r.position ? ` · ${r.position}` : ""}</div>
                </div>
                {r.acknowledged
                  ? <span className="text-xs text-success-ink flex items-center gap-1"><Check size={13} /> Read</span>
                  : <span className="text-xs text-warning-ink flex items-center gap-1"><Clock size={13} /> Not read</span>}
              </button>
            ))}
          </div>
        )}
        {wkTotalPages > 1 && (
          <div className="flex items-center justify-between pt-3">
            <button onClick={() => setWkPage((p) => Math.max(1, p - 1))} disabled={wkSafePage <= 1}
              className="text-sm px-3 py-2 rounded-lg border border-border disabled:opacity-40 hover:bg-muted">Prev</button>
            <span className="text-xs text-muted-foreground">Page {wkSafePage} of {wkTotalPages} · {wkFiltered.length} review{wkFiltered.length === 1 ? "" : "s"}</span>
            <button onClick={() => setWkPage((p) => Math.min(wkTotalPages, p + 1))} disabled={wkSafePage >= wkTotalPages}
              className="text-sm px-3 py-2 rounded-lg border border-border disabled:opacity-40 hover:bg-muted">Next</button>
          </div>
        )}
      </div>
    </div>
  );
  }

  // Team Leader reading a specific published review — read-only, plus acknowledge. Never the wizard.
  if (isTeamLeader && id && id !== "new") {
    const c = form || {};
    return (
      <div className="min-h-screen bg-background">
        <RoleBasedNavigation />
        <div className="w-full pt-28 p-6 max-w-3xl mx-auto">
          <AssurancePanel />
          <button onClick={() => navigate("/weekly-review")} className="text-sm text-primary hover:underline mb-4 inline-flex items-center gap-1"><ArrowLeft size={14} /> All reviews</button>
          <div className="flex items-center gap-3 mb-5">
            <div className="p-3 bg-primary/10 rounded-lg text-primary"><Shield size={22} /></div>
            <div>
              <h1 className="text-2xl font-semibold text-foreground">Weekly Governance Review</h1>
              <p className="text-sm text-muted-foreground">Leadership position: <b>{c.step14_overall_position || "—"}</b> · published for your service.</p>
            </div>
          </div>

          {/* Structured, team-facing Weekly Governance Team Report — replaces the old narrative /
              lessons blocks. It carries its own acknowledgement (receipt-only). */}
          {teamReview ? (
            <WeeklyGovernanceTeamReport
              report={{
                ...mapWeeklyReviewToTeamReport(teamReview),
                acknowledgedAt: myAck?.acknowledged ? (myAck.acknowledged_at || new Date().toISOString()) : null,
                acknowledgedBy: myAck?.name || myAck?.acknowledged_by || null,
              }}
              onAcknowledge={async () => { await acknowledge(); }}
            />
          ) : (
            <div className={card}><p className="text-sm text-muted-foreground">Loading the weekly report…</p></div>
          )}
        </div>
      </div>
    );
  }

  // Director / Responsible Individual: validate a finalised review — read-only, plus Approve /
  // Challenge / Reopen. Never the authoring wizard, never the RM-only preview.
  if (isValidator) {
    const c = form || {};
    const vStatus = validation?.validation_status;
    if (!id || id === "new" || id === "validate") {
      return (
        <div className="min-h-screen bg-background">
          <RoleBasedNavigation />
          <div className="w-full pt-28 p-6 max-w-3xl mx-auto">
            <AssurancePanel />
            <div className="flex items-center gap-3 mb-5">
              <div className="p-3 bg-primary/10 rounded-lg text-primary"><Shield size={22} /></div>
              <div>
                <h1 className="text-2xl font-semibold text-foreground">Weekly Reviews to Validate</h1>
                <p className="text-sm text-muted-foreground">You validate reviews the Registered Manager finalises — you don't author them.</p>
              </div>
            </div>
            {valQueue.length ? (
              <div className="space-y-2">
                {valQueue.map((r: any) => (
                  <button key={r.id} onClick={() => navigate(`/weekly-review/${r.id}`)}
                    className={`${card} w-full text-left hover:border-primary transition-colors flex items-center justify-between gap-3`}>
                    <div>
                      <p className="font-medium text-foreground">{r.house_name || "Service"}</p>
                      <p className="text-sm text-muted-foreground">Week ending {r.week_ending} · finalised by {r.created_by_name || "Registered Manager"}{r.rm_finalised_at ? ` · ${new Date(r.rm_finalised_at).toLocaleDateString("en-GB")}` : ""}</p>
                    </div>
                    <span className="text-xs font-medium text-warning-ink bg-warning-soft rounded-full px-3 py-1 shrink-0">Awaiting validation</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className={card}><p className="text-sm text-muted-foreground">No finalised reviews are awaiting validation right now. When a Registered Manager finalises one, it appears here (and you'll be notified) to Approve, Challenge or Reopen.</p></div>
            )}
          </div>
        </div>
      );
    }
    return (
      <div className="min-h-screen bg-background">
        {ConfirmModal}
        <RoleBasedNavigation />
        <div className="w-full pt-28 p-6 max-w-3xl mx-auto">
          <AssurancePanel />
          <button onClick={() => navigate(-1)} className="text-sm text-primary hover:underline mb-4 inline-flex items-center gap-1"><ArrowLeft size={14} /> Back</button>
          <div className="flex items-center gap-3 mb-5">
            <div className="p-3 bg-primary/10 rounded-lg text-primary"><Shield size={22} /></div>
            <div>
              <h1 className="text-2xl font-semibold text-foreground">Validate Weekly Review</h1>
              <p className="text-sm text-muted-foreground">Leadership position: <b>{c.step14_overall_position || "—"}</b> · {status}</p>
            </div>
          </div>

          {vStatus && (
            <div className={`${card} mb-4 border-l-4 ${vStatus === "Approved" ? "border-success-border" : "border-warning-border"}`}>
              <p className="text-sm font-medium">Validation: {vStatus}</p>
              {validation?.validation_comment && <p className="text-sm text-muted-foreground mt-1">{validation.validation_comment}</p>}
            </div>
          )}

          {/* 24 Nov 2026 brief ("Weekly Review: minimal-risk corrections"): approval previously
              relied on just the narrative and learning fields, with no concise view of management
              position, outstanding concerns or the team briefing the RM compiled. All from existing
              available fields — no new endpoint, approval state or second AI call. */}
          <div className="space-y-4">
            <div className={card}>
              <h2 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Management position</h2>
              <p className="text-sm font-semibold text-foreground">{c.step14_overall_position || "—"}</p>
            </div>
            <div className={card}>
              <h2 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Governance narrative</h2>
              <p className="text-sm leading-7 whitespace-pre-line text-foreground">{c.step15_narrative || "—"}</p>
            </div>
            {c.lessons_learnt && (
              <div className={card}>
                <h2 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Lessons learnt</h2>
                <p className="text-sm leading-7 whitespace-pre-line text-foreground">{c.lessons_learnt}</p>
              </div>
            )}
            {c.unresolved_concerns_text && (
              <div className={card}>
                <h2 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Outstanding concerns</h2>
                <p className="text-sm leading-7 whitespace-pre-line text-foreground">{c.unresolved_concerns_text}</p>
              </div>
            )}
            {c.collective_daily_brief_summary && (
              <div className={card}>
                <h2 className="text-xs uppercase tracking-widest text-muted-foreground mb-2">Team briefing summary</h2>
                <p className="text-sm leading-7 whitespace-pre-line text-foreground">{c.collective_daily_brief_summary}</p>
              </div>
            )}
            <details className={card}>
              <summary className="text-xs uppercase tracking-widest text-muted-foreground cursor-pointer select-none">Full review detail</summary>
              <div className="mt-3 space-y-3 text-sm">
                {c.anticipated_risks?.rm_note && <p><b className="text-foreground">Week-ahead expectations:</b> <span className="whitespace-pre-line">{c.anticipated_risks.rm_note}</span></p>}
                {Array.isArray(c.anticipated_risks?.items) && c.anticipated_risks.items.length > 0 && (
                  <div><b className="text-foreground">Anticipated risks:</b>
                    <ul className="list-disc pl-5 mt-1">{c.anticipated_risks.items.map((a: any, i: number) => <li key={i}>{a.theme} — {a.reason}</li>)}</ul>
                  </div>
                )}
              </div>
            </details>
          </div>

          <div className="flex flex-wrap gap-2 justify-end mt-5">
            {(vStatus === "Approved" || statusU === "LOCKED" || isPublished) && (
              <>
                <button onClick={downloadPdf} className="px-4 py-2 rounded-lg border border-border text-sm flex items-center gap-2"><FileDown size={14} /> Download PDF</button>
                {!isPublished && <button onClick={publishToTeam} disabled={isSaving} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm flex items-center gap-2 disabled:opacity-50"><Send size={14} /> Publish to team</button>}
              </>
            )}
            <button onClick={() => doValidate("Reopened")} disabled={isSaving} className="px-4 py-2 rounded-lg border border-border text-sm">Reopen</button>
            <button onClick={() => doValidate("Challenged")} disabled={isSaving} className="px-4 py-2 rounded-lg bg-[var(--oc-warning-solid)] text-white text-sm disabled:opacity-50">Challenge</button>
            <button onClick={() => doValidate("Approved")} disabled={isSaving || vStatus === "Approved"} className="px-4 py-2 rounded-lg bg-[var(--oc-success-solid)] text-white text-sm disabled:opacity-50">{vStatus === "Approved" ? "Approved" : "Approve"}</button>
          </div>
        </div>
      </div>
    );
  }

  // "Show the work first" — the RM lands on a per-service status list for the current reporting
  // period. Completing one service never removes the others (one review per service-period).
  if (userRole === "REGISTERED_MANAGER" && view === "list") {
    const ov = overview || { services: [], summary: { completed: 0, total: 0 }, period: null };
    const svcs: any[] = ov.services || [];
    const period = ov.period;
    const dueDay = period?.due ? new Date(period.due).toLocaleDateString("en-GB", { weekday: "long" }) : "";
    const fmtD = (d: any) => d ? new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "—";
    const isOutstanding = (s: any) => s.state === "NOT_STARTED" || s.state === "IN_PROGRESS";
    const isDone = (s: any) => s.state === "COMPLETED" || s.state === "AWAITING_VALIDATION";
    const shown = wrTab === "outstanding" ? svcs.filter(isOutstanding) : wrTab === "completed" ? svcs.filter(isDone) : svcs;
    const META: Record<string, { label: string; cls: string; btn: string }> = {
      NOT_STARTED: { label: "Not started", cls: "bg-muted text-muted-foreground", btn: "Start review" },
      IN_PROGRESS: { label: "In progress", cls: "bg-info-soft text-info", btn: "Continue review" },
      AWAITING_VALIDATION: { label: "Submitted – awaiting validation", cls: "bg-warning-soft text-warning-ink", btn: "View review" },
      COMPLETED: { label: "Completed", cls: "bg-success-soft text-success-ink", btn: "View signed review" },
    };
    const open = (s: any) => { setHouseId(s.house_id); setWeekEnding(String(s.week_ending).slice(0, 10)); setReviewId(null); setStatus("Draft"); setView("editor"); };
    return (
      <div className="min-h-screen bg-background">
        <RoleBasedNavigation />
        <main className="w-full pt-28 p-6 max-w-4xl mx-auto">
          <div className="mb-4">
            <h1 className="text-2xl font-semibold text-foreground">Weekly Review</h1>
            <p className="text-sm text-muted-foreground">Review each service once for this reporting period.{period ? ` Reporting period ${fmtD(period.start)} – ${fmtD(period.end)}${dueDay ? ` · due ${dueDay}` : ""}.` : ""}</p>
          </div>
          <div className="flex items-center justify-between gap-3 mb-3 border-b border-border">
            <div className="flex gap-2">
              {([["outstanding", `Outstanding (${svcs.filter(isOutstanding).length})`], ["completed", `Completed (${svcs.filter(isDone).length})`], ["all", `All (${svcs.length})`]] as const).map(([k, label]) => (
                <button key={k} onClick={() => setWrTab(k as any)} className={`px-3 py-2 text-sm border-b-2 -mb-px transition-colors ${wrTab === k ? "border-primary text-primary font-medium" : "border-transparent text-muted-foreground hover:text-foreground"}`}>{label}</button>
              ))}
            </div>
            <span className="text-sm font-semibold text-success-ink whitespace-nowrap">{ov.summary.completed} of {ov.summary.total} completed</span>
          </div>
          <div className="space-y-3">
            {shown.length === 0 ? (
              <div className="text-sm text-muted-foreground bg-muted/30 border border-dashed border-border rounded-lg p-6 text-center">{wrTab === "outstanding" ? "No outstanding weekly reviews for this period. Completed and submitted reviews are under the Completed tab." : "No weekly review for this period in this view."}</div>
            ) : shown.map((s: any) => {
              const m = META[s.state] || META.NOT_STARTED;
              return (
                <div key={s.house_id} className="bg-card border border-border rounded-lg p-4 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-semibold text-foreground">{s.house_name}</p>
                    <p className="text-xs text-muted-foreground">Week ending {fmtD(s.week_ending)}{s.reviewer_name ? ` · ${s.reviewer_name}` : ""}{s.state === "IN_PROGRESS" && s.last_saved_at ? ` · saved ${new Date(s.last_saved_at).toLocaleDateString("en-GB")}` : ""}{s.state === "COMPLETED" && s.completed_at ? ` · completed ${new Date(s.completed_at).toLocaleDateString("en-GB")}` : ""}</p>
                    <span className={`inline-block mt-2 text-xs font-semibold px-2 py-1 rounded ${s.overdue ? "bg-danger-soft text-danger" : m.cls}`}>{s.overdue ? `Overdue · ${m.label}` : m.label}</span>
                  </div>
                  <button onClick={() => open(s)} className="shrink-0 px-3 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold">{m.btn}</button>
                </div>
              );
            })}
          </div>
        </main>
      </div>
    );
  }

  if (userRole === "REGISTERED_MANAGER") {
    return <div className="min-h-screen bg-background">{ConfirmModal}<RoleBasedNavigation/><main className="w-full pt-28 p-6 max-w-7xl mx-auto"><div className="mb-5"><button onClick={() => { setView("list"); loadOverview(); }} className="text-sm text-primary hover:underline mb-2 inline-flex items-center gap-1"><ArrowLeft size={14}/> Back to services</button><h1 className="text-2xl font-semibold">Weekly Governance Review</h1><p className="text-sm text-muted-foreground">Review the week’s evidence, record management judgement and preview what will be published.</p></div><RMWeeklyGovernanceWorkspace houses={houses} houseId={houseId} weekEnding={weekEnding} preview={preview} form={form} locked={locked} saving={isSaving} aiDrafting={aiDrafting} status={status} onHouseChange={(v) => { setHouseId(v); setReviewId(null); setStatus("Draft"); }} onWeekChange={(v) => { setWeekEnding(v); setReviewId(null); setStatus("Draft"); }} onField={set} onSave={saveWorkspaceDraft} onAiDraft={generateAiDraft} onFinalise={finalise} onDownload={downloadPdf}/></main></div>;
  }

  const stepBody = () => {
    switch (step) {
      case 0: return (
        <div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium mb-2">Service scope</label>
              <select value={houseId} onChange={(e) => {
                  // Switching service starts a fresh review bound to THAT service, so a review can
                  // never be saved against the previously-selected house. If we're on an existing
                  // review's URL, drop back to the base route so the new house's draft is used.
                  setHouseId(e.target.value);
                  setReviewId(null); setStep(0); setDoneStep(0); setStatus("Draft"); setValidation(null);
                  if (id && id !== "new") navigate("/weekly-review");
                }} disabled={locked}
                className="w-full bg-input-background border border-border rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-primary">
                {(() => {
                  const dom = houses.filter((h: any) => String(h.sector || "").toUpperCase() === "DOMICILIARY");
                  const sl = houses.filter((h: any) => String(h.sector || "SUPPORTED_LIVING").toUpperCase() !== "DOMICILIARY");
                  // Group only when the company runs both sectors; a single-sector provider
                  // just gets a flat list (no redundant single-group header).
                  if (dom.length && sl.length) return (
                    <>
                      <optgroup label="Supported Living">{sl.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}</optgroup>
                      <optgroup label="Domiciliary Care">{dom.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}</optgroup>
                    </>
                  );
                  return houses.map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>);
                })()}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2">Week ending</label>
              <input type="date" value={weekEnding} onChange={(e) => setWeekEnding(e.target.value)} disabled={locked}
                className="w-full bg-input-background border border-border rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-primary" />
            </div>
          </div>
          {preview?.week_range && <p className="text-xs text-muted-foreground mt-2">Reviewing {preview.week_range.start} → {preview.week_range.end}.</p>}
        </div>
      );
      case 1: return <p className="text-sm leading-7"><b>{auto.pulse_count ?? signals.length ?? 0} signals</b> captured this week, of which <b>{hi}</b> were High or Critical.</p>;
      case 2: return <p className="text-sm leading-7">The engine identified <b>{repeats.length}</b> repeat pattern{repeats.length === 1 ? "" : "s"} reaching review.</p>;
      case 3: return repeats.length ? <ul className="text-sm space-y-2">{repeats.map((r, i) => <li key={i} className="border-b border-border/50 pb-2">{typeof r === "string" ? r : (r.label || r.risk_domain || JSON.stringify(r))}</li>)}</ul> : <p className="text-sm text-muted-foreground">No clusters reached threshold this week.</p>;
      case 4: return <p className="text-sm leading-7"><b>{activeRisks.length}</b> active risk{activeRisks.length === 1 ? "" : "s"} on the register, each traceable to a promoted cluster.</p>;
      case 5: return <p className="text-sm leading-7">Action effectiveness is rated in the Action Tracker; two consecutive Ineffective ratings push a risk back into escalation. {activeRisks.length} risk{activeRisks.length === 1 ? "" : "s"} have linked actions.</p>;
      case 6: return <p className="text-sm leading-7"><b>{escStats?.open ?? escStats?.total ?? 0}</b> open escalation{(escStats?.open ?? 0) === 1 ? "" : "s"}, each carrying an SLA due date and swept for overdue.</p>;
      case 7: return <p className="text-sm leading-7"><b>{domainCount("safeguard")}</b> safeguarding signal{domainCount("safeguard") === 1 ? "" : "s"}. Any single safeguarding signal triggers immediate review.</p>;
      case 8: return isDomiciliary
        ? <p className="text-sm leading-7"><b>{domainCount("visit")}</b> visit-reliability signal{domainCount("visit") === 1 ? "" : "s"} (missed, late or short calls) this week. Any pattern here is a direct risk to people receiving care at home.</p>
        : <p className="text-sm leading-7"><b>{domainCount("medication")}</b> medication governance signal{domainCount("medication") === 1 ? "" : "s"} this week.</p>;
      case 9: return isDomiciliary
        ? <p className="text-sm leading-7"><b>{domainCount("continuity")}</b> care-continuity signal{domainCount("continuity") === 1 ? "" : "s"} (care plan not followed, handover gaps, missed double-ups) recorded.</p>
        : <p className="text-sm leading-7"><b>{domainCount("workforce") + domainCount("staffing")}</b> workforce / staffing signal{(domainCount("workforce") + domainCount("staffing")) === 1 ? "" : "s"} recorded.</p>;
      case 10: {
        // One consolidated weekly summary of THIS site's daily governance oversight over the review
        // period — not individual day records. Scoped to the reviewed house (houseId), so a house's
        // weekly evidence never mixes with another service's.
        const houseName = houses.find((h: any) => h.id === houseId)?.name || "this service";
        const signedOff = weekLogs.filter((w: any) => w.log?.completed).length;
        return (
        <div>
          <p className="text-sm text-muted-foreground mb-3">A single weekly summary of this site's daily governance oversight — the daily Team Briefs the manager signed off across the review period, consolidated. This grounds the weekly position in the daily record.</p>
          {weekLogsBusy ? (
            <p className="text-sm text-muted-foreground">Loading the week's daily oversight…</p>
          ) : weekLogs.length === 0 ? (
            <div className="bg-muted/40 border border-dashed border-border rounded-lg p-4 text-sm text-muted-foreground">No daily governance briefs were signed off for this site during the review week.</div>
          ) : (
            <div className="border border-border rounded-lg p-4 bg-card">
              <div className="flex items-center justify-between gap-2 mb-3 pb-2 border-b border-border/60">
                <span className="text-sm font-semibold text-foreground">Weekly Daily‑Oversight Summary · {houseName}</span>
                <span className="text-xs text-muted-foreground">{signedOff} of 7 days signed off</span>
              </div>
              <div className="space-y-3">
                {weekLogs.map((w: any) => {
                  const brief = String(w.log.team_brief || w.log.leadership_narrative || w.log.daily_note || "").trim();
                  const by = w.log.published_by_name || w.log.reviewed_by_name || "—";
                  const day = new Date(`${w.date}T00:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "2-digit", month: "short" });
                  return (
                    <div key={w.date} className="text-sm leading-6">
                      <span className="font-semibold text-foreground">{day}</span>
                      <span className="text-xs text-muted-foreground">{w.log.completed ? " · signed off" : " · draft"}{by !== "—" ? ` · ${by}` : ""}</span>
                      <p className="text-foreground whitespace-pre-line mt-1">{brief || "—"}</p>
                    </div>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground mt-3 pt-2 border-t border-border/60">Consolidated from {weekLogs.length} daily brief{weekLogs.length === 1 ? "" : "s"} for {houseName} this period.</p>
            </div>
          )}
        </div>
        );
      }
      case 11: return (
        <div>
          <label className="block text-sm font-medium mb-2">Overall governance position</label>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            {POSITIONS.map((p) => (
              <button key={p} type="button" disabled={locked} onClick={() => set("step14_overall_position", p)}
                className={`px-2 py-3 rounded-lg border text-xs sm:text-sm ${form.step14_overall_position === p ? "bg-primary text-primary-foreground border-transparent" : "bg-card border-border hover:border-primary/50"}`}>{p}</button>
            ))}
          </div>
        </div>
      );
      case 12: {
        const antItems = (form.anticipated_risks?.items ?? preview?.anticipated ?? []) as any[];
        const setAnt = (items: any[], note?: string) => set("anticipated_risks", { items, rm_note: note ?? (form.anticipated_risks?.rm_note || "") });
        return (
        <div>
          <p className="text-sm text-muted-foreground mb-2">Finalising locks the record permanently.</p>
          <div className="bg-muted/40 rounded-lg p-4 text-sm leading-7 mb-3">
            This week {auto.pulse_count ?? 0} signals produced {repeats.length} threshold pattern{repeats.length === 1 ? "" : "s"} and {activeRisks.length} register entr{activeRisks.length === 1 ? "y" : "ies"}. Leadership position: <b>{form.step14_overall_position || "—"}</b>.
          </div>
          {Array.isArray(auto.interventions) && auto.interventions.length > 0 && (
            <div className="bg-primary/5 border border-primary/20 rounded-lg p-3 mb-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-primary mb-2">Leadership interventions in progress</p>
              <ul className="text-sm space-y-1">
                {auto.interventions.map((iv: any, i: number) => (
                  <li key={i} className="flex items-start justify-between gap-2">
                    <span><b>{iv.theme}</b> — {iv.intervention}{iv.owner_name ? ` (${iv.owner_name})` : ""}</span>
                    <span className="text-xs text-muted-foreground shrink-0">{iv.status}</span>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground mt-2">Evidence of what leadership is <i>doing</i> about the recurring themes — carried into this review.</p>
            </div>
          )}
          <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
            <label className="block text-sm font-medium">Governance narrative <span className="text-warning-ink font-normal">(your own words — required)</span></label>
            {!locked && (
              <button
                type="button"
                onClick={generateAiDraft}
                disabled={aiDrafting}
                className="inline-flex items-center gap-2 text-xs font-semibold px-3 py-2 rounded-lg border border-primary/40 text-primary hover:bg-primary/5 disabled:opacity-50"
                title="Draft the narrative & lessons from this week's live data — you review and edit before signing off"
              >
                <Sparkles size={14} /> {aiDrafting ? "Generating…" : "Generate report"}
              </button>
            )}
          </div>
          <textarea className={area} disabled={locked} value={form.step15_narrative || ""} onChange={(e) => set("step15_narrative", e.target.value)} placeholder="The defensible account of what leadership understood and decided this week…" />
          <p className="text-xs text-muted-foreground mt-1">Drafted from the week's data — always review and edit; you remain accountable for the signed record.</p>

          <label className="block text-sm font-medium mt-4 mb-2">Lessons learnt <span className="text-warning-ink font-normal">(required)</span></label>
          <textarea className={area} disabled={locked} value={form.lessons_learnt || ""} onChange={(e) => set("lessons_learnt", e.target.value)} placeholder="What worked, what didn't, what changes next week…" />

          <label className="block text-sm font-medium mt-4 mb-1">Week ahead — anticipated risks</label>
          <p className="text-xs text-muted-foreground mb-2">Pre-filled from live data (deteriorating trajectory, open escalations, overdue actions). Confirm or remove.</p>
          <div className="space-y-1 mb-2">
            {antItems.length === 0 ? (
              <p className="text-xs text-muted-foreground">None flagged — add a note below if none are anticipated.</p>
            ) : antItems.map((a: any) => (
              <div key={a.risk_id} className="border border-border rounded px-3 py-2 text-sm">
                <span><b>{a.theme}</b> — {a.reason}</span>
              </div>
            ))}
          </div>
          <textarea className={area} disabled={locked} value={form.anticipated_risks?.rm_note || ""} onChange={(e) => setAnt(antItems, e.target.value)} placeholder="Manager note on the week ahead…" />
        </div>
        );
      }
      default: return null;
    }
  };

  return (
    <div className="min-h-screen bg-background">
      {ConfirmModal}
      <RoleBasedNavigation />
      <div className="w-full pt-28 p-6">
        <div className="flex items-center gap-3 mb-3">
          <div className="p-3 bg-primary/10 rounded-lg text-primary"><Shield size={22} /></div>
          <div>
            <h1 className="text-2xl font-semibold text-foreground">Weekly Governance Review</h1>
            <p className="text-sm text-muted-foreground">13 sequential steps · sections 2–10 auto-populate · locked after finalisation.</p>
          </div>
        </div>

        {/* Which service this review is for — prominent so a review is never authored against the
            wrong service, and the sector (Supported Living vs Domiciliary Care) is explicit. */}
        {(() => {
          const h = houses.find((x) => x.id === houseId);
          const name = h?.name || "Select a service";
          return (
            <div className={`mb-5 flex flex-wrap items-center gap-2 rounded-lg border px-4 py-3 ${isDomiciliary ? "border-neutral-border bg-neutral-soft dark:bg-[var(--oc-neutral-solid)]/30" : "border-primary/30 bg-primary/5"}`}>
              <span className="text-xs uppercase tracking-widest text-muted-foreground">Reviewing</span>
              <span className="text-base font-semibold text-foreground">{name}</span>
              <span className={`text-xs font-semibold px-2 py-1 rounded-full ${isDomiciliary ? "bg-[var(--oc-neutral-solid)]/20 text-neutral-ink dark:text-neutral-ink" : "bg-primary/15 text-primary"}`}>
                {isDomiciliary ? "Domiciliary Care" : "Supported Living"}
              </span>
              {!locked && <span className="text-xs text-muted-foreground ml-auto">Change the service in Step 1 (Scope).</span>}
            </div>
          );
        })()}

        {validation?.validation_status && (
          <div className={`${card} mb-4 border-l-4 ${validation.validation_status === "Approved" ? "border-success-border" : "border-danger-border"}`}>
            <p className="text-sm font-medium">RI Validation: {validation.validation_status}</p>
            {validation.validation_comment && <p className="text-sm text-muted-foreground mt-1">{validation.validation_comment}</p>}
          </div>
        )}

        {/* Publish to team — appears once the review is validated/locked. Separates
            "governed" from "communicated": the team that recorded the signals and
            carries out the actions gets the review, with a logged acknowledgement. */}
        {(isValidatedLocked || isPublished) && (
          <div className={`${card} mb-4`}>
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-center gap-2">
                {isPublished
                  ? <span className="inline-flex items-center gap-2 text-sm font-medium text-success-ink"><Check size={16} /> Published to the team</span>
                  : <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground"><Lock size={15} /> Validated & locked</span>}
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button onClick={downloadPdf}
                  className="px-3 py-2 rounded-lg border border-border hover:bg-muted text-sm flex items-center gap-2">
                  <FileDown size={14} /> Download PDF
                </button>
                <button onClick={togglePrior}
                  className="px-3 py-2 rounded-lg border border-border hover:bg-muted text-sm flex items-center gap-2">
                  <History size={14} /> Prior weeks
                </button>
                {!isPublished && (
                  <button onClick={publishToTeam} disabled={isSaving}
                    className="px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-sm flex items-center gap-2 disabled:opacity-50">
                    <Send size={14} /> Publish to team
                  </button>
                )}
              </div>
            </div>

            {showPrior && (
              <div className="mt-4 border-t border-border/60 pt-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">Prior weeks · {houses.find(h => h.id === houseId)?.name || 'this service'}</p>
                {priorWeeks.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No earlier reviews for this service.</p>
                ) : (
                  <div className="divide-y divide-border/60">
                    {priorWeeks.map((r: any) => (
                      <button key={r.id} onClick={() => navigate(`/weekly-review/${r.id}`)}
                        className="w-full flex items-center justify-between py-2 text-left text-sm hover:bg-muted/40 px-1 rounded">
                        <span>W/E {r.week_ending}</span>
                        <span className="text-xs text-muted-foreground capitalize">{String(r.status || '').toLowerCase().replace('_', ' ')}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {isPublished && (
              <div className="mt-4 border-t border-border/60 pt-4">
                {/* This user's own acknowledgement */}
                {myAck && (
                  myAck.acknowledged ? (
                    <div className="flex items-center gap-2 text-sm text-success-ink mb-4">
                      <Check size={16} /> You acknowledged this review{myAck.acknowledged_at ? ` · ${new Date(myAck.acknowledged_at).toLocaleString("en-GB")}` : ""}
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-3 mb-4 bg-warning-soft border border-warning-border rounded-lg px-3 py-2">
                      <span className="text-sm text-warning-ink flex items-center gap-2"><Clock size={14} /> You haven't acknowledged this review yet.</span>
                      <button onClick={acknowledge} className="px-3 py-2 rounded-lg bg-primary text-primary-foreground text-sm">Mark as read</button>
                    </div>
                  )
                )}

                {/* Progress + roster */}
                {acks && (
                  <>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-2"><Users size={13} /> Team acknowledgement</span>
                      <span className="text-sm font-medium">{acks.acknowledged} of {acks.total}</span>
                    </div>
                    <div className="w-full h-2 bg-muted rounded-full overflow-hidden mb-3">
                      <div className="h-full bg-[var(--oc-success-solid)]" style={{ width: `${acks.total ? (acks.acknowledged / acks.total) * 100 : 0}%` }} />
                    </div>
                    <div className="divide-y divide-border/60 max-h-72 overflow-y-auto">
                      {acks.roster.map((r: any) => (
                        <div key={r.id} className="flex items-center justify-between py-2 text-sm">
                          <div>
                            <span className="font-medium">{r.name}{r.id === myId ? " (you)" : ""}</span>
                            <span className="text-xs text-muted-foreground ml-2 capitalize">{String(r.role || "").toLowerCase().replace(/_/g, " ")}</span>
                          </div>
                          {r.acknowledged
                            ? <span className="text-xs text-success-ink flex items-center gap-1"><Check size={13} /> Read{r.acknowledged_at ? ` · ${new Date(r.acknowledged_at).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}</span>
                            : <span className="text-xs text-muted-foreground flex items-center gap-1"><Clock size={13} /> Awaiting</span>}
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <div className="flex gap-5">
          {/* Step rail */}
          <div className="w-56 shrink-0">
            {STEPS.map((s, i) => {
              const isDone = doneStep > i || (i < step);
              const lockedStep = i > step && i > doneStep;
              const active = i === step;
              return (
                <button key={s} disabled={lockedStep} onClick={() => !lockedStep && setStep(i)}
                  className={`flex gap-3 items-center w-full text-left px-3 py-2 rounded-lg mb-1 text-sm ${active ? "bg-primary/10 text-primary font-medium" : lockedStep ? "text-muted-foreground/50 cursor-not-allowed" : "text-foreground hover:bg-muted/40"}`}>
                  <span className={`w-5 h-5 rounded-full shrink-0 grid place-items-center text-xs font-semibold ${isDone ? "bg-[var(--oc-success-solid)] text-white" : active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{isDone ? <Check size={11} /> : i + 1}</span>
                  <span className="truncate flex-1">{s}</span>
                  {lockedStep && <Lock size={11} />}
                </button>
              );
            })}
          </div>

          {/* Step body */}
          <div className={`${card} flex-1`}>
            <div className="text-xs text-muted-foreground mb-1">Step {step + 1} of 13</div>
            <h2 className="text-xl text-foreground font-semibold mb-3">{STEPS[step]}</h2>
            {isAuto && <div className="inline-flex items-center gap-2 text-xs font-medium text-success-ink bg-success-soft rounded px-2 py-1 mb-3"><Activity size={12} /> Auto-populated from this week's data</div>}
            <div className="mb-4">{stepBody()}</div>
            <div className="flex items-center gap-3 pt-2 border-t border-border/50">
              {step > 0 && <button onClick={() => setStep(step - 1)} className="px-4 py-2 rounded-lg border border-border hover:bg-muted/40 text-sm flex items-center gap-2"><ArrowLeft size={14} /> Back</button>}
              <div className="ml-auto flex gap-3">
                {isSenior && status === "pending_validation" && (
                  <>
                    <button onClick={() => doValidate("Rejected")} disabled={isSaving} className="px-4 py-2 rounded-lg bg-[var(--oc-danger-solid)] text-white text-sm">Reject</button>
                    <button onClick={() => doValidate("Approved")} disabled={isSaving} className="px-4 py-2 rounded-lg bg-[var(--oc-success-solid)] text-white text-sm">Approve</button>
                  </>
                )}
                {!locked && step < 12 && <button onClick={advance} disabled={isSaving} className="px-5 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-sm flex items-center gap-2">Confirm & continue <ArrowRight size={14} /></button>}
                {!locked && step === 12 && <button onClick={finalise} disabled={isSaving} className="px-5 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-sm flex items-center gap-2">{userRole === "REGISTERED_MANAGER" ? "Finalise & lock" : "Lock & publish"} <Lock size={14} /></button>}
                {locked && <span className="text-sm text-success-ink flex items-center gap-2"><Check size={16} /> {status === "pending_validation" ? "Finalised — awaiting validation" : "Locked"}</span>}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

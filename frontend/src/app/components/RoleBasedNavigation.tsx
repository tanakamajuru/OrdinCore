import { useState, useEffect } from "react";
import { useLocation, useNavigate } from "react-router";
import { Home, Activity, FileText, AlertTriangle, TrendingUp, Users, FileDown, BarChart3, Ambulance, Settings, Building2, ClipboardList, CheckCircle2, Flag, HelpCircle, LifeBuoy, LogOut, Layers, RefreshCw, Target, Bell, ShieldCheck, ChevronLeft, Menu } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/useAuth";
import { apiClient } from "@/services/api";
import logo from "./images/logo-wordmark.png";
import { ControlledScreenAssist } from "./ControlledScreenAssist";
import { useConfirmDialog } from "@/hooks/useConfirmDialog";

type NavItem = { path: string; label: string; icon: any; section?: string; badgeKey?: string; action?: "help" | "support" };

export function RoleBasedNavigation() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, logout } = useAuth();
  const { confirm, ConfirmModal } = useConfirmDialog();

  const rawRole = user?.role || localStorage.getItem("userRole") || "";
  const userRole = rawRole.toUpperCase().replace(/-/g, "_");
  const grantedRoles: string[] = ((user as any)?.granted_roles && (user as any).granted_roles.length
    ? (user as any).granted_roles
    : [userRole]).map((r: string) => r.toUpperCase().replace(/-/g, "_"));
  const [switching, setSwitching] = useState(false);
  // Collapsible sidebar — off-canvas when collapsed; the content margin follows via a CSS var.
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem("ordin_nav_collapsed") === "1"; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem("ordin_nav_collapsed", navCollapsed ? "1" : "0"); } catch { /* ignore */ }
    document.documentElement.style.setProperty("--ordin-sidebar-w", navCollapsed ? "0rem" : "14rem");
  }, [navCollapsed]);

  const roleLabel = (r: string) => ({
    SUPER_ADMIN: "Super Admin", ADMIN: "Company Admin", REGISTERED_MANAGER: "Registered Manager",
    RESPONSIBLE_INDIVIDUAL: "Responsible Individual", DIRECTOR: "Director", TEAM_LEADER: "Team Leader",
  } as Record<string, string>)[r] || r;

  const switchRole = async (role: string) => {
    if (role === userRole || switching) return;
    setSwitching(true);
    try {
      await apiClient.post("/auth/active-role", { role });
      toast.success(`Now acting as ${roleLabel(role)}`);
      // The active role drives the whole interface — reload so every screen, the nav,
      // and the home route re-render for the new capacity from a fresh /auth/me.
      window.location.assign("/dashboard");
    } catch (err: any) {
      toast.error(err?.response?.data?.message || "Failed to switch role");
      setSwitching(false);
    }
  };

  const firstName = user?.first_name || "";
  const lastName = user?.last_name || "";
  const displayName =
    user?.name || (firstName || lastName ? `${firstName} ${lastName}`.trim() : localStorage.getItem("userName")) || "User";
  const houseName = (user as any)?.house_name || (user as any)?.assigned_house_name || "";
  const initials = (firstName[0] || displayName[0] || "U").toUpperCase() + (lastName[0] || "").toUpperCase();

  const getNavigationItems = (): NavItem[] => {
    switch (userRole) {
      case "SUPER_ADMIN":
        return [
          { path: "/super-admin/companies", label: "Company Management", icon: Building2 },
          { path: "/super-admin/users", label: "Users", icon: Users },
          { path: "/governance-config", label: "Governance Config", icon: ClipboardList },
          { path: "/super-admin/pilot-feedback", label: "Pilot Feedback", icon: ClipboardList },
          { path: "/super-admin/pilot-applications", label: "Pilot Applications", icon: ClipboardList },
        ];
      case "ADMIN":
        // Provider administration is the Organisation Admin workspace (/admin). Legacy admin-*
        // pages are redirected there; global Governance Config is platform-only (SUPER_ADMIN) and
        // is not a provider-admin destination.
        return [
          { path: "/admin", label: "Organisation Admin", icon: Settings },
          { path: "/org-structure", label: "Org Structure", icon: Building2 },
          { path: "/service-users", label: "Service Users", icon: Users },
        ];
      case "REGISTERED_MANAGER":
        // Stage 4 spine rail (10 -> 5). Today · Pipeline · Weekly review · Serious
        // incidents · Reports. Patterns/Register/Actions are reached through
        // the pipeline ribbon; Escalations via the risk and /escalation-log (deep links
        // survive — nothing is route-deleted).
        return [
          { path: "/my-work", label: "My Work", icon: CheckCircle2 },
          { path: "/governance-dashboard", label: "Daily Oversight", icon: ShieldCheck },
          { path: "/risk-register", label: "Oversight Register", icon: AlertTriangle },
          { path: "/risk-register?tab=strategic", label: "Strategic Oversight", icon: TrendingUp },
          // Strategic oversight of escalations, surfaced directly in the rail (was deep-link only).
          { path: "/escalation-log", label: "Escalations", icon: Flag, badgeKey: "open" },
          { path: "/governance-compliance", label: "Action Tracker", icon: ClipboardList },
          // 14 Dec 2026 field report: restore the Effectiveness screen to the RM rail (it was
          // only on Director/RI) -- the RM used to have direct access to it.
          { path: "/effectiveness", label: "Effectiveness", icon: TrendingUp },
          // Service Users hidden from the rail for now (route still reachable directly).
          // { path: "/service-users", label: "Service Users", icon: Users },
          { path: "/weekly-review", label: "Weekly Review", icon: FileText },
          { path: "/incidents", label: "Governance Case Management", icon: Ambulance },
          { path: "/reports", label: "Reports", icon: FileDown },
          { path: "/rm5", label: "Governance Overview", icon: Layers },
        ];
      case "RESPONSIBLE_INDIVIDUAL":
        return [
          { path: "/my-work", label: "My Work", icon: CheckCircle2 },
          { path: "/dashboard", label: "Assurance", icon: Home },
          { path: "/systemic-patterns", label: "Systemic Patterns", icon: Layers },
          { path: "/effectiveness", label: "Effectiveness", icon: TrendingUp },
          { path: "/risk-register", label: "Oversight Register", icon: AlertTriangle },
          { path: "/service-review-rollup", label: "Review Roll-up", icon: Layers },
          { path: "/reconstruction", label: "Reconstruction", icon: Layers },
          { path: "/escalation-log", label: "Escalations", icon: Flag, badgeKey: "open" },
          { path: "/governance-compliance", label: "Action Tracker", icon: ClipboardList },
          { path: "/incidents", label: "Governance Case Management", icon: Ambulance },
          { path: "/trends", label: "Trends", icon: BarChart3 },
          { path: "/reports", label: "Reports", icon: FileDown },
        ];
      case "DIRECTOR":
        return [
          { path: "/my-work", label: "My Work", icon: CheckCircle2 },
          { path: "/dashboard", label: "Strategic Dashboard", icon: Home },
          { path: "/systemic-patterns", label: "Systemic Patterns", icon: Layers },
          { path: "/effectiveness", label: "Effectiveness", icon: TrendingUp },
          { path: "/risk-register", label: "Oversight Register", icon: AlertTriangle },
          { path: "/service-review-rollup", label: "Review Roll-up", icon: Layers },
          { path: "/reconstruction", label: "Reconstruction", icon: Layers },
          { path: "/escalation-log", label: "Escalations", icon: Flag, badgeKey: "open" },
          { path: "/governance-compliance", label: "Action Tracker", icon: ClipboardList },
          { path: "/trends", label: "Trends", icon: BarChart3 },
          { path: "/incidents", label: "Governance Case Management", icon: Ambulance },
          { path: "/reports", label: "Reports", icon: FileDown },
        ];
      case "TEAM_LEADER":
        return [
          { path: "/my-work", label: "My Work", icon: CheckCircle2 },
          { path: "/dashboard", label: "Dashboard", icon: Home },
          { path: "/daily-governance-inbox", label: "Daily Governance", icon: ShieldCheck, badgeKey: "briefs" },
          { path: "/pulse-history", label: "My Signals", icon: Activity },
          { path: "/my-actions", label: "My Actions", icon: ClipboardList, badgeKey: "actions" },
          { path: "/weekly-review", label: "Weekly Review", icon: FileText, badgeKey: "weekly" },
          { path: "/escalation-log", label: "Escalations", icon: Flag, badgeKey: "open" },
          { path: "/governance-compliance", label: "Action Tracker", icon: ClipboardList },
          { path: "#help", label: "Help & Guides", icon: HelpCircle, section: "Support", action: "help" },
          { path: "#support", label: "Contact Support", icon: LifeBuoy, section: "Support", action: "support" },
        ];
      case "SUPPORT_WORKER":
        // Support Worker is a mobile-first role — raising a signal and recording evidence happen
        // in the Ordin Core app. A SW who does sign into the web app previously got a completely
        // empty sidebar (default: []), which looked broken rather than explaining the role is
        // mobile-first (field report 17-18 Oct 2026). Give them the two read/evidence screens the
        // backend already permits them (GET /pulses, GET /actions/my) instead of a dead end.
        return [
          { path: "/pulse-history", label: "My Signals", icon: Activity },
          { path: "/my-actions", label: "My Actions", icon: ClipboardList, badgeKey: "actions" },
        ];
      default:
        return [];
    }
  };

  const navItems = getNavigationItems();

  // Learning & follow-through register — lessons captured at reviews/closures, their linked
  // improvement work and progress ladder. Shown for the roles that record/review learning.
  if (["REGISTERED_MANAGER", "TEAM_LEADER", "DIRECTOR", "RESPONSIBLE_INDIVIDUAL"].includes(userRole)) {
    navItems.push({ path: "/learning", label: "Learning", icon: Activity });
  }

  // Help & Guidelines — admins author content (/help-admin); everyone reads the articles
  // targeted at their role (/help). Appended for every role so it's always reachable.
  if (userRole) {
    if (["ADMIN", "SUPER_ADMIN"].includes(userRole)) {
      navItems.push({ path: "/help-admin", label: "Help Content", icon: ClipboardList });
    }
    navItems.push({ path: "/help", label: "Help & Guidelines", icon: HelpCircle });
  }

  const getRoleLabel = () => {
    switch (userRole) {
      case "ADMIN": return "Company Admin";
      case "REGISTERED_MANAGER": return "Registered Manager";
      case "RESPONSIBLE_INDIVIDUAL": return "Responsible Individual";
      case "DIRECTOR": return "Director";
      case "TEAM_LEADER": return "Team Leader";
      case "SUPPORT_WORKER": return "Support Worker";
      case "SUPER_ADMIN": return "Super Admin";
      default: return "User";
    }
  };

  const [openEscalations, setOpenEscalations] = useState(0);
  useEffect(() => {
    if (!navItems.some((i) => i.badgeKey === "open")) return;
    let active = true;
    const fetchStats = async () => {
      try {
        const res = await apiClient.getEscalationStats();
        const data = (res as any)?.data?.data ?? (res as any)?.data;
        if (active && data) setOpenEscalations(Number(data.open ?? data.pending ?? 0));
      } catch { /* non-fatal */ }
    };
    fetchStats();
    const interval = setInterval(fetchStats, 60000);
    return () => { active = false; clearInterval(interval); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userRole]);

  // Actions badge — counts "due this week" the SAME way the Team Leader dashboard card
  // does (not Complete/Completed/Cancelled AND due_date within the next 7 days, which
  // also catches overdue), so the badge and the dashboard card can never disagree.
  const [pendingActions, setPendingActions] = useState(0);
  useEffect(() => {
    if (!navItems.some((i) => i.badgeKey === "actions")) return;
    let active = true;
    const fetchActions = async () => {
      try {
        const res = await apiClient.get<any[]>("/actions/my");
        const rows = (res as any)?.data?.data ?? (res as any)?.data ?? [];
        const now = Date.now();
        const dueSoon = Array.isArray(rows)
          ? rows.filter((a: any) =>
              a?.status &&
              !["Complete", "Completed", "Cancelled"].includes(a.status) &&
              a.due_date &&
              new Date(a.due_date).getTime() <= now + 7 * 86400000
            ).length
          : 0;
        if (active) setPendingActions(dueSoon);
      } catch { /* non-fatal */ }
    };
    fetchActions();
    const interval = setInterval(fetchActions, 60000);
    return () => { active = false; clearInterval(interval); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userRole]);

  // Weekly-review badge — a Team Leader had no way to see a report had been posted for them.
  // Counts published reviews for their house(s) they have not yet acknowledged.
  const [unviewedReviews, setUnviewedReviews] = useState(0);
  useEffect(() => {
    if (!navItems.some((i) => i.badgeKey === "weekly")) return;
    let active = true;
    const fetchReviews = async () => {
      try {
        const res = await apiClient.get<any[]>("/weekly-reviews/for-me");
        const rows = (res as any)?.data?.data ?? (res as any)?.data ?? [];
        const unseen = Array.isArray(rows) ? rows.filter((r: any) => !r?.acknowledged).length : 0;
        if (active) setUnviewedReviews(unseen);
      } catch { /* non-fatal */ }
    };
    fetchReviews();
    const interval = setInterval(fetchReviews, 60000);
    return () => { active = false; clearInterval(interval); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userRole]);

  // Daily Governance badge — a Team Leader had no visible cue that the RM had signed off and
  // published today's brief. Counts material briefs published to their house(s) that they have
  // not yet acknowledged, so a freshly published brief flags the moment they log in.
  const [unackBriefs, setUnackBriefs] = useState(0);
  useEffect(() => {
    if (!navItems.some((i) => i.badgeKey === "briefs")) return;
    let active = true;
    const fetchBriefs = async () => {
      try {
        const res = await apiClient.get<any[]>("/governance/daily-log/team-briefs");
        const rows = (res as any)?.data?.data ?? (res as any)?.data ?? [];
        const unseen = Array.isArray(rows)
          ? rows.filter((b: any) => b?.material_change && b?.team_brief && !b?.acknowledged).length
          : 0;
        if (active) setUnackBriefs(unseen);
      } catch { /* non-fatal */ }
    };
    fetchBriefs();
    const interval = setInterval(fetchBriefs, 60000);
    return () => { active = false; clearInterval(interval); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userRole]);

  const [showReviewPrompt, setShowReviewPrompt] = useState(false);
  const [feedbackText, setFeedbackText] = useState("");
  const [sendingFeedback, setSendingFeedback] = useState(false);
  // User-reported (7 Dec 2026): "I've written a response before, and I expect it not to come
  // back ... also, one should not be able to skip it again on log in" -- this is now tracked
  // against the account (GET/POST /feedback), not localStorage, and Skip is a one-time allowance:
  // once used, the next logout can no longer be skipped.
  const [canSkipFeedback, setCanSkipFeedback] = useState(true);

  const finishLogout = () => {
    logout();
    navigate("/login");
  };

  // Paused 19 Dec 2026 (user request): the logout feedback prompt was becoming intrusive ("you
  // skipped this once already" blocking a quick logout). Flip back to true to re-enable -- the
  // rest of the flow (skip-tracking, submit) is untouched.
  const FEEDBACK_PROMPT_ENABLED = false;

  const handleLogout = async () => {
    const ok = await confirm({ message: "Are you sure you want to logout? Any unsaved changes may be lost.", confirmLabel: "Logout" });
    if (ok === null) return;
    if (!FEEDBACK_PROMPT_ENABLED) { finishLogout(); return; }
    try {
      const res = await apiClient.get("/feedback/status");
      const status = (res.data as any).data || (res.data as any);
      if (status?.submitted) { finishLogout(); return; }
      setCanSkipFeedback(status?.canSkip !== false);
    } catch {
      // If the status check itself fails, still ask rather than silently skipping forever.
      setCanSkipFeedback(true);
    }
    setShowReviewPrompt(true);
  };

  const handleItem = (item: NavItem) => {
    if (item.action === "help") { toast.info("Help & Guides are coming soon."); return; }
    if (item.action === "support") { window.location.href = "mailto:support@ordincore.com"; return; }
    navigate(item.path);
  };

  let lastSection: string | undefined;

  return (
    <>
    {ConfirmModal}
    {showReviewPrompt && (
      <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
        <div className="bg-card border-2 border-border rounded-xl w-full max-w-md p-5 shadow-lg">
          <h3 className="text-base font-semibold text-foreground mb-2">Got a minute?</h3>
          <p className="text-sm text-muted-foreground mb-3">
            We'd love to hear how OrdinCore is working for you — thoughts, issues, or ideas.
          </p>
          {/* 3 Dec 2026 field report: a mailto: redirect was disruptive (opened/switched to a mail
              app the user may not use day-to-day) and unreliable to confirm as "handled" -- submit
              it from the app instead, straight to the team's inbox via the backend. */}
          <textarea
            autoFocus
            value={feedbackText}
            onChange={(e) => setFeedbackText(e.target.value)}
            rows={4}
            placeholder="What's working, what's not, what would help..."
            className="w-full p-2.5 border-2 border-border rounded-lg bg-background text-sm mb-3 resize-none"
          />
          {!canSkipFeedback && (
            <p className="text-xs text-amber-700 mb-4">
              You skipped this once already — please share a quick response this time before logging out.
            </p>
          )}
          <div className="flex justify-end gap-2">
            {canSkipFeedback && (
              <button
                type="button"
                disabled={sendingFeedback}
                onClick={async () => {
                  try { await apiClient.post("/feedback/skip", {}); } catch { /* best-effort */ }
                  setShowReviewPrompt(false);
                  setFeedbackText("");
                  finishLogout();
                }}
                className="px-3 py-1.5 rounded-lg border border-border text-sm disabled:opacity-50"
              >
                Skip
              </button>
            )}
            <button
              type="button"
              disabled={sendingFeedback || !feedbackText.trim()}
              onClick={async () => {
                setSendingFeedback(true);
                let sent = false;
                try {
                  await apiClient.post("/feedback", { message: feedbackText.trim() });
                  toast.success("Thanks — feedback sent.");
                  sent = true;
                } catch {
                  toast.error("Could not send feedback — please try again later.");
                }
                setSendingFeedback(false);
                setShowReviewPrompt(false);
                setFeedbackText("");
                // User-reported (8 Dec 2026): sending feedback here used to also complete the
                // logout, which lost unsaved work the user didn't intend to walk away from.
                // Giving feedback is no longer tied to actually logging out -- only Skip does.
                if (!sent) return;
              }}
              className="px-3 py-1.5 rounded-lg text-sm font-semibold bg-primary text-primary-foreground disabled:opacity-50"
            >
              {sendingFeedback ? "Sending…" : "Send feedback"}
            </button>
          </div>
        </div>
      </div>
    )}
    {/* Global Back — returns to the previously opened page/register. Shown on desktop where
        the sidebar is present; sits in the top padding every page leaves above its content. */}
    <button
      onClick={() => navigate(-1)}
      title="Back to previous page"
      style={{ left: "14.75rem" }}
      className={`fixed top-3 z-30 ${navCollapsed ? "hidden" : "hidden md:flex"} items-center gap-1 px-2.5 py-1.5 rounded-lg bg-card border border-border text-sm text-muted-foreground hover:text-foreground hover:bg-muted shadow-sm`}
    >
      <ChevronLeft className="w-4 h-4" /> Back
    </button>
    {/* Floating opener — only visible when the sidebar is collapsed off-canvas. */}
    {navCollapsed && (
      <button
        onClick={() => setNavCollapsed(false)}
        title="Open menu"
        className="fixed top-3 left-3 z-50 flex items-center justify-center w-10 h-10 rounded-lg bg-slate-900 text-white border border-slate-700 shadow-md hover:bg-slate-800"
      >
        <Menu className="w-5 h-5" />
      </button>
    )}
    <aside className={`ordin-sidebar fixed inset-y-0 left-0 w-56 bg-slate-900 text-slate-300 flex flex-col z-40 transition-transform duration-200 ${navCollapsed ? "-translate-x-full" : ""}`}>
      <div className="flex items-center gap-2 px-4 py-3 min-h-[4.5rem] border-b border-slate-800 shrink-0">
        <div className="leading-tight">
          <div className="bg-white rounded-md px-2 py-1 inline-block mb-1">
            <img src={logo} alt="Ordin Core" className="h-6 w-auto block" />
          </div>
          <p className="text-[10px] text-white/80">Governance. Evidence. Assurance.</p>
        </div>
        {/* Attention bell: amber (pulsing) when something needs attention — open escalations or
            actions due; green when all clear. */}
        {(() => {
          const needsAttention = openEscalations > 0 || pendingActions > 0 || unackBriefs > 0;
          return (
            <span
              title={needsAttention ? `${openEscalations} open escalation(s), ${pendingActions} action(s) due${unackBriefs > 0 ? `, ${unackBriefs} new daily brief(s)` : ""} — attention needed` : "All clear — nothing needs attention"}
              className={`ml-auto relative ${needsAttention ? "text-amber-400 animate-pulse" : "text-emerald-400"}`}>
              <Bell className="w-5 h-5" />
              {needsAttention && <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-amber-400" />}
            </span>
          );
        })()}
        <button onClick={() => setNavCollapsed(true)} title="Collapse menu" className="ml-1 text-slate-400 hover:text-white shrink-0">
          <ChevronLeft className="w-5 h-5" />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto py-4 px-3 space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          // Fix list #13: the highlight ignored the query string, so "/risk-register?tab=strategic"
          // never lit up and the plain "/risk-register" item stayed lit on the strategic tab. An item
          // with a query matches only when every one of its params matches; a plain item yields to a
          // sibling with the same path whose query matches the current URL.
          const isActive = (() => {
            const [p, q] = item.path.split("?");
            if (location.pathname !== p) return false;
            const cur = new URLSearchParams(location.search);
            if (q) return Array.from(new URLSearchParams(q).entries()).every(([k, v]) => cur.get(k) === v);
            return !navItems.some((o) => {
              const [op, oq] = o.path.split("?");
              return o !== item && op === p && !!oq && Array.from(new URLSearchParams(oq).entries()).every(([k, v]) => cur.get(k) === v);
            });
          })();
          const badgeCount = item.badgeKey === "open" ? openEscalations : item.badgeKey === "actions" ? pendingActions : item.badgeKey === "weekly" ? unviewedReviews : item.badgeKey === "briefs" ? unackBriefs : 0;
          const showBadge = !!item.badgeKey && badgeCount > 0;
          const badgeTone = item.badgeKey === "actions" || item.badgeKey === "weekly" || item.badgeKey === "briefs" ? "bg-amber-500" : "bg-red-500";
          const sectionHeader = item.section && item.section !== lastSection ? item.section : null;
          lastSection = item.section;
          return (
            <div key={item.label}>
              {sectionHeader && (
                <p className="px-3 pt-4 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">{sectionHeader}</p>
              )}
              <button
                onClick={() => handleItem(item)}
                className={`w-full flex items-start gap-3 px-3 py-2 rounded-lg text-sm transition-colors relative ${
                  isActive ? "bg-primary text-primary-foreground" : "hover:bg-slate-800 text-slate-300"
                }`}
              >
                <Icon className="w-4 h-4 shrink-0 mt-0.5" />
                <span className="min-w-0 flex-1 text-left leading-snug">{item.label}</span>
                {showBadge && (
                  <span className={`${badgeTone} text-white text-[10px] font-semibold min-w-[18px] h-[18px] px-1 rounded-full flex items-center justify-center shrink-0`}>
                    {badgeCount > 9 ? "9+" : badgeCount}
                  </span>
                )}
              </button>
            </div>
          );
        })}
      </nav>

      {/* Multi-role: "acting as" switcher — only shown when the user holds >1 role */}
      {grantedRoles.length > 1 && (
        <div className="border-t border-slate-800 px-3 py-2 shrink-0">
          <label className="text-[10px] uppercase tracking-wider text-slate-500 flex items-center gap-1 mb-1">
            <RefreshCw className="w-3 h-3" /> Acting as
          </label>
          <select
            value={userRole}
            disabled={switching}
            onChange={(e) => switchRole(e.target.value)}
            className="w-full text-sm bg-slate-800 text-white border border-slate-700 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-50"
          >
            {grantedRoles.map((r) => (
              <option key={r} value={r}>{roleLabel(r)}</option>
            ))}
          </select>
        </div>
      )}

      <div className="border-t border-slate-800 p-3 shrink-0">
        <button
          onClick={() => navigate("/profile")}
          className="w-full flex items-center gap-3 px-2 py-2 rounded-lg bg-white hover:bg-slate-100 transition-colors"
          title="View profile"
        >
          <span className="w-9 h-9 rounded-full bg-primary/20 text-primary border border-primary/40 flex items-center justify-center text-xs font-semibold shrink-0">
            {initials}
          </span>
          <span className="leading-tight text-left min-w-0">
            <span className="block text-sm text-slate-900 truncate">{getRoleLabel()}</span>
            <span className="block text-[11px] text-slate-500 truncate">{houseName || displayName}</span>
          </span>
        </button>
        <button onClick={handleLogout} className="mt-1 w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm hover:bg-slate-800 text-slate-300">
          <LogOut className="w-4 h-4" /> Log Out
        </button>
      </div>
    </aside>
    {/* Floating read-only Screen Assist helper. */}
    <ControlledScreenAssist pathname={`${location.pathname}${location.search}`} role={userRole} />
    </>
  );
}

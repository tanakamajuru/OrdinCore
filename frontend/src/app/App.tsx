import React from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router";
import { Toaster } from "sonner";
import { AuthProvider, useAuth } from "../hooks/useAuth";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Login } from "./components/Login";
import { ForgottenPassword } from "./components/ForgottenPassword";
import { ResetPassword } from "./components/ResetPassword";
import { RoleBasedDashboard } from "./components/RoleBasedDashboard";
import { WeeklyReview } from "./components/WeeklyReview";
import { ServiceReviewRollup } from "./components/ServiceReviewRollup";
import { WeeklyAssuranceHistory } from "./components/WeeklyAssuranceHistory";
import { EvidencePackViewer } from "./components/EvidencePackViewer";
import { SignalCaptureForm } from "./components/SignalCaptureForm";
import { DailyOversightBoard } from "./components/DailyOversightBoard";
import { RiskRegister } from "./components/RiskRegister";
import { ServiceUsers } from "./components/ServiceUsers";
import { GovernanceConfig } from "./components/GovernanceConfig";
import ImmediateRulesAdmin from "./components/ImmediateRulesAdmin";
import { IncidentReconstruction } from "./components/IncidentReconstruction";
import { Effectiveness } from "./components/Effectiveness";
import { LearningRegister } from "./components/LearningRegister";
import { RiskPromotion } from "./components/RiskPromotion";
import { RiskDetail } from "./components/RiskDetail";
import { RiskLinkRedirect } from "./components/RiskLinkRedirect";
import { Rm5Interface } from "./components/Rm5Interface";
import { MyWork } from "./components/MyWork";
import { GuidedWorkBridge } from "./components/guided-work/GuidedWorkBridge";
import { SystemicPatterns } from "./components/SystemicPatterns";
import { CanonicalEvidenceList } from "./components/canonical/CanonicalEvidenceList";
import { OrgStructureAdmin } from "./components/OrgStructureAdmin";
import { GovernanceCompliance } from "./components/GovernanceCompliance";
import { DailyGovernanceInbox } from "./components/DailyGovernanceInbox";
import { EscalationLog } from "./components/EscalationLog";
import { Trends } from "./components/Trends";
import { Profile } from "./components/Profile";
import { MonthlyReport } from "./components/MonthlyReport";
import { FrozenReports } from "./components/FrozenReports";
import { IncidentCaseHub } from "./components/IncidentCaseHub";
import { IncidentDetail } from "./components/IncidentDetail";
import { IncidentReview } from "./components/IncidentReview";
import { PulseDetail } from "./components/PulseDetail";
import { GovernanceTimeline } from "./components/GovernanceTimeline";
import { ReconstructionReport } from "./components/ReconstructionReport";
import { SignalDetail } from "./components/SignalDetail";
import AdminDashboard from "./components/AdminDashboard";
import OrganisationAdmin from "./components/OrganisationAdmin";
import AdminDashboardSimple from "./components/AdminDashboardSimple";
import AdminUserManagement from "./components/AdminUserManagement";
import AdminHouseManagement from "./components/AdminHouseManagement";
import AdminPulseManagement from "./components/AdminPulseManagement";
import AdminRiskManagement from "./components/AdminRiskManagement";
import AdminSettings from "./components/AdminSettings";
import { AdminLayout } from "./components/AdminLayout";
import SuperAdminDashboard from "./components/SuperAdminDashboard";
import PilotFeedbackInbox from "./components/PilotFeedbackInbox";
import PilotApplicationsRegister from "./components/PilotApplicationsRegister";
import { ComputationalEngines } from "./components/ComputationalEngines";
import { PulseHistory } from "./components/PulseHistory";
import { MyActions } from "./components/MyActions";
import { RecordSupervisionOutcome } from "./components/RecordSupervisionOutcome";
import { GovernanceRhythmSchedules } from "./components/GovernanceRhythmSchedules";
import { Help } from "./components/Help";
import { HelpAdmin } from "./components/HelpAdmin";
import { AdminServiceUsers } from "./admin/ServiceUsers";

// Protected Route Component
const ProtectedRoute = ({ children }: { children: React.ReactNode }) => {
  const { isAuthenticated, isLoading } = useAuth();
  
  if (isLoading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary"></div>
      </div>
    );
  }
  
  return isAuthenticated ? <>{children}</> : <Navigate to="/login" replace />;
};

// Catch-all for unknown paths. An authenticated user hitting an unknown route
// should land on their dashboard, not be bounced to the Login page (which read
// as a surprise logout). Only unauthenticated users go to /login.
const NotFoundRedirect = () => {
  const { isAuthenticated, isLoading } = useAuth();
  if (isLoading) return null;
  return <Navigate to={isAuthenticated ? "/dashboard" : "/login"} replace />;
};

// Super Admin Only Route
const SuperAdminRoute = ({ children }: { children: React.ReactNode }) => {
  const { user, isAuthenticated, isLoading } = useAuth();
  
  if (isLoading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary"></div>
      </div>
    );
  }
  
  if (!isAuthenticated) return <Navigate to="/login" replace />;
  
  const role = user?.role?.toUpperCase() || '';
  if (role !== 'SUPER_ADMIN') return <Navigate to="/dashboard" replace />;
  
  return <>{children}</>;
};

// Organisation administration is a provider trust boundary. It must never be
// unlocked merely because a user is authenticated or can guess the URL.
const CompanyAdminRoute = ({ children }: { children: React.ReactNode }) => {
  const { user, isAuthenticated, isLoading } = useAuth();
  if (isLoading) return (
    <div className="min-h-screen bg-background flex items-center justify-center">
      <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary" />
    </div>
  );
  if (!isAuthenticated) return <Navigate to="/login" replace />;
  const role = user?.role?.toUpperCase().replace(/-/g, '_') || '';
  return role === 'ADMIN' ? <>{children}</> : <Navigate to="/dashboard" replace />;
};

// Screens shared by the platform Super Admin and a provider's Company Admin (Governance Config,
// Help Content). Each screen decides what that role may edit; the server enforces it too.
const AdminOrSuperAdminRoute = ({ children }: { children: React.ReactNode }) => {
  const { user, isAuthenticated, isLoading } = useAuth();
  if (isLoading) return (
    <div className="min-h-screen bg-background flex items-center justify-center">
      <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary" />
    </div>
  );
  if (!isAuthenticated) return <Navigate to="/login" replace />;
  const role = user?.role?.toUpperCase().replace(/-/g, '_') || '';
  return ['ADMIN', 'SUPER_ADMIN'].includes(role) ? <>{children}</> : <Navigate to="/dashboard" replace />;
};

// RM Daily Oversight is a Registered-Manager command centre. Team Leaders and
// Support Workers must not reach it (its board endpoint is RM-scoped and 403s),
// so block the direct URL as well as hiding the nav item.
const RmRoute = ({ children }: { children: React.ReactNode }) => {
  const { user, isAuthenticated, isLoading } = useAuth();
  if (isLoading) return (
    <div className="min-h-screen bg-background flex items-center justify-center">
      <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary" />
    </div>
  );
  if (!isAuthenticated) return <Navigate to="/login" replace />;
  const role = user?.role?.toUpperCase().replace(/-/g, '_') || '';
  return ['REGISTERED_MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(role)
    ? <>{children}</>
    : <Navigate to="/dashboard" replace />;
};

export default function App() {
  return (
    <AuthProvider>
      <Toaster position="top-right" richColors />
      <BrowserRouter>
        <ErrorBoundary>
        <GuidedWorkBridge />
        <Routes>
          <Route path="/" element={<Login />} />
          <Route path="/login" element={<Login />} />
          <Route path="/forgotten-password" element={<ForgottenPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/dashboard" element={
            <ProtectedRoute>
              <RoleBasedDashboard />
            </ProtectedRoute>
          } />
          <Route path="/my-work" element={
            <ProtectedRoute>
              <MyWork />
            </ProtectedRoute>
          } />
          <Route path="/systemic-patterns" element={
            <ProtectedRoute>
              <SystemicPatterns />
            </ProtectedRoute>
          } />
          <Route path="/evidence/:type" element={
            <ProtectedRoute>
              <CanonicalEvidenceList />
            </ProtectedRoute>
          } />
          <Route path="/org-structure" element={
            <CompanyAdminRoute>
              <OrgStructureAdmin />
            </CompanyAdminRoute>
          } />
          <Route path="/governance-compliance" element={
            <ProtectedRoute>
              <GovernanceCompliance />
            </ProtectedRoute>
          } />
          <Route path="/daily-governance-inbox" element={
            <ProtectedRoute>
              <DailyGovernanceInbox />
            </ProtectedRoute>
          } />
          <Route path="/super-admin" element={
            <SuperAdminRoute>
              <SuperAdminDashboard />
            </SuperAdminRoute>
          } />
          <Route path="/super-admin/companies" element={
            <SuperAdminRoute>
              <SuperAdminDashboard />
            </SuperAdminRoute>
          } />
          <Route path="/super-admin/users" element={
            <SuperAdminRoute>
              <SuperAdminDashboard />
            </SuperAdminRoute>
          } />
          {/* System Settings removed from the Super Admin workspace (it had no server-side effect). */}
          <Route path="/super-admin/settings" element={<Navigate to="/super-admin/companies" replace />} />
          <Route path="/super-admin/pilot-feedback" element={
            <SuperAdminRoute>
              <PilotFeedbackInbox />
            </SuperAdminRoute>
          } />
          <Route path="/super-admin/pilot-applications" element={
            <SuperAdminRoute>
              <PilotApplicationsRegister />
            </SuperAdminRoute>
          } />
          <Route path="/admin" element={
            <CompanyAdminRoute>
              <OrganisationAdmin />
            </CompanyAdminRoute>
          } />
          <Route path="/organisation-admin" element={
            <CompanyAdminRoute>
              <OrganisationAdmin />
            </CompanyAdminRoute>
          } />
          {/* Legacy admin pages are superseded by the Organisation Admin workspace (/admin).
              Their functions live there (Users -> People & Access, Sites -> Services, Settings ->
              Review Schedule/Security); pulses/risks were operational screens that do not belong in
              provider administration. Redirect so old bookmarks/links land in the approved workspace.
              Backend APIs remain role-guarded independently — this is a route redirect, not the
              security boundary. */}
          <Route path="/admin-classic" element={<Navigate to="/admin" replace />} />
          <Route path="/admin-dashboard" element={<Navigate to="/admin" replace />} />
          <Route path="/admin-users" element={<Navigate to="/admin" replace />} />
          <Route path="/admin-houses" element={<Navigate to="/admin" replace />} />
          <Route path="/admin/houses" element={<Navigate to="/admin" replace />} />
          <Route path="/admin-pulses" element={<Navigate to="/admin" replace />} />
          <Route path="/admin-risks" element={<Navigate to="/admin" replace />} />
          <Route path="/admin-settings" element={<Navigate to="/admin" replace />} />
          <Route path="/admin/service-users" element={
            <CompanyAdminRoute>
              <AdminServiceUsers />
            </CompanyAdminRoute>
          } />
          <Route path="/governance-pulse" element={
            <ProtectedRoute>
              <SignalCaptureForm />
            </ProtectedRoute>
          } />
          <Route path="/pulse-history" element={
            <ProtectedRoute>
              <PulseHistory />
            </ProtectedRoute>
          } />
          <Route path="/my-actions" element={
            <ProtectedRoute>
              <MyActions />
            </ProtectedRoute>
          } />
          <Route path="/supervision-outcome" element={
            <ProtectedRoute>
              <RecordSupervisionOutcome />
            </ProtectedRoute>
          } />
          <Route path="/governance-rhythm" element={
            <ProtectedRoute>
              <GovernanceRhythmSchedules />
            </ProtectedRoute>
          } />
          <Route path="/help" element={
            <ProtectedRoute>
              <Help />
            </ProtectedRoute>
          } />
          <Route path="/help-admin" element={
            <AdminOrSuperAdminRoute>
              <HelpAdmin />
            </AdminOrSuperAdminRoute>
          } />
          {/* /oversight-board retired — clusters consolidated to /patterns; its daily
              governance sign-off moved to /governance-dashboard and its RI-query channel
              to the RM dashboard. */}
          <Route path="/oversight-board" element={<Navigate to="/governance-dashboard" replace />} />
          <Route path="/governance-dashboard" element={
            <RmRoute>
              <DailyOversightBoard />
            </RmRoute>
          } />
          <Route path="/governance-pulse/:id" element={
            <ProtectedRoute>
              <PulseDetail />
            </ProtectedRoute>
          } />
          <Route path="/signals" element={
            <ProtectedRoute>
              <PulseHistory />
            </ProtectedRoute>
          } />
          <Route path="/signals/:id" element={
            <ProtectedRoute>
              <SignalDetail />
            </ProtectedRoute>
          } />
          <Route path="/weekly-review" element={
            <ProtectedRoute>
              <WeeklyReview />
            </ProtectedRoute>
          } />
          <Route path="/weekly-review/:id" element={
            <ProtectedRoute>
              <WeeklyReview />
            </ProtectedRoute>
          } />
          <Route path="/service-review-rollup" element={
            <ProtectedRoute>
              <ServiceReviewRollup />
            </ProtectedRoute>
          } />
          <Route path="/weekly-assurance-history" element={
            <ProtectedRoute>
              <WeeklyAssuranceHistory />
            </ProtectedRoute>
          } />
          <Route path="/ri-governance/houses/:house_id/evidence-pack" element={
            <ProtectedRoute>
              <EvidencePackViewer />
            </ProtectedRoute>
          } />
          <Route path="/risk-register" element={
            <ProtectedRoute>
              <RiskRegister />
            </ProtectedRoute>
          } />
          <Route path="/service-users" element={
            <ProtectedRoute>
              <ServiceUsers />
            </ProtectedRoute>
          } />
          {/* Legacy clinical path — redirect to the anonymised "Service Users" view. */}
          <Route path="/patients" element={<Navigate to="/service-users" replace />} />
          <Route path="/governance-config" element={
            <AdminOrSuperAdminRoute>
              <GovernanceConfig />
            </AdminOrSuperAdminRoute>
          } />
          <Route path="/governance-config/immediate-rules" element={
            <SuperAdminRoute>
              <ImmediateRulesAdmin />
            </SuperAdminRoute>
          } />
          <Route path="/reconstruction" element={
            <ProtectedRoute>
              <IncidentReconstruction />
            </ProtectedRoute>
          } />
          <Route path="/effectiveness" element={
            <ProtectedRoute>
              <Effectiveness />
            </ProtectedRoute>
          } />
          <Route path="/learning" element={
            <ProtectedRoute>
              <LearningRegister />
            </ProtectedRoute>
          } />
          <Route path="/risks/promote" element={
            <ProtectedRoute>
              <RiskPromotion />
            </ProtectedRoute>
          } />
          {/* Legacy/notification deep links: /risks/:id -> canonical /risk-register/:id.
              Static /risks/promote ranks above the param, so it is not shadowed. */}
          <Route path="/risks/:id" element={<RiskLinkRedirect />} />
          <Route path="/risk-register/:id" element={
            <ProtectedRoute>
              <RiskDetail />
            </ProtectedRoute>
          } />
          <Route path="/escalation-log" element={
            <ProtectedRoute>
              <EscalationLog />
            </ProtectedRoute>
          } />
          {/* There is no standalone escalation-detail view. "Linked Escalations" cards
              (IncidentDetail) and any notification deep links point at /escalations/:id;
              redirect them to the escalation log instead of falling through to the
              catch-all. Mirrors the /risks/:id shim. */}
          <Route path="/escalations/:id" element={<Navigate to="/escalation-log" replace />} />
          <Route path="/escalations" element={<Navigate to="/escalation-log" replace />} />
          <Route path="/trends" element={
            <ProtectedRoute>
              <Trends />
            </ProtectedRoute>
          } />
          <Route path="/profile" element={
            <ProtectedRoute>
              <Profile />
            </ProtectedRoute>
          } />
          <Route path="/monthly-report" element={
            <ProtectedRoute>
              <MonthlyReport />
            </ProtectedRoute>
          } />
          <Route path="/reports" element={
            <ProtectedRoute>
              <FrozenReports />
            </ProtectedRoute>
          } />
          <Route path="/reports-classic" element={
            <Navigate to="/reports" replace />
          } />
          <Route path="/incidents" element={
            <ProtectedRoute>
              <IncidentCaseHub />
            </ProtectedRoute>
          } />
          <Route path="/incidents/:id" element={
            <ProtectedRoute>
              <IncidentDetail />
            </ProtectedRoute>
          } />
          <Route path="/incidents/:id/timeline" element={
            <ProtectedRoute>
              <GovernanceTimeline />
            </ProtectedRoute>
          } />
          <Route path="/incidents/:id/report" element={
            <ProtectedRoute>
              <ReconstructionReport />
            </ProtectedRoute>
          } />
          <Route path="/incidents/:id/review" element={
            <ProtectedRoute>
              <IncidentReview />
            </ProtectedRoute>
          } />
          {/* The standalone Patterns screen was retired — patterns now live inside the RM
              pipeline (/rm5). Any old link or nav entry lands there. */}
          <Route path="/patterns" element={<Navigate to="/rm5" replace />} />
          {/* Stage 4: the pipeline spine. /dashboard renders it as Today (home); /rm5 opens it at Pipeline. */}
          <Route path="/rm5" element={
            <ProtectedRoute>
              <Rm5Interface initialScreen="pipeline" />
            </ProtectedRoute>
          } />
          {/* Management Response Overview was retired 2026-11-03 — it duplicated the Risk
              Register and could misleadingly associate one intervention's effectiveness with
              several different risks. Historical intervention/decision records remain accessible
              from the risks they belong to. Old links land on the Risk Register. */}
          <Route path="/interventions" element={<Navigate to="/risk-register" replace />} />
          <Route path="/engines" element={
            <ProtectedRoute>
              <ComputationalEngines />
            </ProtectedRoute>
          } />
          <Route path="*" element={<NotFoundRedirect />} />
        </Routes>
        </ErrorBoundary>
      </BrowserRouter>
    </AuthProvider>
  );
}

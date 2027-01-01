import { ApiResponse, PaginatedResponse, User, Company, House, Risk, Incident, Escalation, GovernancePulse, LoginRequest, LoginResponse, DashboardStats } from '@/types';
import type { CanonicalGovernanceState } from '@/types/governanceState';

const API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:3001/api/v1';

// Generic API helper
class ApiClient {
  public baseURL: string;

  constructor(baseURL: string) {
    this.baseURL = baseURL;
  }

  // Serialises concurrent silent-refresh attempts so a burst of requests whose access token has
  // just expired (e.g. several screen fetches firing close together) triggers ONE refresh call,
  // not several — the refresh token is single-use/rotating, so a second concurrent refresh would
  // present an already-rotated token and the server's reuse-detection would revoke every session.
  private refreshInFlight: Promise<string | null> | null = null;

  private async silentRefresh(): Promise<string | null> {
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.refreshToken()
        .then((res) => (res.success && res.data?.token) ? res.data.token : null)
        .catch(() => null)
        .finally(() => { this.refreshInFlight = null; });
    }
    return this.refreshInFlight;
  }

  private async request<T>(endpoint: string, options: RequestInit & { params?: Record<string, string> } = {}, isRetry = false): Promise<ApiResponse<T>> {
    const { params, ...fetchOptions } = options;
    let url = `${this.baseURL}${endpoint}`;
    if (params) {
      const query = new URLSearchParams(params).toString();
      if (query) {
        url += `${url.includes('?') ? '&' : '?'}${query}`;
      }
    }
    // Always read the freshest token from localStorage
    const token = localStorage.getItem('authToken');
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers as Record<string, string>),
    };

    // User-reported (GellaCare live, 17 Dec 2026): buttons "stick" and stop responding until the
    // user logs out and back in. Root cause: plain fetch() has no timeout, so a slow/dropped
    // network request (flaky wifi, a brief server hiccup) just hangs forever -- the promise never
    // resolves or rejects, so whatever button awaited it never leaves its loading/disabled state.
    // A hard reload (what logging back in does) is the only thing that kills the hung request. This
    // aborts any request that doesn't complete within 20s so the caller's own catch/finally always
    // runs and the UI can recover on its own, without needing a reload.
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 20000);

    try {
      const response = await fetch(url, {
        ...fetchOptions,
        headers,
        signal: fetchOptions.signal ?? controller.signal,
      });

      const data = await response.json();

      if (!response.ok) {
        const isAuthRoute = endpoint.includes('/auth/login') || endpoint.includes('/auth/logout') || endpoint.includes('/auth/refresh');
        if (response.status === 401 && !isAuthRoute) {
          // Try one silent refresh before forcing the user back to login — an access token can
          // expire mid-session (e.g. a short-lived token, or one close to the end of its life) and
          // that should be invisible to someone who's actively working, not a surprise logout.
          if (!isRetry && localStorage.getItem('refreshToken')) {
            const newToken = await this.silentRefresh();
            if (newToken) return this.request<T>(endpoint, options, true);
          }
          localStorage.removeItem('authToken');
          localStorage.removeItem('refreshToken');
          localStorage.removeItem('user');
          // Surface WHY the session ended so a disabled account / suspended org is
          // not mistaken for a random "logout" bug.
          try { sessionStorage.setItem('logoutReason', data.message || 'Your session has ended. Please sign in again.'); } catch { /* ignore */ }
          // Avoid redirect loops if we're already on the login screen.
          if (!window.location.pathname.startsWith('/login')) {
            window.location.href = '/login';
          }
        }
        throw new Error(data.message || data.error || `HTTP error! status: ${response.status}`);
      }

      return data;
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        console.error('API request timed out:', url);
        throw new Error('The request timed out. Please check your connection and try again.');
      }
      console.error('API request failed:', error);
      throw error;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  setToken(token: string) {
    localStorage.setItem('authToken', token);
  }

  clearToken() {
    localStorage.removeItem('authToken');
    localStorage.removeItem('user');
  }

  // Public generic HTTP helpers to support consolidation
  public async get<T>(endpoint: string, options: RequestInit & { params?: Record<string, string> } = {}): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: 'GET' });
  }

  // Binary download (PDF/CSV). The default request() forces response.json(), which
  // corrupts a non-JSON body — use this for any file download.
  public async getBlob(endpoint: string): Promise<{ blob: Blob; filename: string }> {
    const token = localStorage.getItem('authToken');
    // Same hang protection as request() -- report/PDF generation can legitimately run longer than
    // a normal JSON call, so this gets a longer budget (60s) rather than none at all.
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 60000);
    let res: Response;
    try {
      res = await fetch(`${this.baseURL}${endpoint}`, {
        method: 'GET',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: controller.signal,
      });
    } catch (error: any) {
      if (error?.name === 'AbortError') throw new Error('The request timed out. Please check your connection and try again.');
      throw error;
    } finally {
      window.clearTimeout(timeoutId);
    }
    if (!res.ok) {
      if (res.status === 401 && !window.location.pathname.startsWith('/login')) {
        localStorage.removeItem('authToken');
        localStorage.removeItem('user');
        window.location.href = '/login';
      }
      // H03 (31 Dec 2026 outstanding corrections): a PDF/export failure (e.g. bad date range) still
      // sends a normal JSON { success:false, message } body -- but the generic "HTTP error! status:
      // 400" message here discarded it, so the caller could only ever show a useless one-size-fits-
      // all toast. Read the real server message when the body is actually JSON.
      let message = `HTTP error! status: ${res.status}`;
      try {
        const body = await res.clone().json();
        if (body?.message) message = body.message;
      } catch { /* not JSON (e.g. an HTML error page) -- keep the generic message */ }
      const err: any = new Error(message);
      err.status = res.status; // preserve status for caller branching
      throw err;
    }
    const cd = res.headers.get('Content-Disposition') || '';
    const filename = /filename="?([^"]+)"?/.exec(cd)?.[1] || '';
    return { blob: await res.blob(), filename };
  }

  public async post<T>(endpoint: string, data?: any, options: RequestInit = {}): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { 
      ...options, 
      method: 'POST', 
      body: data ? JSON.stringify(data) : options.body 
    });
  }

  public async patch<T>(endpoint: string, data?: any, options: RequestInit = {}): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { 
      ...options, 
      method: 'PATCH', 
      body: data ? JSON.stringify(data) : options.body 
    });
  }

  public async delete<T>(endpoint: string, options: RequestInit = {}): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: 'DELETE' });
  }

  // ─── Auth endpoints ────────────────────────────────────────────────────────
  async login(credentials: LoginRequest): Promise<ApiResponse<LoginResponse>> {
    const response = await this.request<LoginResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(credentials),
    });

    if (response.success && response.data?.token) {
      this.setToken(response.data.token);
      if (response.data.user) {
        localStorage.setItem('user', JSON.stringify(response.data.user));
        localStorage.setItem('userRole', response.data.user.role);
      }
    }

    return response;
  }

  // --- MFA (emailed code) ---
  async mfaVerify(mfaChallenge: string, code: string): Promise<ApiResponse<any>> {
    const response = await this.request<any>('/auth/mfa/verify', { method: 'POST', body: JSON.stringify({ mfaChallenge, code }) });
    if (response.success && response.data?.token) {
      this.setToken(response.data.token);
      if (response.data.user) { localStorage.setItem('user', JSON.stringify(response.data.user)); localStorage.setItem('userRole', response.data.user.role); }
    }
    return response;
  }
  async mfaResend(mfaChallenge: string): Promise<ApiResponse<any>> {
    return this.request<any>('/auth/mfa/resend', { method: 'POST', body: JSON.stringify({ mfaChallenge }) });
  }

  async logout(): Promise<ApiResponse<null>> {
    try {
      // Send the refresh token so the server revokes exactly this session (M-05).
      const refreshToken = localStorage.getItem('refreshToken');
      const response = await this.request<null>('/auth/logout', { method: 'POST', body: JSON.stringify({ refreshToken }) });
      return response;
    } finally {
      this.clearToken();
    }
  }

  async me(): Promise<ApiResponse<User>> {
    return this.request<User>('/auth/me');
  }

  async refreshToken(): Promise<ApiResponse<LoginResponse>> {
    const refreshToken = localStorage.getItem('refreshToken');
    const response = await this.request<LoginResponse>('/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
    });

    if (response.success && response.data?.token) {
      this.setToken(response.data.token);
      // M-05: the server rotates the refresh token on every use — persist the new one, or the next
      // refresh would present a now-revoked token and be treated as reuse (all sessions revoked).
      if (response.data.refreshToken) localStorage.setItem('refreshToken', response.data.refreshToken);
    }

    return response;
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<ApiResponse<null>> {
    return this.request<null>('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
  }

  // ─── Company endpoints ─────────────────────────────────────────────────────
  async getCompanies(): Promise<ApiResponse<Company[]>> {
    return this.request<Company[]>('/companies');
  }

  async getCompany(id: string): Promise<ApiResponse<Company>> {
    return this.request<Company>(`/companies/${id}`);
  }

  async createCompany(company: Omit<Company, 'id' | 'createdAt' | 'updatedAt'>): Promise<ApiResponse<Company>> {
    return this.request<Company>('/companies', {
      method: 'POST',
      body: JSON.stringify(company),
    });
  }

  async updateCompany(id: string, company: Partial<Company>): Promise<ApiResponse<Company>> {
    return this.request<Company>(`/companies/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(company),
    });
  }

  async deleteCompany(id: string): Promise<ApiResponse<null>> {
    return this.request<null>(`/companies/${id}`, { method: 'DELETE' });
  }

  // ─── User endpoints ────────────────────────────────────────────────────────
  async getUsers(page = 1, limit = 20): Promise<ApiResponse<PaginatedResponse<User>>> {
    return this.request<PaginatedResponse<User>>(`/users?page=${page}&limit=${limit}`);
  }

  async getUser(id: string): Promise<ApiResponse<User>> {
    return this.request<User>(`/users/${id}`);
  }

  async createUser(user: Omit<User, 'id' | 'createdAt' | 'updatedAt' | 'lastLogin'>): Promise<ApiResponse<User>> {
    return this.request<User>('/users', {
      method: 'POST',
      body: JSON.stringify(user),
    });
  }

  async updateUser(id: string, user: Partial<User>): Promise<ApiResponse<User>> {
    return this.request<User>(`/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(user),
    });
  }

  async deleteUser(id: string): Promise<ApiResponse<null>> {
    return this.request<null>(`/users/${id}`, { method: 'DELETE' });
  }

  async searchUsers(query: string): Promise<ApiResponse<User[]>> {
    return this.request<User[]>(`/users/search?q=${encodeURIComponent(query)}`);
  }

  async suspendUser(id: string): Promise<ApiResponse<User>> {
    return this.request<User>(`/users/${id}/suspend`, { method: 'PATCH' });
  }

  async activateUser(id: string): Promise<ApiResponse<User>> {
    return this.request<User>(`/users/${id}/activate`, { method: 'PATCH' });
  }

  // ─── House endpoints ────────────────────────────────────────────────────────
  async getHouses(): Promise<ApiResponse<House[]>> {
    return this.request<House[]>('/houses');
  }

  async getHouse(id: string): Promise<ApiResponse<House>> {
    return this.request<House>(`/houses/${id}`);
  }

  async createHouse(house: Omit<House, 'id' | 'createdAt' | 'updatedAt'>): Promise<ApiResponse<House>> {
    return this.request<House>('/houses', {
      method: 'POST',
      body: JSON.stringify(house),
    });
  }

  async updateHouse(id: string, house: Partial<House>): Promise<ApiResponse<House>> {
    return this.request<House>(`/houses/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(house),
    });
  }

  async deleteHouse(id: string): Promise<ApiResponse<null>> {
    return this.request<null>(`/houses/${id}`, { method: 'DELETE' });
  }

  async getHouseRisks(id: string): Promise<ApiResponse<Risk[]>> {
    return this.request<Risk[]>(`/houses/${id}/risks`);
  }

  async getHouseIncidents(id: string): Promise<ApiResponse<Incident[]>> {
    return this.request<Incident[]>(`/houses/${id}/incidents`);
  }

  async getHouseGovernancePulses(id: string): Promise<ApiResponse<GovernancePulse[]>> {
    return this.request<GovernancePulse[]>(`/houses/${id}/governance-pulses`);
  }

  // ─── Risk endpoints ────────────────────────────────────────────────────────
  async getRisks(page = 1, limit = 20): Promise<ApiResponse<Risk[]>> {
    return this.request<Risk[]>(`/risks?page=${page}&limit=${limit}`);
  }

  async getRisk(id: string): Promise<ApiResponse<Risk>> {
    return this.request<Risk>(`/risks/${id}`);
  }

  async createRisk(risk: Omit<Risk, 'id' | 'createdAt' | 'updatedAt'>): Promise<ApiResponse<Risk>> {
    return this.request<Risk>('/risks', {
      method: 'POST',
      body: JSON.stringify(risk),
    });
  }

  async updateRisk(id: string, risk: Partial<Risk>): Promise<ApiResponse<Risk>> {
    return this.request<Risk>(`/risks/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(risk),
    });
  }

  async deleteRisk(id: string): Promise<ApiResponse<null>> {
    return this.request<null>(`/risks/${id}`, { method: 'DELETE' });
  }

  async getRiskTimeline(riskId: string): Promise<ApiResponse<any[]>> {
    return this.request<any[]>(`/risks/${riskId}/timeline`);
  }

  async addRiskEvent(riskId: string, event: { type: string; description: string }): Promise<ApiResponse<any>> {
    return this.request<any>(`/risks/${riskId}/event`, {
      method: 'POST',
      body: JSON.stringify(event),
    });
  }

  async escalateRisk(riskId: string, data: { reason: string; escalated_to: string }): Promise<ApiResponse<any>> {
    return this.request<any>(`/risks/${riskId}/escalate`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getRisksActions(filters: Record<string, string> = {}): Promise<ApiResponse<any[]>> {
    const query = new URLSearchParams(filters).toString();
    return this.request<any[]>(`/risks/actions${query ? `?${query}` : ''}`);
  }


  // ─── Action endpoints ──────────────────────────────────────────────────────
  async completeAction(id: string, data: { completion_note?: string; completion_outcome: string; completion_rationale: string }): Promise<ApiResponse<any>> {
    return this.request<any>(`/actions/${id}/complete`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async rmReviewAction(id: string, data: { rm_decision: string; rm_comment?: string; effectiveness_due_at?: string }): Promise<ApiResponse<any>> {
    return this.request<any>(`/actions/${id}/rm-review`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // ─── Weekly Review endpoints ────────────────────────────────────────────────
  async finaliseWeeklyReview(id: string): Promise<ApiResponse<any>> {
    return this.request<any>(`/weekly-reviews/${id}/finalise`, {
      method: 'POST',
    });
  }

  async validateWeeklyReview(id: string, data: { validation_status: string; validation_comment: string }): Promise<ApiResponse<any>> {
    return this.request<any>(`/weekly-reviews/${id}/validate`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // ─── Incident endpoints ──────────────────────────────────────────────────
  async getIncidents(page = 1, limit = 20): Promise<ApiResponse<Incident[]>> {
    return this.request<Incident[]>(`/incidents?page=${page}&limit=${limit}`);
  }

  async getIncident(id: string): Promise<ApiResponse<Incident>> {
    return this.request<Incident>(`/incidents/${id}`);
  }

  async createIncident(incident: Omit<Incident, 'id' | 'createdAt' | 'updatedAt'>): Promise<ApiResponse<Incident>> {
    return this.request<Incident>('/incidents', {
      method: 'POST',
      body: JSON.stringify(incident),
    });
  }

  async updateIncident(id: string, incident: Partial<Incident>): Promise<ApiResponse<Incident>> {
    return this.request<Incident>(`/incidents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(incident),
    });
  }

  async deleteIncident(id: string): Promise<ApiResponse<null>> {
    return this.request<null>(`/incidents/${id}`, { method: 'DELETE' });
  }

  async resolveIncident(id: string, resolutionNotes: string): Promise<ApiResponse<Incident>> {
    return this.request<Incident>(`/incidents/${id}/resolve`, {
      method: 'PATCH',
      body: JSON.stringify({ resolution_notes: resolutionNotes }),
    });
  }

  async getIncidentTimeline(id: string): Promise<ApiResponse<any[]>> {
    return this.request<any[]>(`/incidents/${id}/timeline`);
  }

  // ─── Escalation endpoints ─────────────────────────────────────────────────
  async getEscalations(page = 1, limit = 20): Promise<ApiResponse<PaginatedResponse<Escalation>>> {
    return this.request<PaginatedResponse<Escalation>>(`/escalations?page=${page}&limit=${limit}`);
  }

  async getEscalation(id: string): Promise<ApiResponse<Escalation>> {
    return this.request<Escalation>(`/escalations/${id}`);
  }

  async resolveEscalation(id: string, resolutionNotes: string): Promise<ApiResponse<Escalation>> {
    return this.request<Escalation>(`/escalations/${id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ resolution_notes: resolutionNotes }),
    });
  }

  async addEscalationAction(id: string, action: { action: string; notes: string }): Promise<ApiResponse<any>> {
    return this.request<any>(`/escalations/${id}/actions`, {
      method: 'POST',
      body: JSON.stringify(action),
    });
  }

  // ─── Governance Pulse endpoints ──────────────────────────────────────────
  async getGovernancePulses(page = 1, limit = 20, assignedUserId?: string): Promise<ApiResponse<GovernancePulse[]>> {
    const query = `?page=${page}&limit=${limit}${assignedUserId ? `&assigned_user_id=${assignedUserId}` : ''}`;
    return this.request<GovernancePulse[]>(`/governance/pulses${query}`);
  }

  async getGovernancePulse(id: string): Promise<ApiResponse<GovernancePulse>> {
    return this.request<GovernancePulse>(`/governance/pulses/${id}`);
  }

  async createGovernancePulse(pulse: Omit<GovernancePulse, 'id' | 'createdAt' | 'updatedAt'>): Promise<ApiResponse<GovernancePulse>> {
    return this.request<GovernancePulse>('/governance/pulse', {
      method: 'POST',
      body: JSON.stringify(pulse),
    });
  }

  async getGovernancePulsesForHouse(houseId: string): Promise<ApiResponse<GovernancePulse[]>> {
    return this.request<GovernancePulse[]>(`/houses/${houseId}/governance-pulses`);
  }

  async getDashboardStats(): Promise<ApiResponse<DashboardStats>> {
    return this.request<DashboardStats>('/analytics/dashboard');
  }

  // ─── Analytics endpoints ─────────────────────────────────────────────────
  async getRiskTrends(params?: Record<string, string>): Promise<ApiResponse<any>> {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return this.request<any>(`/analytics/risk-trends${query}`);
  }

  async getSitePerformance(): Promise<ApiResponse<any>> {
    return this.request<any>('/analytics/site-performance');
  }

  async getGovernanceCompliance(): Promise<ApiResponse<any>> {
    return this.request<any>('/analytics/governance-compliance');
  }

  async getEscalationRate(): Promise<ApiResponse<any>> {
    return this.request<any>('/analytics/escalation-rate');
  }

  // ─── Notifications endpoints ──────────────────────────────────────────────
  async getNotifications(): Promise<ApiResponse<any[]>> {
    return this.request<any[]>('/notifications');
  }

  async markNotificationRead(id: string): Promise<ApiResponse<any>> {
    return this.request<any>(`/notifications/${id}/read`, { method: 'PATCH' });
  }

  async markAllNotificationsRead(): Promise<ApiResponse<any>> {
    return this.request<any>('/notifications/read-all', { method: 'PATCH' });
  }

  // ─── Reports endpoints ────────────────────────────────────────────────────
  async requestReport(type: string, filters?: Record<string, any>): Promise<ApiResponse<any>> {
    return this.request<any>('/reports/request', {
      method: 'POST',
      body: JSON.stringify({ type, filters }),
    });
  }

  async getReports(): Promise<ApiResponse<any[]>> {
    return this.request<any[]>('/reports');
  }

  async getReport(id: string): Promise<ApiResponse<any>> {
    return this.request<any>(`/reports/${id}`);
  }

  async downloadReport(id: string): Promise<ApiResponse<any>> {
    return this.request<any>(`/reports/${id}/download`);
  }

  // ─── Admin Stats endpoints ──────────────────────────────────────────────
  async getAdminUserStats(): Promise<ApiResponse<{ total: number; active: number }>> {
    return this.request<{ total: number; active: number }>('/admin/users/stats/summary');
  }

  async getAdminHouseStats(): Promise<ApiResponse<{ total: number; active: number; occupancyRate: number }>> {
    return this.request<{ total: number; active: number; occupancyRate: number }>('/admin/houses/stats/summary');
  }

  async getAdminPulseStats(): Promise<ApiResponse<{ total: number; pending: number }>> {
    return this.request<{ total: number; pending: number }>('/admin/pulses/stats/summary');
  }

  async getAdminRiskStats(): Promise<ApiResponse<{ total: number; active: number }>> {
    return this.request<{ total: number; active: number }>('/admin/risks/stats/summary');
  }

  // ─── Governance Reviews (spec module 5) ──────────────────────────────────────
  async getGovernanceReviewQueue(): Promise<ApiResponse<any[]>> {
    return this.get<any[]>('/governance-reviews/queue');
  }

  async getGovernanceReviews(filters: Record<string, string> = {}): Promise<ApiResponse<any[]>> {
    return this.get<any[]>('/governance-reviews', { params: filters });
  }

  async createGovernanceReview(data: {
    risk_id?: string;
    escalation_id?: string;
    service_id?: string;
    review_type: 'RM_REVIEW' | 'DIRECTOR_REVIEW' | 'RI_ASSURANCE_REVIEW' | 'WEEKLY_REVIEW';
    what_is_happening: string;
    decision: 'Monitor' | 'Create Action' | 'Escalate' | 'Close' | 'Reopen';
    escalation_required?: boolean;
    action_required?: boolean;
    evidence?: string;
  }): Promise<ApiResponse<any>> {
    return this.post<any>('/governance-reviews', data);
  }

  // ─── Escalation lifecycle (spec module 4) ────────────────────────────────────
  async getEscalationStats(): Promise<ApiResponse<any>> {
    return this.get<any>('/escalations/stats');
  }

  async transitionEscalation(id: string, lifecycle_status: string): Promise<ApiResponse<any>> {
    return this.post<any>(`/escalations/${id}/transition`, { lifecycle_status });
  }

  async reopenEscalation(id: string, reopened_reason: string): Promise<ApiResponse<any>> {
    return this.post<any>(`/escalations/${id}/reopen`, { reopened_reason });
  }

  // ─── Closure (spec module 8) ─────────────────────────────────────────────────
  async closeEscalation(id: string, data: {
    pattern_reduced: boolean;
    actions_completed: boolean;
    effectiveness_reviewed: boolean;
    further_escalation_required: boolean;
    closure_reason?: string;
    evidence: string;
    evidence_basis?: string;
    // Gap #10: basis-specific evidence required when there is no linked action.
    cited_control_action_id?: string;
    basis_justification?: string;
    verification_confirmed?: boolean;
    no_longer_applicable_reason?: string;
  }): Promise<ApiResponse<any>> {
    return this.post<any>(`/closure/escalations/${id}`, data);
  }

  // Gap #10: the "existing control" picker — company's actions with a FINAL effectiveness
  // verdict, used to cite a specific control when closing an escalation with no linked action.
  async getEffectiveControls(): Promise<ApiResponse<any>> {
    return this.get<any>(`/actions/effective-controls`);
  }

  async closeRisk(id: string, data: {
    pattern_reduced: boolean;
    actions_completed: boolean;
    effectiveness_reviewed: boolean;
    further_escalation_required: boolean;
    closure_reason?: string;
    evidence: string;
  }): Promise<ApiResponse<any>> {
    return this.post<any>(`/closure/risks/${id}`, data);
  }

  // ─── Effectiveness review (spec module 7) ────────────────────────────────────
  async getPendingEffectiveness(): Promise<ApiResponse<any[]>> {
    return this.get<any[]>('/actions/pending-effectiveness');
  }

  async rateActionEffectiveness(id: string, data: {
    outcome: 'Effective' | 'Partially Effective' | 'Not Effective' | 'Too Early To Assess';
    next_review_date?: string;
    evidence?: string;
  }): Promise<ApiResponse<any>> {
    return this.patch<any>(`/actions/${id}/effectiveness`, data);
  }

  // Canonical facts used by all role interfaces. UI permissions may hide actions,
  // but must never recalculate trajectory or closure readiness locally.
  async getCanonicalGovernanceState(riskId: string): Promise<ApiResponse<CanonicalGovernanceState>> {
    return this.get<CanonicalGovernanceState>(`/governance-state/risks/${encodeURIComponent(riskId)}`);
  }

  // ─── Director / RI insights (spec section 9) ─────────────────────────────────
  async getCrossSiteHeatmap(): Promise<ApiResponse<any[]>> {
    return this.get<any[]>('/director/cross-site-heatmap');
  }
  async getRisksByTrend(): Promise<ApiResponse<any>> {
    return this.get<any>('/director/risks-by-trend');
  }
  async getServicesOverview(): Promise<ApiResponse<any>> {
    return this.get<any>('/director/services-overview');
  }
  async getEffectivenessByService(): Promise<ApiResponse<any[]>> {
    return this.get<any[]>('/director/effectiveness-by-service');
  }
  async getRiAssuranceSummary(): Promise<ApiResponse<any>> {
    return this.get<any>('/ri/assurance-summary');
  }

  // ─── Reconstruction scopes (spec module 9) ───────────────────────────────────
  async reconstructByScope(scope: 'client' | 'service' | 'theme' | 'incident', id: string, params: { start?: string; end?: string } = {}): Promise<ApiResponse<any>> {
    const q: Record<string, string> = {};
    if (params.start) q.start = params.start;
    if (params.end) q.end = params.end;
    return this.get<any>(`/reconstruction/${scope}/${encodeURIComponent(id)}`, { params: q });
  }
}

export const apiClient = new ApiClient(API_BASE_URL);
export default apiClient;

import { useEffect, useState } from "react";
import { RefreshCw, Send, Search } from "lucide-react";
import { toast } from "sonner";
import { apiClient } from "@/services/apiClient";
import { RoleBasedNavigation } from "./RoleBasedNavigation";

/**
 * Pilot application register (SUPER_ADMIN, P1 of the Pilot Application Corrections brief,
 * Rev 2): restricted view over every pilot application and its notification delivery history —
 * search, status, delivery status, and a manual resend for a failed notification.
 */
const unwrap = (r: any) => r?.data ?? null;
const fmtDate = (v?: string) => (v ? new Date(v).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "");

const DELIVERY_BADGE: Record<string, string> = {
  delivered: "bg-success-soft text-success-ink border-success-border",
  pending: "bg-muted text-muted-foreground border-border",
  failed: "bg-danger-soft text-danger border-danger-border",
};

export function PilotApplicationsRegister() {
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [deliveryStatus, setDeliveryStatus] = useState("");
  const [resendingId, setResendingId] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const params: Record<string, string> = {};
      if (search.trim()) params.search = search.trim();
      if (deliveryStatus) params.delivery_status = deliveryStatus;
      const data = unwrap(await apiClient.get("/pilot-applications", { params }));
      setRows(Array.isArray(data) ? data : []);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Failed to load pilot applications");
      setRows([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [deliveryStatus]);

  const resend = async (notificationId: string) => {
    setResendingId(notificationId);
    try {
      const result = unwrap(await apiClient.post(`/pilot-applications/notifications/${notificationId}/resend`));
      toast[result?.sent ? "success" : "error"](result?.sent ? "Notification resent" : "Resend attempted but still failed — check SMTP configuration");
      await load();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || "Failed to resend notification");
    } finally {
      setResendingId(null);
    }
  };

  return (
    <div className="min-h-screen bg-background">
      <RoleBasedNavigation />
      <div className="p-6 pt-20 max-w-[1400px] mx-auto space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-foreground">Pilot application register</h1>
            <p className="text-sm text-muted-foreground">Every pilot programme application, its reference, and the delivery status of its internal and applicant-acknowledgement emails.</p>
          </div>
          <button onClick={load} className="px-3 py-2 rounded-lg border border-border text-sm inline-flex items-center gap-1"><RefreshCw className="w-4 h-4" />Refresh</button>
        </div>

        <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-end gap-3">
          <label className="text-xs text-muted-foreground flex-1 min-w-[220px]">Search (name, email, reference, organisation)
            <div className="mt-1 flex items-center gap-2">
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && load()}
                className="w-full p-2 border border-border rounded bg-background text-sm text-foreground"
                placeholder="e.g. jane@example.com"
              />
              <button onClick={load} className="p-2 rounded border border-border"><Search className="w-4 h-4" /></button>
            </div>
          </label>
          <label className="text-xs text-muted-foreground">Delivery status
            <select value={deliveryStatus} onChange={(e) => setDeliveryStatus(e.target.value)} className="mt-1 block p-2 border border-border rounded bg-background text-sm text-foreground">
              <option value="">All</option>
              <option value="delivered">Delivered</option>
              <option value="pending">Pending / retrying</option>
              <option value="failed">Failed</option>
            </select>
          </label>
        </div>

        {loading && <div className="flex justify-center py-10"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" /></div>}

        {!loading && (
          <div className="rounded-lg border border-border bg-card p-4">
            <h2 className="font-semibold mb-2">Applications ({rows.length})</h2>
            <div className="space-y-2">
              {rows.map((r: any) => (
                <details key={r.id} className="rounded-lg border border-border p-3">
                  <summary className="cursor-pointer text-sm flex flex-wrap items-center gap-2">
                    <span className={`px-2 py-0.5 rounded-full text-xs border ${DELIVERY_BADGE[r.delivery_status] || DELIVERY_BADGE.pending}`}>{r.delivery_status}</span>
                    <span className="font-medium">{r.name}</span>
                    <span className="text-muted-foreground">{r.email}</span>
                    <span className="text-muted-foreground">· {r.reference}</span>
                    <span className="text-muted-foreground ml-auto">{fmtDate(r.submitted_at)}</span>
                  </summary>
                  <dl className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1 text-xs mb-3">
                    {r.organisation && <div className="flex gap-2"><dt className="text-muted-foreground min-w-[140px]">Organisation</dt><dd>{r.organisation}</dd></div>}
                    {r.role && <div className="flex gap-2"><dt className="text-muted-foreground min-w-[140px]">Role</dt><dd>{r.role}</dd></div>}
                    {r.phone && <div className="flex gap-2"><dt className="text-muted-foreground min-w-[140px]">Phone</dt><dd>{r.phone}</dd></div>}
                    {r.type_of_service && <div className="flex gap-2"><dt className="text-muted-foreground min-w-[140px]">Type of service</dt><dd>{r.type_of_service}</dd></div>}
                    {r.number_of_services_sites && <div className="flex gap-2"><dt className="text-muted-foreground min-w-[140px]">Services / sites</dt><dd>{r.number_of_services_sites}</dd></div>}
                    {r.message && <div className="md:col-span-2 flex gap-2"><dt className="text-muted-foreground min-w-[140px]">Message</dt><dd className="whitespace-pre-wrap">{r.message}</dd></div>}
                  </dl>
                  <div className="space-y-1">
                    {(r.notifications || []).map((n: any, i: number) => (
                      <div key={i} className="flex flex-wrap items-center gap-2 text-xs border-t border-border pt-2">
                        <span className="font-medium">{n.kind === "internal" ? "Internal notification" : "Applicant acknowledgement"}</span>
                        <span className="text-muted-foreground">to {n.to_email}</span>
                        <span className={`px-2 py-0.5 rounded-full border ${DELIVERY_BADGE[n.status === "sent" ? "delivered" : n.status === "failed" ? "failed" : "pending"]}`}>{n.status}</span>
                        <span className="text-muted-foreground">{n.attempts} attempt{n.attempts === 1 ? "" : "s"}</span>
                        {n.sent_at && <span className="text-muted-foreground">sent {fmtDate(n.sent_at)}</span>}
                        {n.last_error && <span className="text-danger" title={n.last_error}>error: {String(n.last_error).slice(0, 60)}{String(n.last_error).length > 60 ? "…" : ""}</span>}
                        {n.status !== "sent" && (
                          <button
                            onClick={() => resend(n.id)}
                            disabled={resendingId === n.id}
                            className="ml-auto px-2 py-1 rounded border border-border inline-flex items-center gap-1 disabled:opacity-50"
                          >
                            <Send className="w-3 h-3" />{resendingId === n.id ? "Resending…" : "Resend"}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </details>
              ))}
              {rows.length === 0 && <p className="text-sm text-muted-foreground">No pilot applications match this filter.</p>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default PilotApplicationsRegister;

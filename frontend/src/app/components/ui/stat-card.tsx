import * as React from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "./utils";

// OrdinCore Design Standard v1.0, Section 8.2 (Stat card): 20px padding, 40x40
// icon tile (10px radius, accent-soft bg + brand icon, or a status soft/ink
// pair), 13px muted label, --fs-kpi number. Clickable gets a line-strong
// border on hover and a 2px brand border when selected.
export interface StatCardProps extends React.ComponentProps<"div"> {
  icon: LucideIcon;
  label: React.ReactNode;
  value: React.ReactNode;
  /** Icon tile colour pair. Defaults to the brand accent-soft/brand pair. */
  tone?: "brand" | "success" | "warning" | "danger" | "info" | "neutral";
  footer?: React.ReactNode;
  onClick?: () => void;
  selected?: boolean;
}

const TONE_CLASSES: Record<NonNullable<StatCardProps["tone"]>, string> = {
  brand: "bg-accent text-accent-foreground",
  success: "bg-success-soft text-success-ink",
  warning: "bg-warning-soft text-warning-ink",
  danger: "bg-danger-soft text-danger",
  info: "bg-info-soft text-info",
  neutral: "bg-neutral-soft text-neutral",
};

export function StatCard({
  icon: Icon,
  label,
  value,
  tone = "brand",
  footer,
  onClick,
  selected,
  className,
  ...props
}: StatCardProps) {
  return (
    <div
      onClick={onClick}
      className={cn(
        "bg-card border border-border rounded-lg p-5 shadow-card",
        onClick && "cursor-pointer hover:border-[var(--oc-line-strong)] transition-colors",
        selected && "border-2 border-primary",
        className,
      )}
      {...props}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">{label}</p>
          <p className="text-kpi mt-1 text-foreground">{value}</p>
        </div>
        <div className={cn("size-10 shrink-0 rounded-md flex items-center justify-center", TONE_CLASSES[tone])}>
          <Icon className="size-5" strokeWidth={1.8} />
        </div>
      </div>
      {footer && <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">{footer}</div>}
    </div>
  );
}

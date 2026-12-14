import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { Info, CheckCircle2, AlertTriangle, AlertCircle } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "./alert";
import { cn } from "./utils";

// OrdinCore Design Standard v1.0, Section 10.8. Named wrapper around Alert for
// call sites that want the "Callout" vocabulary from Section 12.3, with a
// sensible default icon per status.
export interface CalloutProps extends Omit<React.ComponentProps<"div">, "title"> {
  status?: "success" | "warning" | "danger" | "info" | "neutral";
  title?: React.ReactNode;
  icon?: LucideIcon;
}

const DEFAULT_ICON: Record<NonNullable<CalloutProps["status"]>, LucideIcon> = {
  success: CheckCircle2,
  warning: AlertTriangle,
  danger: AlertCircle,
  info: Info,
  neutral: Info,
};

export function Callout({ status = "info", title, icon, children, className, ...props }: CalloutProps) {
  const Icon = icon ?? DEFAULT_ICON[status];
  return (
    <Alert variant={status === "neutral" ? "default" : status} className={cn(className)} {...props}>
      <Icon className="size-4" strokeWidth={1.8} />
      {title && <AlertTitle>{title}</AlertTitle>}
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

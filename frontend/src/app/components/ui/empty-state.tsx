import * as React from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "./utils";

// OrdinCore Design Standard v1.0, Section 10.2 (Tables: empty state): centred,
// 48px padding, 14px muted text, an optional secondary button. Reused here for
// any empty list/table, not just literal <table> bodies.
export interface EmptyStateProps extends Omit<React.ComponentProps<"div">, "title"> {
  icon?: LucideIcon;
  title?: React.ReactNode;
  description: React.ReactNode;
  action?: React.ReactNode;
}

export function EmptyState({ icon: Icon, title, description, action, className, ...props }: EmptyStateProps) {
  return (
    <div className={cn("flex flex-col items-center justify-center text-center p-12", className)} {...props}>
      {Icon && <Icon className="size-6 text-muted-foreground mb-3" strokeWidth={1.8} />}
      {title && <p className="text-h4 text-foreground mb-1">{title}</p>}
      <p className="text-sm text-muted-foreground max-w-[42ch]">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

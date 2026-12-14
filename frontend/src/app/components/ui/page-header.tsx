import * as React from "react";

import { cn } from "./utils";

// OrdinCore Design Standard v1.0, Section 7.2 (Page header): H1 plus optional
// subtitle on the left; at most 1 primary + 2 secondary actions right-aligned
// on the same row; 24px below the header before content.
export interface PageHeaderProps extends Omit<React.ComponentProps<"div">, "title"> {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Page-level actions — at most 1 primary + 2 secondary (Section 7.2). */
  actions?: React.ReactNode;
}

export function PageHeader({ title, subtitle, actions, className, ...props }: PageHeaderProps) {
  return (
    <div className={cn("flex items-start justify-between gap-4 mb-6", className)} {...props}>
      <div>
        <h1>{title}</h1>
        {subtitle && <p className="text-lead mt-1">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
    </div>
  );
}

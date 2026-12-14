import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "./utils";

// Section 10.8 (Alerts and callouts): 1px status border, 4px left border in the
// status solid colour, status soft background, 16px padding, 12px radius.
const alertVariants = cva(
  "relative w-full rounded-md border border-l-4 px-4 py-3 text-sm grid has-[>svg]:grid-cols-[calc(var(--spacing)*4)_1fr] grid-cols-[0_1fr] has-[>svg]:gap-x-3 gap-y-0.5 items-start [&>svg]:size-4 [&>svg]:translate-y-0.5 [&>svg]:text-current",
  {
    variants: {
      variant: {
        default: "bg-neutral-soft border-neutral text-neutral border-l-[var(--oc-neutral-solid)]",
        info: "bg-info-soft border-[var(--oc-info-border)] text-info border-l-[var(--oc-info-solid)]",
        success: "bg-success-soft border-[var(--oc-success-border)] text-success-ink border-l-[var(--oc-success-solid)]",
        warning: "bg-warning-soft border-[var(--oc-warning-border)] text-warning-ink border-l-[var(--oc-warning-solid)]",
        danger: "bg-danger-soft border-[var(--oc-danger-border)] text-danger border-l-[var(--oc-danger-solid)]",
        destructive:
          "bg-danger-soft border-[var(--oc-danger-border)] text-danger border-l-[var(--oc-danger-solid)] [&>svg]:text-current *:data-[slot=alert-description]:text-danger/90",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      role="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  );
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-title"
      className={cn(
        "col-start-2 line-clamp-1 min-h-4  tracking-tight",
        className,
      )}
      {...props}
    />
  );
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        "text-muted-foreground col-start-2 grid justify-items-start gap-1 text-sm [&_p]:leading-relaxed",
        className,
      )}
      {...props}
    />
  );
}

export { Alert, AlertTitle, AlertDescription };

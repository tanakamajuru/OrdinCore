import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "./utils";

// OrdinCore Design Standard v1.0, Section 9 (Buttons). Variants/sizes/radius
// map 1:1 onto the spec's table — don't add a new variant without adding it
// there first.
const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-semibold transition-all disabled:pointer-events-none disabled:opacity-45 disabled:cursor-not-allowed [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive active:translate-y-px",
  {
    variants: {
      variant: {
        // 9.1 Primary — the one main action in a view or modal
        default: "bg-primary text-primary-foreground hover:bg-[var(--oc-cta-hover)] active:bg-[var(--oc-cta-press)]",
        // 9.1 Secondary — other actions (Cancel, Edit, Export, Back)
        outline:
          "border border-input bg-background text-foreground hover:bg-secondary active:bg-border dark:bg-input/10",
        secondary:
          "border border-input bg-background text-foreground hover:bg-secondary active:bg-border dark:bg-input/10",
        // 9.1 Tertiary / Ghost — low-emphasis actions in rows and cards
        ghost: "text-primary hover:bg-accent active:bg-accent",
        // 9.1 Danger — only for confirming destructive actions
        destructive:
          "bg-destructive text-destructive-foreground hover:bg-[#B91C1C] active:bg-[#991B1B]",
        // 9.1 Danger outline — destructive action buttons in a table row, before confirmation
        "destructive-outline":
          "border border-[var(--oc-danger-border)] bg-background text-danger hover:bg-danger-soft active:bg-danger-soft",
        // 9.1 Success outline — Reactivate / Restore
        "success-outline":
          "border border-[var(--oc-success-border)] bg-background text-success-ink hover:bg-success-soft active:bg-success-soft",
        // 9.1 Link — inline in text only
        link: "text-[var(--oc-link)] underline-offset-4 hover:underline",
      },
      size: {
        // 9.2: Small 32px, Default 40px, Large 48px, Icon 36x36 (32x32 "icon-sm" in tables)
        sm: "h-8 rounded-md gap-1.5 px-3 text-[13px] has-[>svg]:px-2.5",
        default: "h-10 px-4 py-2 has-[>svg]:px-3.5",
        lg: "h-12 rounded-md px-6 text-base has-[>svg]:px-5",
        icon: "size-9 rounded-md",
        "icon-sm": "size-8 rounded-md",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot : "button";

  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };

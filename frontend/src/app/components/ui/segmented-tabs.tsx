import * as React from "react";

import { cn } from "./utils";

// OrdinCore Design Standard v1.0, Section 10.4 (Segmented tabs). A plain
// button-group toggle (Active/Archived, Staff/Service users) — for a full
// tabbed content switcher use Tabs/TabsList/TabsTrigger/TabsContent instead;
// this is the simpler binary/ternary filter-toggle pattern described there.
export interface SegmentedTabsOption<T extends string = string> {
  value: T;
  label: React.ReactNode;
  /** Shown in brackets after the label, e.g. "Archived (3)" (Section 10.4). */
  count?: number;
}

export interface SegmentedTabsProps<T extends string = string> extends Omit<React.ComponentProps<"div">, "onChange"> {
  options: SegmentedTabsOption<T>[];
  value: T;
  onChange: (value: T) => void;
}

export function SegmentedTabs<T extends string = string>({
  options,
  value,
  onChange,
  className,
  ...props
}: SegmentedTabsProps<T>) {
  return (
    <div
      role="tablist"
      className={cn("inline-flex items-center gap-0 rounded-md border border-border bg-background p-1", className)}
      {...props}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              "h-8 rounded-md px-3 text-sm font-semibold whitespace-nowrap transition-colors",
              active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary",
            )}
          >
            {opt.label}
            {opt.count != null && ` (${opt.count})`}
          </button>
        );
      })}
    </div>
  );
}

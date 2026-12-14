import * as React from "react";

import { cn } from "./utils";

// OrdinCore Design Standard v1.0, Section 10.1 (Inputs) + 6 (spacing): a field
// label (12px/500, " *" in danger ink when required) 6px above its control,
// with 6px to helper/error text below. Wrap any Input/Select/Textarea in this
// instead of hand-rolling the label/helper markup per screen.
export interface FieldProps extends React.ComponentProps<"div"> {
  label?: React.ReactNode;
  required?: boolean;
  helperText?: React.ReactNode;
  /** Shown in Danger ink instead of helperText when present. */
  error?: React.ReactNode;
  htmlFor?: string;
}

export function Field({ label, required, helperText, error, htmlFor, children, className, ...props }: FieldProps) {
  return (
    <div className={cn("flex flex-col gap-1.5", className)} {...props}>
      {label && (
        <label htmlFor={htmlFor} className="text-xs font-medium text-foreground">
          {label}
          {required && <span className="text-danger"> *</span>}
        </label>
      )}
      {children}
      {error ? (
        <p className="text-sm text-danger">{error}</p>
      ) : helperText ? (
        <p className="text-sm text-muted-foreground">{helperText}</p>
      ) : null}
    </div>
  );
}

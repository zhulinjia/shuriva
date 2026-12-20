"use client"

import type { ComponentProps } from "react"
import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox"
import { cn } from "cn"
import { CheckIcon } from "lucide-react"

const checkboxClass = "peer relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input transition-colors outline-none group-has-disabled/field:opacity-50 group-has-[:focus-visible]/field-label:ring-0 group-has-[:focus-visible]/field-label:not-data-checked:border-input after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 aria-invalid:aria-checked:border-primary dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground group-has-[:focus-visible]/field-label:data-checked:border-primary dark:data-checked:bg-primary"

function Checkbox({ className, children, ...props }: CheckboxPrimitive.Root.Props) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        checkboxClass,
        className
      )}
      {...props}
    >
      {children ?? <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="grid place-content-center text-current transition-none [&>svg]:size-3.5"
      >
        <CheckIcon />
      </CheckboxPrimitive.Indicator>}
    </CheckboxPrimitive.Root>
  )
}

// A controlled, two-state selection outside a form needs no hidden input,
// registration or validation. Space activates the button, Enter must not.
function SelectionCheckboxButton({ checked, className, ...props }: Pick<ComponentProps<"button">,
  "aria-label" | "className" | "disabled" | "onClick"> & { checked: boolean }) {
  return (
    <button
      type="button"
      role="checkbox"
      data-slot="checkbox"
      aria-checked={checked}
      data-checked={checked ? "" : undefined}
      className={cn(checkboxClass, "select-none transition-none [&:not([aria-checked=true])>svg]:invisible", className)}
      onKeyDown={event => { if (event.key === "Enter") event.preventDefault() }}
      {...props}
    >
      <CheckIcon aria-hidden className="absolute size-3.5" />
    </button>
  )
}

export { Checkbox, SelectionCheckboxButton }

import { forwardRef, useId } from "react"

import ErrorMessageText from "@/components/ui/ErrorMessageText.jsx"
import { cn } from "@/lib/utils"

const Input = forwardRef(function Input(
  { id, name, label, helperText, error, className, inputClassName, ...props },
  ref,
) {
  const generatedId = useId()
  const controlId = id ?? name ?? generatedId

  return (
    <div className={cn("flex flex-col gap-xs", className)}>
      {label ? (
        <label htmlFor={controlId} className="text-body-sm font-semibold text-neutral-700">
          {label}
        </label>
      ) : null}
      <input
        id={controlId}
        name={name}
        ref={ref}
        className={cn(
          "w-full rounded-xl border border-border bg-surface px-md py-sm text-body-md text-neutral-900 placeholder:text-neutral-500 transition-colors focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/20 disabled:cursor-not-allowed disabled:bg-neutral-100",
          error && "border-error focus:border-error focus:ring-error/20",
          inputClassName,
        )}
        aria-invalid={Boolean(error)}
        aria-describedby={error || helperText ? `${controlId}-hint` : undefined}
        {...props}
      />
      {error ? (
        <div id={`${controlId}-hint`}>
          <ErrorMessageText error={error} className="text-body-sm text-error" supportClassName="text-error" />
        </div>
      ) : helperText ? (
        <p id={`${controlId}-hint`} className="text-body-sm text-neutral-500">{helperText}</p>
      ) : null}
    </div>
  )
})

export default Input

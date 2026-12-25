import { createContext, useContext } from "react"

import { cn } from "@/lib/utils"

// The app shell wraps every page in a layout, and most pages have one of their own. On a phone only
// the outer one adds side space, so a page keeps the width of the screen.
const InsideLayout = createContext(false)

/**
 * @param {any} props
 */
function PageLayout({
  title,
  description,
  actions,
  children,
  className,
  headerClassName,
  contentClassName,
  fullHeight = true,
  ...props
}) {
  const nested = useContext(InsideLayout)
  return (
    <InsideLayout.Provider value={true}>
    <div
      className={cn(
        fullHeight ? "min-h-screen" : "min-h-full",
        "bg-background text-neutral-900 w-full",
      )}
    >
      <div
        className={cn(
          "mx-auto flex w-full flex-col sm:max-w-[min(1680px,calc(100vw-1.5rem))] sm:px-md sm:pt-md sm:pb-md lg:px-xl",
          nested ? "pt-1" : "px-sm pt-1 pb-sm",
          fullHeight ? "min-h-screen" : "min-h-full",
          className,
        )}
        {...props}
      >
        {(title || description || actions) && (
          <header
            className={cn(
              "flex flex-wrap items-center justify-between gap-x-sm gap-y-1 pb-xs sm:flex-nowrap sm:gap-sm sm:pb-md sm:flex-row sm:items-end sm:justify-between",
              headerClassName,
            )}
          >
            <div className="space-y-xs">
              {title ? <h1 className="text-xl font-semibold text-neutral-900 sm:text-title-lg">{title}</h1> : null}
              {description ? (
                <p className="hidden max-w-2xl text-neutral-600 sm:block sm:text-body-md">{description}</p>
              ) : null}
            </div>
            {actions ? <div className="sm:flex-shrink-0">{actions}</div> : null}
          </header>
        )}
        <div className={cn("flex-1 space-y-sm sm:space-y-lg", contentClassName)}>{children}</div>
      </div>
    </div>
    </InsideLayout.Provider>
  )
}

export default PageLayout

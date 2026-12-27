import { useTheme } from "next-themes"
import { Toaster as Sonner } from "sonner"

/**
 * An open dialog takes the pointer from the rest of the page and closes on a press outside it. A message
 * can be pressed also then ("ביטול", "פירוט השגיאה", closing it), and the press leaves the dialog open.
 */
const Toaster = ({
  ...props
}) => {
  const { theme = "system" } = useTheme()

  return (
    <div onPointerDown={(event) => event.stopPropagation()}>
      <Sonner
        theme={theme}
        className="toaster group"
        containerAriaLabel="הודעות"
        toastOptions={{
          closeButtonAriaLabel: 'סגירת ההודעה',
          classNames: {
            toast:
              "group toast pointer-events-auto group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
            description: "group-[.toast]:text-muted-foreground",
            actionButton:
              "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
            cancelButton:
              "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
          },
        }}
        {...props} />
    </div>
  );
}

export { Toaster }

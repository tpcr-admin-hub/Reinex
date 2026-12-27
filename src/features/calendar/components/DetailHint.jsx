import { Popover, PopoverContent, PopoverTrigger } from '../../../components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../../components/ui/tooltip';

/**
 * A short detail behind a badge or an icon: shown on hover and focus, and on a tap, because a
 * touch screen has no hover. `children` is the visible content, `label` the detail (lines by \n).
 * Needs a TooltipProvider above it.
 */
export function DetailHint({ label, name = '', className = '', children }) {
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={name || label.replaceAll('\n', ', ')}
              className={`outline-none focus-visible:ring-2 focus-visible:ring-primary ${className}`}
            >
              {children}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs whitespace-pre-line text-start text-xs leading-relaxed">{label}</TooltipContent>
      </Tooltip>
      <PopoverContent dir="rtl" className="w-auto max-w-xs whitespace-pre-line px-3 py-2 text-start text-xs leading-relaxed">{label}</PopoverContent>
    </Popover>
  );
}

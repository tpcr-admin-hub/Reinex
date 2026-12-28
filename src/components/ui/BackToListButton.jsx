import { ArrowRight } from 'lucide-react';

/** The way back from the details of an item to its list, on a screen that shows one of them (useListDetail). */
export default function BackToListButton({ onClick, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex min-h-10 w-fit items-center gap-2 rounded-lg px-1 text-sm font-medium text-neutral-600 hover:text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ArrowRight className="h-4 w-4" aria-hidden="true" />
      {children}
    </button>
  );
}

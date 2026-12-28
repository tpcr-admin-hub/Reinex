import { cn } from '@/lib/utils';

/** Yes or no: whether someone with the office or the management role gives lessons too. */
export default function TeachesChoice({ value, onChange, disabled = false }) {
  return (
    <div role="group" aria-label="מעביר/ה שיעורים" className="flex items-center justify-between gap-3">
      <span className="text-sm font-medium">מעביר/ה שיעורים?</span>
      <div className="flex gap-2">
        {[{ teaches: true, label: 'כן' }, { teaches: false, label: 'לא' }].map((option) => (
          <button
            key={option.label}
            type="button"
            aria-pressed={value === option.teaches}
            disabled={disabled}
            onClick={() => onChange(option.teaches)}
            className={cn(
              'h-9 min-w-14 rounded-lg border px-3 text-sm transition disabled:opacity-50',
              value === option.teaches ? 'border-primary bg-primary text-white' : 'border-slate-200 bg-white hover:border-slate-300',
            )}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

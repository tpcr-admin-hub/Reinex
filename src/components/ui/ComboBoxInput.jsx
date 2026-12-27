import React from 'react';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useListKeyboard } from '@/components/ui/helpers/useListKeyboard.js';
import { findWithLayoutFix } from '@/lib/keyboard-layout.js';

/**
 * ComboBoxInput - Input with dropdown suggestions (allows free text + selection from list)
 * Similar to TimePickerInput but generic for any string list
 * 
 * @param {string} id - Input element id
 * @param {string} name - Input name attribute
 * @param {string} value - Current value
 * @param {function} onChange - Callback when value changes (receives display string)
 * @param {function} onOptionSelect - Callback when an option is selected (receives normalized option object)
 * @param {Array<string|object>} options - List of suggestion strings or { label, value, searchText }
 * @param {boolean} disabled - Whether input is disabled
 * @param {boolean} required - Whether input is required
 * @param {string} placeholder - Placeholder text
 * @param {string} className - Additional CSS classes
 * @param {string} dir - Text direction ('ltr' or 'rtl')
 * @param {string} emptyMessage - Message when no results found
 * @param {boolean} allowCustomValue - Whether free text is allowed when closing/committing
 */
export default function ComboBoxInput({
  id,
  name,
  value = '',
  onChange,
  onOptionSelect,
  options = [],
  disabled = false,
  required = false,
  placeholder = 'בחירה מהרשימה או הקלדה',
  className = '',
  dir = 'rtl',
  emptyMessage = 'לא נמצאו תוצאות',
  allowCustomValue = true,
}) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState(value);
  const [lastCommitted, setLastCommitted] = React.useState(value);
  const [syncedValue, setSyncedValue] = React.useState(value);

  const normalizedOptions = React.useMemo(() => {
    const normalize = (opt) => {
      if (opt === null || opt === undefined) return '';
      if (typeof opt === 'string') return opt;
      if (typeof opt === 'number' || typeof opt === 'boolean') return String(opt);
      if (typeof opt === 'object') {
        const candidate = opt.label ?? opt.name ?? opt.value;
        if (candidate === null || candidate === undefined) return '';
        return {
          label: String(candidate),
          value: String(opt.value ?? candidate),
          searchText: String(opt.searchText ?? candidate),
          raw: opt,
        };
      }
      return '';
    };

    const list = Array.isArray(options) ? options : [];
    const normalized = list
      .map((item) => {
        const candidate = normalize(item);

        if (!candidate) return null;
        if (typeof candidate === 'string') {
          const trimmed = candidate.trim();
          if (!trimmed) return null;
          return {
            label: trimmed,
            value: trimmed,
            searchText: trimmed,
            raw: item,
          };
        }

        const label = String(candidate.label || '').trim();
        const optionValue = String(candidate.value || '').trim();
        if (!label || !optionValue) return null;

        return {
          label,
          value: optionValue,
          searchText: String(candidate.searchText || label).toLowerCase(),
          raw: candidate.raw,
        };
      })
      .filter(Boolean);

    // Keep order, drop duplicates
    const seen = new Set();
    return normalized.filter((item) => {
      const key = `${item.value}::${item.label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [options]);

  // A value from outside is taken during the render, text and committed value together. In an effect,
  // the check below would compare the old text with the new value and clear the selection when the
  // value and the options arrive at once.
  if (value !== syncedValue) {
    setSyncedValue(value);
    setQuery(value);
    setLastCommitted(value);
  }

  const filtered = React.useMemo(() => {
    return findWithLayoutFix(String(query || '').toLowerCase().trim(), (q) => normalizedOptions.filter((opt) => {
      const searchText = String(opt.searchText || '').toLowerCase();
      return opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q) || searchText.includes(q);
    }));
  }, [query, normalizedOptions]);

  const commitOption = React.useCallback((option) => {
    const optionLabel = String(option?.label || '').trim();
    if (!optionLabel) {
      onChange?.('');
      onOptionSelect?.(null);
      setLastCommitted('');
      setQuery('');
      setOpen(false);
      return;
    }

    onChange?.(optionLabel);
    onOptionSelect?.(option);
    setLastCommitted(optionLabel);
    setQuery(optionLabel);
    setOpen(false);
  }, [onChange, onOptionSelect]);

  const commit = React.useCallback((newValue) => {
    const trimmed = String(newValue || '').trim();
    const lowerTrimmed = trimmed.toLowerCase();

    const exactMatch = normalizedOptions.find((opt) =>
      opt.label.toLowerCase() === lowerTrimmed || opt.value.toLowerCase() === lowerTrimmed,
    );

    if (exactMatch) {
      commitOption(exactMatch);
      return;
    }

    if (!allowCustomValue) {
      onChange?.('');
      onOptionSelect?.(null);
      setLastCommitted('');
      setQuery('');
      setOpen(false);
      return;
    }

    onChange?.(trimmed);
    onOptionSelect?.(null);
    setLastCommitted(trimmed);
    setQuery(trimmed);
    setOpen(false);
  }, [allowCustomValue, commitOption, normalizedOptions, onChange, onOptionSelect]);

  // Commit when popover closes and query differs from last committed value
  React.useEffect(() => {
    if (!open && query !== lastCommitted) {
      commit(query);
    }
  }, [open, query, lastCommitted, commit]);

  const { activeIndex, clearActive, inputProps, listId, optionId } = useListKeyboard({
    id: id || name,
    open,
    setOpen,
    count: filtered.length,
    onPick: (index) => commitOption(filtered[index]),
    onEnter: () => commit(query),
  });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <div className="relative">
        <Input
          id={id}
          name={name}
          dir={dir}
          placeholder={placeholder}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            clearActive();
            // Open suggestions while typing without stealing focus (PopoverContent prevents auto-focus)
            if (!open) setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          disabled={disabled}
          required={required}
          className={cn(dir === 'ltr' ? 'ps-9' : 'pe-9', className)}
          {...inputProps}
        />
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label="פתיחת רשימת האפשרויות"
            className="absolute inset-y-0 end-0 flex w-9 items-center justify-center text-muted-foreground hover:text-foreground pointer-events-auto"
            tabIndex={-1}
            disabled={disabled}
          >
            <ChevronDown className="h-4 w-4" />
          </button>
        </PopoverTrigger>
      </div>
      <PopoverContent
        className="p-0 w-[min(260px,80vw)] max-h-[60vh] overflow-auto"
        align="end"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <ul id={listId} role="listbox" className="py-1" dir={dir}>
          {filtered.map((option, index) => (
            <li
              key={`${option.value}::${index}`}
              id={optionId(index)}
              role="option"
              aria-selected={value === option.label}
              className={cn(
                'cursor-pointer select-none px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground',
                index === activeIndex && 'bg-accent text-accent-foreground ring-2 ring-inset ring-ring',
              )}
              onMouseDown={(e) => {
                // Prevent Input blur before we handle selection
                e.preventDefault();
              }}
              onClick={() => {
                commitOption(option);
              }}
            >
              {option.label}
            </li>
          ))}
          {filtered.length === 0 && (
            <li role="presentation" className="px-3 py-2 text-sm text-muted-foreground">{emptyMessage}</li>
          )}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

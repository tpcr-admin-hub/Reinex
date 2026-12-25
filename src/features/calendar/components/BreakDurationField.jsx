import { useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select';
import { BREAK_DURATION_OPTIONS, customDurationText } from '../utils/breakOptions.js';

/**
 * The length of a break: an offered length, or "אחר" with a free number. The free field stays open
 * until another length is chosen, so typing 150 does not close it at 15.
 */
export function BreakDurationField({ id, value, onChange }) {
  const [customOpen, setCustomOpen] = useState(false);
  const isCustom = customOpen || Boolean(customDurationText(value));

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>משך (דקות) *</Label>
      <Select
        value={isCustom ? 'custom' : String(value)}
        onValueChange={(next) => {
          setCustomOpen(next === 'custom');
          onChange(next === 'custom' ? '' : next);
        }}
      >
        <SelectTrigger id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {BREAK_DURATION_OPTIONS.map((minutes) => (
            <SelectItem key={minutes} value={String(minutes)}>{minutes} דקות</SelectItem>
          ))}
          <SelectItem value="custom">אחר</SelectItem>
        </SelectContent>
      </Select>
      {isCustom ? (
        <Input
          type="number"
          min="1"
          max="720"
          value={value}
          onChange={(event) => {
            setCustomOpen(true);
            onChange(event.target.value);
          }}
          aria-label="משך אחר בדקות"
          placeholder="דקות"
        />
      ) : null}
    </div>
  );
}

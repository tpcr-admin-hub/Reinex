import { TextField } from '@/components/ui/forms-ui';
import { Checkbox } from '@/components/ui/checkbox';

/** The birth date of a student form; its errors come from birthDateError. */
export default function BirthDateField({
  value, onChange, onBlur, disabled, error, required = false, unknown = false, onUnknownChange = null,
}) {
  return (
    <div className="space-y-2">
      <TextField
        id="date-of-birth"
        name="dateOfBirth"
        label="תאריך לידה"
        type="date"
        value={value}
        onChange={onChange}
        onBlur={onBlur}
        required={required && !unknown}
        disabled={disabled || unknown}
        error={error}
        description={!required && !value ? 'חסר. לפי התאריך נקבעים הגיל ומשך שמירת התיק.' : ''}
      />
      {onUnknownChange ? (
        <label className="flex min-h-10 w-fit items-center gap-2 text-sm text-neutral-700">
          <Checkbox checked={unknown} onCheckedChange={(checked) => onUnknownChange(checked === true)} disabled={disabled} />
          התאריך עדיין לא ידוע
        </label>
      ) : null}
    </div>
  );
}

import { useId, useLayoutEffect, useRef, useState, type InputHTMLAttributes, type Ref } from 'react';
import { parseTime, showTime } from '../time-format';
import { cycle, nativeTimeFields } from './clock';

// Typing a year passes through years like 0002. Keep what was typed until the
// caller accepts it, and show the current value again after leaving the field.
export function DateInput({
  value,
  change,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> & {
  type: 'date' | 'month';
  value: string;
  change: (value: string) => boolean;
}) {
  const [draft, setDraft] = useState<string>();
  return (
    <input
      {...rest}
      value={draft ?? value}
      onChange={(e) => setDraft(change(e.target.value) ? undefined : e.target.value)}
      onBlur={() => setDraft(undefined)}
    />
  );
}

const hint = 'Enter a time like 2:15 PM or 14:15.';

// A text field for the clock chosen in Settings when it differs from the
// computer's own. It exchanges the same values as a native time input.
function TimeText({
  value,
  change,
  seconds,
  ...rest
}: {
  value: string;
  change: (value: string) => void;
  seconds?: boolean;
  id?: string;
  name?: string;
  required?: boolean;
  autoFocus?: boolean;
  'aria-label'?: string;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string>();
  const invalid = !!draft?.trim() && !parseTime(draft, seconds);
  useLayoutEffect(() => field.current!.setCustomValidity(invalid ? hint : ''), [invalid]);
  return (
    <input
      {...rest}
      ref={field}
      type="text"
      className="time-text"
      autoComplete="off"
      spellCheck={false}
      maxLength={24}
      placeholder={showTime('09:00', cycle)}
      aria-invalid={invalid || undefined}
      value={draft ?? showTime(value, cycle)}
      onFocus={(e) => e.target.select()}
      onChange={(e) => {
        setDraft(e.target.value);
        change(parseTime(e.target.value, seconds) ?? '');
      }}
      // Show how the time was read, such as 2:15 PM after typing 1415.
      onBlur={() => !invalid && setDraft(undefined)}
    />
  );
}

export function TimeInput({
  label,
  name,
  value,
  change,
  autoFocus,
}: {
  label: string;
  name: string;
  value: string;
  change: (value: string) => void;
  autoFocus?: boolean;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {nativeTimeFields() ? (
        <input
          id={id}
          type="time"
          name={name}
          autoFocus={autoFocus}
          value={value}
          onChange={(e) => change(e.target.value)}
        />
      ) : (
        <TimeText id={id} name={name} value={value} change={change} autoFocus={autoFocus} />
      )}
    </div>
  );
}

// The form reads one local value, such as 2026-07-15T14:15:00, either way.
export function DateTimeInput({
  label,
  name,
  defaultValue,
  change,
  input,
  initial,
  autoFocus,
}: {
  label: string;
  name: string;
  defaultValue: string;
  change: (value: string) => void;
  input?: Ref<HTMLInputElement>;
  initial?: boolean;
  autoFocus?: boolean;
}) {
  const combined = useRef<HTMLInputElement>(null);
  const [date, setDate] = useState(defaultValue.slice(0, 10));
  const [time, setTime] = useState(defaultValue.slice(11));
  function update(date: string, time: string) {
    setDate(date);
    setTime(time);
    // The caller reads the form before React renders the new value.
    const value = date && time && date + 'T' + time;
    combined.current!.value = value;
    change(value);
  }
  if (nativeTimeFields())
    return (
      <label>
        {label}
        <input
          data-initial={initial}
          autoFocus={autoFocus}
          ref={input}
          required
          type="datetime-local"
          name={name}
          step="1"
          defaultValue={defaultValue}
          onChange={(e) => change(e.target.value)}
        />
      </label>
    );
  return (
    <fieldset>
      <legend>{label}</legend>
      <div className="date-time">
        <input
          data-initial={initial}
          autoFocus={autoFocus}
          ref={input}
          required
          type="date"
          aria-label={label + ' date'}
          value={date}
          onChange={(e) => update(e.target.value, time)}
        />
        <TimeText
          seconds
          required
          aria-label={label + ' time'}
          value={time}
          change={(value) => update(date, value)}
        />
      </div>
      <input ref={combined} type="hidden" name={name} value={date && time && date + 'T' + time} />
    </fieldset>
  );
}

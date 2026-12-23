import test from 'node:test';
import assert from 'node:assert/strict';
import { endAfter } from '../src/duration';
import { clockOptions, parseTime, showTime, withClock } from '../src/time-format';

test('time fields read the usual ways to write a time', () => {
  const cases: [string, string | undefined][] = [
    ['2:15 PM', '14:15'],
    ['2:15pm', '14:15'],
    ['2.15 p.m.', '14:15'],
    ['PM 2:15', '14:15'],
    ['2p', '14:00'],
    ['12 am', '00:00'],
    ['12:05 PM', '12:05'],
    ['14:15', '14:15'],
    ['14h15', '14:15'],
    ['1415', '14:15'],
    ['915', '09:15'],
    ['0:05', '00:05'],
    ['9', '09:00'],
    [' 9:30 ', '09:30'],
    ['24:00', undefined],
    ['14:15 PM', undefined],
    ['0:15 AM', undefined],
    ['9:5', undefined],
    ['9:60', undefined],
    ['12345', undefined],
    ['2:15 xm', undefined],
    ['am pm', undefined],
    ['noon', undefined],
    ['', undefined],
  ];
  for (const [text, value] of cases) assert.equal(parseTime(text, false, 'en-US'), value, text);
  assert.equal(parseTime('141530', true, 'en-US'), '14:15:30');
  assert.equal(parseTime('2:15 PM', true, 'en-US'), '14:15:00');
});

test('time fields read back what they show in every locale and clock', () => {
  const locales =
    'en-US en-GB en-CA de fr fr-CA fi da nb sv es es-MX pt-BR it nl pl cs hu bg el ru uk tr ja ko zh-CN zh-TW ar ar-EG fa he hi bn mr th vi id'.split(
      ' ',
    );
  for (const locale of locales)
    for (const cycle of ['12', '24'] as const)
      for (let minutes = 0; minutes < 1440; minutes += 47) {
        const time = [Math.floor(minutes / 60), minutes % 60]
          .map((n) => String(n).padStart(2, '0'))
          .join(':');
        const shown = showTime(time, cycle, locale);
        assert.equal(parseTime(shown, false, locale), time, [locale, cycle, shown].join(' '));
        const precise = showTime(time + ':09', cycle, locale);
        assert.equal(parseTime(precise, true, locale), time + ':09', [locale, cycle, precise].join(' '));
      }
});

test('the chosen clock wins over the locale, including around midnight and noon', () => {
  const plain = (text: string) => text.replace(/\s/g, ' ');
  assert.equal(plain(showTime('00:05', '12', 'en-US')), '12:05 AM');
  assert.equal(plain(showTime('12:05', '12', 'en-US')), '12:05 PM');
  assert.equal(showTime('00:05', '24', 'en-US'), '00:05');
  assert.equal(plain(showTime('14:15', '12', 'en-GB')).toLowerCase(), '2:15 pm');
  assert.equal(showTime('', '24', 'en-US'), '');
  assert.equal(new Intl.DateTimeFormat('de', clockOptions('12')).resolvedOptions().hourCycle, 'h12');
  assert.equal(new Intl.DateTimeFormat('en-US', clockOptions('24')).resolvedOptions().hourCycle, 'h23');
});

test('an end time before the start is on the next day', () => {
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 6, day, hour, minute).getTime();
  assert.equal(endAfter(at(15, 9), '10:30'), at(15, 10, 30));
  assert.equal(endAfter(at(15, 23, 30), '00:15'), at(16, 0, 15));
  assert.equal(endAfter(at(31, 23), '01:00'), new Date(2026, 7, 1, 1).getTime());
  assert.ok(Number.isNaN(endAfter(at(15, 9), '09:00')));
  assert.ok(Number.isNaN(endAfter(at(15, 9), '')));
});

test('the shared clock helper only changes formats that show a time', () => {
  const date = { month: 'short', day: 'numeric' } as const;
  assert.equal(withClock(date, '24'), date);
  assert.equal(withClock({ hour: 'numeric' }, 'system').hourCycle, undefined);
  assert.equal(withClock({ hour: 'numeric' }, '12').hourCycle, 'h12');
  assert.equal(withClock({ timeStyle: 'short' }, '24').hourCycle, 'h23');
});

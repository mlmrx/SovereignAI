/**
 * `date_calc`: calendar arithmetic on plain dates. Asked "the lease renews on
 * 1 March and needs 60 days' notice, what is the last day to give notice?",
 * an 8B local model counted wrong. This counts.
 *
 * A date here is a calendar day (YYYY-MM-DD) with no time and no time zone,
 * in the proleptic Gregorian calendar, years 0001 to 9999. Arithmetic is done
 * on day numbers, so it does not depend on the machine's clock or zone and
 * daylight saving cannot move a result. The one exception is the word
 * "today", which has to come from somewhere: it is the calendar date on this
 * machine's clock, in this machine's time zone, at the moment of the call.
 *
 * What it does not know: weekends, public holidays, business days, "notice
 * must be received by" rules, or whether a contract counts the first or the
 * last day. It adds and counts days; the reading of a clause stays with the
 * person.
 */

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MAX_ADD_DAYS = 366_000; // about a thousand years
const MAX_ADD_MONTHS = 12_000;

export class DateError extends Error {}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year, month) {
  return month === 2 ? (isLeapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
}

// Days since 1970-01-01 for a Gregorian calendar date, and back again
// (integer arithmetic over 400-year eras; no Date object, so no time zone).
function toDayNumber({ year, month, day }) {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

function fromDayNumber(dayNumber) {
  const z = dayNumber + 719468;
  const era = Math.floor(z / 146097);
  const dayOfEra = z - era * 146097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365);
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shifted = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * shifted + 2) / 5) + 1;
  const month = shifted < 10 ? shifted + 3 : shifted - 9;
  return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

function inRange(date) {
  if (date.year < 1 || date.year > 9999) throw new DateError('the result falls outside the years 0001 to 9999');
  return date;
}

/** "2026-03-01" → { year, month, day }, or the machine's local date for "today". */
export function parseDate(text, now, field = 'date') {
  if (typeof text !== 'string') throw new DateError(`${field} must be text in the form YYYY-MM-DD`);
  const trimmed = text.trim();
  if (trimmed.toLowerCase() === 'today') {
    return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) throw new DateError(`${field} must be in the form YYYY-MM-DD (for example 2026-03-01) or the word "today"; got ${JSON.stringify(trimmed.slice(0, 40))}`);
  const [year, month, day] = match.slice(1).map(Number);
  if (year < 1) throw new DateError(`${field} has year 0000; years run from 0001 to 9999`);
  if (month < 1 || month > 12) throw new DateError(`${field} has month ${match[2]}; months run from 01 to 12`);
  if (day < 1 || day > daysInMonth(year, month)) {
    throw new DateError(`${field} ${trimmed} is not a real date: that month has ${daysInMonth(year, month)} days`);
  }
  return { year, month, day };
}

export function formatDate({ year, month, day }) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function weekday(date) {
  return DAY_NAMES[(((toDayNumber(date) + 4) % 7) + 7) % 7]; // 1970-01-01 was a Thursday
}

/**
 * Move by whole months, keeping the day of the month where the target month
 * has it and otherwise taking that month's last day (31 January + 1 month is
 * 28 or 29 February). This is a clamp, so it does not undo itself: 31 January
 * + 1 month - 1 month is 28 January.
 */
export function addMonths(date, months) {
  const index = date.year * 12 + (date.month - 1) + months;
  const year = Math.floor(index / 12);
  const month = index - year * 12 + 1;
  if (year < 1 || year > 9999) throw new DateError('the result falls outside the years 0001 to 9999');
  return { year, month, day: Math.min(date.day, daysInMonth(year, month)) };
}

export function addDays(date, days) {
  return inRange(fromDayNumber(toDayNumber(date) + days));
}

/** Days from `from` to `to`: positive when `to` is later, negative when it is earlier, 0 for the same day. */
export function daysBetween(from, to) {
  return toDayNumber(to) - toDayNumber(from);
}

function plural(count, word) {
  return `${count} ${word}${Math.abs(count) === 1 ? '' : 's'}`;
}

export const dateCalc = {
  name: 'date_calc',
  description:
    'Calendar arithmetic on dates written YYYY-MM-DD. Use it for every date question instead of counting yourself. ' +
    'Give "date" (or the word "today" for the current date on this machine) and either add_days / add_months to move it ' +
    '(negative numbers go back in time; months are applied first, then days), or "until" to count the days from "date" to another date ' +
    '(negative when "until" is earlier). With neither, it returns the date and its weekday. ' +
    'Adding months keeps the day of the month, except that a day the target month does not have becomes its last day: ' +
    '2027-01-31 plus 1 month is 2027-02-28. It counts calendar days only: no weekends, holidays or business-day rules.',
  parameters: {
    type: 'object',
    required: ['date'],
    properties: {
      date: { type: 'string', maxLength: 32, description: 'The starting date as YYYY-MM-DD, or "today"' },
      add_days: { type: 'integer', minimum: -MAX_ADD_DAYS, maximum: MAX_ADD_DAYS, description: 'Days to add; negative to subtract' },
      add_months: { type: 'integer', minimum: -MAX_ADD_MONTHS, maximum: MAX_ADD_MONTHS, description: 'Calendar months to add; negative to subtract' },
      until: { type: 'string', maxLength: 32, description: 'A second date as YYYY-MM-DD or "today": count the days from "date" to it' },
    },
  },
  run({ args, now }) {
    const start = parseDate(args.date, now);
    const months = args.add_months ?? 0;
    const days = args.add_days ?? 0;
    if (args.until !== undefined) {
      if (months !== 0 || days !== 0) {
        throw new DateError('give either "until" (to count the days between two dates) or add_days / add_months (to move a date), not both');
      }
      const end = parseDate(args.until, now, 'until');
      const span = daysBetween(start, end);
      return {
        result:
          `From ${formatDate(start)} (${weekday(start)}) to ${formatDate(end)} (${weekday(end)}): ${plural(span, 'day')}` +
          (span < 0 ? `. The second date is ${plural(-span, 'day')} before the first.` : '.'),
        summary: plural(span, 'day'),
      };
    }
    const moved = addDays(addMonths(start, months), days);
    const text = formatDate(moved);
    const steps = [months !== 0 ? plural(months, 'month') : null, days !== 0 ? plural(days, 'day') : null].filter(Boolean);
    return {
      result: steps.length
        ? `${formatDate(start)} (${weekday(start)}) moved by ${steps.join(' then ')} is ${text} (${weekday(moved)}).`
        : `${text} is a ${weekday(moved)}.`,
      summary: text,
    };
  },
};

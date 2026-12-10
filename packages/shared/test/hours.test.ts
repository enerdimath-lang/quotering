import { describe, expect, it } from 'vitest';
import {
  dateRangesOverlap,
  formatTimeOfDay,
  isOpenAt,
  isValidLocalDate,
  isValidTimeZone,
  localTimeIn,
  openStatusAt,
  parseTimeOfDay,
  weeklyHoursProblems,
  type HoursInterval,
  type Schedule,
  type Weekday,
} from '../src/index';

const at = (iso: string) => new Date(iso);
const span = (weekday: Weekday, opens: string, closes: string): HoursInterval => ({
  weekday,
  opens: parseTimeOfDay(opens) ?? -1,
  closes: parseTimeOfDay(closes) ?? -1,
});
/** Monday to Friday, nine to five. */
const weekdays9to5 = ([1, 2, 3, 4, 5] as const).map((day) => span(day, '09:00', '17:00'));
const schedule = (timeZone: string, intervals = weekdays9to5): Schedule => ({
  timeZone,
  intervals,
  holidays: [],
});

describe('time of day', () => {
  it('parses and formats', () => {
    expect(parseTimeOfDay('00:00')).toBe(0);
    expect(parseTimeOfDay('09:30')).toBe(570);
    expect(parseTimeOfDay('23:59')).toBe(1439);
    expect(parseTimeOfDay('24:00')).toBe(1440);
    expect(formatTimeOfDay(570)).toBe('09:30');
    expect(formatTimeOfDay(1440)).toBe('24:00');
  });

  it.each(['9:30', '24:01', '25:00', '12:60', '12.30', '', 'noon', '09:30:00'])(
    'rejects %j',
    (value) => {
      expect(parseTimeOfDay(value)).toBeNull();
    },
  );
});

describe('validation helpers', () => {
  it('recognises time zones', () => {
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });

  it('recognises real calendar dates only', () => {
    expect(isValidLocalDate('2028-02-29')).toBe(true);
    expect(isValidLocalDate('2027-02-29')).toBe(false);
    expect(isValidLocalDate('2027-13-01')).toBe(false);
    expect(isValidLocalDate('2027-1-1')).toBe(false);
    expect(isValidLocalDate('27-01-01')).toBe(false);
  });

  it('detects overlapping date ranges, inclusive of the shared day', () => {
    const range = (startDate: string, endDate: string) => ({ startDate, endDate });
    expect(
      dateRangesOverlap(range('2027-12-24', '2027-12-26'), range('2027-12-26', '2027-12-27')),
    ).toBe(true);
    expect(
      dateRangesOverlap(range('2027-12-24', '2027-12-25'), range('2027-12-26', '2027-12-27')),
    ).toBe(false);
    expect(
      dateRangesOverlap(range('2027-01-01', '2027-12-31'), range('2027-07-04', '2027-07-04')),
    ).toBe(true);
  });
});

describe('local time', () => {
  it('gives the local date and weekday, which can differ from UTC', () => {
    // Sunday evening in UTC is already Monday morning in Sydney.
    expect(localTimeIn('Australia/Sydney', at('2027-03-28T22:30:00Z'))).toEqual({
      date: '2027-03-29',
      weekday: 1,
      minutes: 9 * 60 + 30,
    });
    // Early Monday in UTC is still Sunday evening in Los Angeles.
    expect(localTimeIn('America/Los_Angeles', at('2027-06-07T03:00:00Z'))).toEqual({
      date: '2027-06-06',
      weekday: 0,
      minutes: 20 * 60,
    });
  });

  it('reports midnight as minute zero, not 24:00', () => {
    expect(localTimeIn('Europe/London', at('2027-01-15T00:00:00Z')).minutes).toBe(0);
  });
});

describe('open at an instant, across daylight-saving changes', () => {
  it('New York: the same UTC time is closed before the spring change and open after it', () => {
    const ny = schedule('America/New_York');
    // Monday 8 March 2027, EST (UTC-5): 13:30 UTC is 08:30.
    expect(isOpenAt(ny, at('2027-03-08T13:30:00Z'))).toBe(false);
    // Clocks go forward on Sunday 14 March. Monday 15 March, EDT (UTC-4): 13:30 UTC is 09:30.
    expect(isOpenAt(ny, at('2027-03-15T13:30:00Z'))).toBe(true);
  });

  it('New York: the same UTC time is closed before the autumn change and open after it', () => {
    const ny = schedule('America/New_York');
    // Monday 1 November 2027, EDT: 21:30 UTC is 17:30.
    expect(isOpenAt(ny, at('2027-11-01T21:30:00Z'))).toBe(false);
    // Clocks go back on Sunday 7 November. Monday 8 November, EST: 21:30 UTC is 16:30.
    expect(isOpenAt(ny, at('2027-11-08T21:30:00Z'))).toBe(true);
  });

  it('New York: handles the hour that does not exist and the hour that happens twice', () => {
    const springNight = schedule('America/New_York', [span(0, '01:00', '04:00')]);
    // Sunday 14 March 2027: 02:00 to 03:00 local is skipped.
    expect(isOpenAt(springNight, at('2027-03-14T06:30:00Z'))).toBe(true); // 01:30 EST
    expect(isOpenAt(springNight, at('2027-03-14T07:30:00Z'))).toBe(true); // 03:30 EDT
    expect(isOpenAt(springNight, at('2027-03-14T08:30:00Z'))).toBe(false); // 04:30 EDT

    const autumnNight = schedule('America/New_York', [span(0, '01:00', '02:00')]);
    // Sunday 7 November 2027: 01:30 local happens twice, an hour apart.
    expect(isOpenAt(autumnNight, at('2027-11-07T05:30:00Z'))).toBe(true); // 01:30 EDT
    expect(isOpenAt(autumnNight, at('2027-11-07T06:30:00Z'))).toBe(true); // 01:30 EST
    expect(isOpenAt(autumnNight, at('2027-11-07T07:30:00Z'))).toBe(false); // 02:30 EST
  });

  it('London: follows the change to and from British Summer Time', () => {
    const london = schedule('Europe/London');
    // Monday 22 March 2027, GMT: 08:30 UTC is 08:30.
    expect(isOpenAt(london, at('2027-03-22T08:30:00Z'))).toBe(false);
    // Clocks go forward on Sunday 28 March. Monday 29 March, BST: 08:30 UTC is 09:30.
    expect(isOpenAt(london, at('2027-03-29T08:30:00Z'))).toBe(true);
    // Clocks go back on Sunday 31 October. Monday 1 November, GMT: 16:30 UTC is 16:30.
    expect(isOpenAt(london, at('2027-10-25T16:30:00Z'))).toBe(false); // 17:30 BST
    expect(isOpenAt(london, at('2027-11-01T16:30:00Z'))).toBe(true);
  });

  it('Sydney: follows the southern-hemisphere change, where the local day differs from UTC', () => {
    const sydney = schedule('Australia/Sydney');
    // Monday 29 March 2027, AEDT (UTC+11): Sunday 22:30 UTC is Monday 09:30.
    expect(isOpenAt(sydney, at('2027-03-28T22:30:00Z'))).toBe(true);
    // Clocks go back on Sunday 4 April. AEST (UTC+10): Sunday 22:30 UTC is Monday 08:30.
    expect(isOpenAt(sydney, at('2027-04-04T22:30:00Z'))).toBe(false);
    expect(isOpenAt(sydney, at('2027-04-04T23:30:00Z'))).toBe(true);
    // Clocks go forward on Sunday 3 October. Monday 4 October, AEDT: Sunday 22:30 UTC is 09:30.
    expect(isOpenAt(sydney, at('2027-10-03T22:30:00Z'))).toBe(true);
  });

  it('Kolkata: a half-hour offset with no daylight saving', () => {
    const kolkata = schedule('Asia/Kolkata');
    // Monday 7 June 2027: 09:00 IST is 03:30 UTC.
    expect(isOpenAt(kolkata, at('2027-06-07T03:29:00Z'))).toBe(false);
    expect(isOpenAt(kolkata, at('2027-06-07T03:30:00Z'))).toBe(true);
    expect(isOpenAt(kolkata, at('2027-12-06T03:30:00Z'))).toBe(true);
  });
});

describe('opening rules', () => {
  const ny = schedule('America/New_York');

  it('is open from the opening minute up to, but not including, the closing minute', () => {
    expect(isOpenAt(ny, at('2027-06-07T12:59:00Z'))).toBe(false); // 08:59
    expect(isOpenAt(ny, at('2027-06-07T13:00:00Z'))).toBe(true); // 09:00
    expect(isOpenAt(ny, at('2027-06-07T20:59:00Z'))).toBe(true); // 16:59
    expect(isOpenAt(ny, at('2027-06-07T21:00:00Z'))).toBe(false); // 17:00
  });

  it('is closed on days with no hours', () => {
    expect(openStatusAt(ny, at('2027-06-06T16:00:00Z'))).toMatchObject({
      open: false,
      reason: 'closed',
    }); // Sunday noon
  });

  it('supports a lunch break and round-the-clock days', () => {
    const split = schedule('America/New_York', [
      span(1, '08:00', '12:00'),
      span(1, '13:00', '18:00'),
    ]);
    expect(isOpenAt(split, at('2027-06-07T16:30:00Z'))).toBe(false); // 12:30
    expect(isOpenAt(split, at('2027-06-07T17:30:00Z'))).toBe(true); // 13:30

    const always = schedule('America/New_York', [span(1, '00:00', '24:00')]);
    expect(isOpenAt(always, at('2027-06-07T04:00:00Z'))).toBe(true); // Monday 00:00
    expect(isOpenAt(always, at('2027-06-08T03:59:00Z'))).toBe(true); // Monday 23:59
    expect(isOpenAt(always, at('2027-06-08T04:00:00Z'))).toBe(false); // Tuesday 00:00
  });

  it('says so when hours were never set up', () => {
    expect(
      openStatusAt(schedule('America/New_York', []), at('2027-06-07T15:00:00Z')),
    ).toMatchObject({
      open: false,
      reason: 'not_configured',
    });
  });

  it('applies a holiday by local date, not UTC date', () => {
    const withHoliday: Schedule = {
      ...schedule('America/New_York', [...weekdays9to5, span(6, '09:00', '13:00')]),
      holidays: [{ startDate: '2027-12-25', endDate: '2027-12-25', hours: null }],
    };
    // Saturday 25 December 2027, 10:00 local: normally open on Saturdays, closed for the holiday.
    expect(openStatusAt(withHoliday, at('2027-12-25T15:00:00Z'))).toMatchObject({
      open: false,
      reason: 'holiday_closed',
    });
    // 04:30 UTC on the 25th is still 23:30 on Friday the 24th in New York.
    expect(openStatusAt(withHoliday, at('2027-12-25T04:30:00Z')).local.date).toBe('2027-12-24');
    // The following Saturday is back to normal.
    expect(isOpenAt(withHoliday, at('2028-01-01T15:00:00Z'))).toBe(true);
  });

  it('applies reduced holiday hours for every day of a period, replacing the weekly hours', () => {
    const reduced: Schedule = {
      ...ny,
      holidays: [
        {
          startDate: '2027-12-27',
          endDate: '2027-12-31',
          hours: { opens: parseTimeOfDay('10:00') ?? 0, closes: parseTimeOfDay('14:00') ?? 0 },
        },
      ],
    };
    // Tuesday 28 December, EST.
    expect(openStatusAt(reduced, at('2027-12-28T14:30:00Z'))).toMatchObject({
      open: false,
      reason: 'holiday_hours',
    }); // 09:30
    expect(isOpenAt(reduced, at('2027-12-28T15:30:00Z'))).toBe(true); // 10:30
    expect(isOpenAt(reduced, at('2027-12-28T19:30:00Z'))).toBe(false); // 14:30
    expect(isOpenAt(reduced, at('2028-01-03T19:30:00Z'))).toBe(true); // back to nine to five
  });
});

describe('weekly hours validation', () => {
  it('accepts a normal week, including back-to-back spans', () => {
    expect(weeklyHoursProblems(weekdays9to5)).toEqual([]);
    expect(weeklyHoursProblems([span(1, '08:00', '12:00'), span(1, '12:00', '18:00')])).toEqual([]);
  });

  it('rejects a span that closes before or when it opens', () => {
    expect(weeklyHoursProblems([span(2, '17:00', '09:00')])).toEqual([
      'Tuesday: closing time must be after opening time',
    ]);
    expect(weeklyHoursProblems([span(2, '09:00', '09:00')])).toHaveLength(1);
  });

  it('rejects overlapping spans on the same day but not on different days', () => {
    expect(weeklyHoursProblems([span(3, '09:00', '13:00'), span(3, '12:00', '17:00')])).toEqual([
      'Wednesday: hours overlap',
    ]);
    expect(weeklyHoursProblems([span(3, '09:00', '13:00'), span(4, '12:00', '17:00')])).toEqual([]);
  });

  it('rejects times outside the day', () => {
    expect(weeklyHoursProblems([{ weekday: 1, opens: -1, closes: 600 }])).toHaveLength(1);
    expect(weeklyHoursProblems([{ weekday: 1, opens: 600, closes: 1500 }])).toHaveLength(1);
  });
});

import { describe, expect, it } from 'vitest';
import {
  addDays,
  availableSlots,
  isFree,
  schedulingSettingsSchema,
  withinOpeningHours,
  zonedInstant,
  type Schedule,
  type SlotQuery,
} from '../src/index';

const iso = (date: Date | null) => date?.toISOString() ?? null;
const weekdays = (opens: number, closes: number) =>
  ([1, 2, 3, 4, 5] as const).map((weekday) => ({ weekday, opens, closes }));
const newYork: Schedule = {
  timeZone: 'America/New_York',
  intervals: weekdays(9 * 60, 17 * 60),
  holidays: [],
};

describe('zonedInstant', () => {
  it('uses the offset in force on that date', () => {
    expect(iso(zonedInstant('America/New_York', '2027-03-12', 9 * 60))).toBe(
      '2027-03-12T14:00:00.000Z',
    );
    expect(iso(zonedInstant('America/New_York', '2027-03-15', 9 * 60))).toBe(
      '2027-03-15T13:00:00.000Z',
    );
    expect(iso(zonedInstant('Europe/London', '2027-07-01', 0))).toBe('2027-06-30T23:00:00.000Z');
    expect(iso(zonedInstant('Asia/Kolkata', '2027-01-01', 10 * 60))).toBe(
      '2027-01-01T04:30:00.000Z',
    );
    expect(iso(zonedInstant('UTC', '2027-01-01', 0))).toBe('2027-01-01T00:00:00.000Z');
  });

  it('has no instant for the hour skipped when clocks go forward', () => {
    // 14 March 2027, New York: 02:00 to 03:00 does not happen.
    expect(zonedInstant('America/New_York', '2027-03-14', 2 * 60 + 30)).toBeNull();
    expect(iso(zonedInstant('America/New_York', '2027-03-14', 60 + 59))).toBe(
      '2027-03-14T06:59:00.000Z',
    );
    expect(iso(zonedInstant('America/New_York', '2027-03-14', 3 * 60))).toBe(
      '2027-03-14T07:00:00.000Z',
    );
  });

  it('takes the first of two when clocks go back', () => {
    // 7 November 2027, New York: 01:30 happens at 05:30 UTC and again at 06:30 UTC.
    expect(iso(zonedInstant('America/New_York', '2027-11-07', 90))).toBe(
      '2027-11-07T05:30:00.000Z',
    );
    expect(iso(zonedInstant('America/New_York', '2027-11-07', 2 * 60))).toBe(
      '2027-11-07T07:00:00.000Z',
    );
  });

  it('steps dates across month and year ends', () => {
    expect(addDays('2027-12-31', 1)).toBe('2028-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
  });
});

describe('availableSlots', () => {
  const query = (overrides: Partial<SlotQuery> = {}): SlotQuery => ({
    schedule: newYork,
    fromDate: '2027-03-15',
    toDate: '2027-03-15',
    durationMinutes: 60,
    slotMinutes: 60,
    bufferMinutes: 0,
    earliest: new Date('2027-03-01T00:00:00Z'),
    latest: new Date('2027-12-31T00:00:00Z'),
    technicians: [{ id: 'a', busy: [] }],
    ...overrides,
  });
  const hours = (slots: ReturnType<typeof availableSlots>) =>
    slots.map((slot) => slot.startsAt.toISOString().slice(11, 16));

  it('fills opening hours and never runs past closing', () => {
    expect(hours(availableSlots(query()))).toEqual([
      '13:00',
      '14:00',
      '15:00',
      '16:00',
      '17:00',
      '18:00',
      '19:00',
      '20:00',
    ]);
    expect(hours(availableSlots(query({ durationMinutes: 480 })))).toEqual(['13:00']);
    expect(availableSlots(query({ durationMinutes: 481 }))).toEqual([]);
  });

  it('serves a customer in another zone the same instants', () => {
    // The business is in New York; the instants are absolute, whatever clock the customer reads.
    const [first] = availableSlots(query());
    const inTokyo = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Tokyo',
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
    }).format(first!.startsAt);
    expect(inTokyo).toBe('15, 22:00');
  });

  it('skips closed days, holidays and reduced holiday hours', () => {
    const schedule: Schedule = {
      ...newYork,
      holidays: [
        { startDate: '2027-03-16', endDate: '2027-03-16', hours: null },
        { startDate: '2027-03-17', endDate: '2027-03-17', hours: { opens: 600, closes: 720 } },
      ],
    };
    const slots = availableSlots(query({ schedule, fromDate: '2027-03-13', toDate: '2027-03-17' }));
    const days = [...new Set(slots.map((slot) => slot.startsAt.toISOString().slice(0, 10)))];
    expect(days).toEqual(['2027-03-15', '2027-03-17']);
    expect(
      hours(slots.filter((slot) => slot.startsAt.toISOString().startsWith('2027-03-17'))),
    ).toEqual(['14:00', '15:00']);
  });

  it('names who is free and drops times nobody can do', () => {
    const at = (from: string, to: string) => ({
      startsAt: new Date(`2027-03-15T${from}:00Z`),
      endsAt: new Date(`2027-03-15T${to}:00Z`),
    });
    const slots = availableSlots(
      query({
        bufferMinutes: 30,
        technicians: [
          { id: 'a', busy: [at('13:00', '15:00')] },
          { id: 'b', busy: [at('13:00', '14:00'), at('19:00', '21:00')] },
        ],
      }),
    );
    // 13:00 is taken for both; 14:00 is inside b's buffer and a's visit.
    expect(slots.map((slot) => [hours([slot])[0], slot.technicianIds])).toEqual([
      ['15:00', ['b']],
      ['16:00', ['a', 'b']],
      ['17:00', ['a', 'b']],
      ['18:00', ['a']],
      ['19:00', ['a']],
      ['20:00', ['a']],
    ]);
    expect(availableSlots(query({ technicians: [] }))).toEqual([]);
  });

  it('respects notice and how far ahead bookings are taken', () => {
    const slots = availableSlots(
      query({
        earliest: new Date('2027-03-15T15:30:00Z'),
        latest: new Date('2027-03-15T18:00:00Z'),
      }),
    );
    expect(hours(slots)).toEqual(['16:00', '17:00', '18:00']);
  });

  it('keeps a visit its real length on the night clocks change', () => {
    const always: Schedule = {
      timeZone: 'America/New_York',
      intervals: [{ weekday: 0, opens: 0, closes: 360 }],
      holidays: [],
    };
    const slots = availableSlots(
      query({ schedule: always, fromDate: '2027-03-14', toDate: '2027-03-14' }),
    );
    // 00:00, 01:00, then 03:00, 04:00 and 05:00 local. 02:00 does not exist.
    expect(hours(slots)).toEqual(['05:00', '06:00', '07:00', '08:00', '09:00']);
    expect(
      slots.every((slot) => slot.endsAt.getTime() - slot.startsAt.getTime() === 3_600_000),
    ).toBe(true);
  });
});

describe('rules', () => {
  it('checks a visit against opening hours on the business clock', () => {
    const span = (from: string, to: string) => [new Date(from), new Date(to)] as const;
    expect(
      withinOpeningHours(newYork, ...span('2027-03-15T13:00:00Z', '2027-03-15T14:00:00Z')),
    ).toBe(true);
    expect(
      withinOpeningHours(newYork, ...span('2027-03-15T20:30:00Z', '2027-03-15T21:30:00Z')),
    ).toBe(false);
    expect(
      withinOpeningHours(newYork, ...span('2027-03-15T12:30:00Z', '2027-03-15T13:30:00Z')),
    ).toBe(false);
    expect(
      withinOpeningHours(newYork, ...span('2027-03-13T14:00:00Z', '2027-03-13T15:00:00Z')),
    ).toBe(false);
  });

  it('treats touching visits as free and buffered ones as not', () => {
    const busy = [
      { startsAt: new Date('2027-03-15T13:00:00Z'), endsAt: new Date('2027-03-15T14:00:00Z') },
    ];
    const next = {
      startsAt: new Date('2027-03-15T14:00:00Z'),
      endsAt: new Date('2027-03-15T15:00:00Z'),
    };
    expect(isFree(busy, next, 0)).toBe(true);
    expect(isFree(busy, next, 15)).toBe(false);
  });

  it('fills in defaults and refuses odd settings', () => {
    expect(schedulingSettingsSchema.parse({})).toMatchObject({
      slotMinutes: 30,
      outOfPolicy: 'approval',
    });
    expect(schedulingSettingsSchema.safeParse({ slotMinutes: 45 }).success).toBe(false);
    expect(schedulingSettingsSchema.safeParse({ maxDaysAhead: 0 }).success).toBe(false);
  });
});

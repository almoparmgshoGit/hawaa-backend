/** Saudi Arabia is UTC+3 all year (no DST), so a fixed offset is exact. */
const OFFSET_MS = 3 * 60 * 60 * 1000;

/** "YYYY-MM-DD" + "HH:mm" in Riyadh time → UTC instant. */
export function riyadhToUtc(date: string, slot: string) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = slot.split(':').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d, hh, mm) - OFFSET_MS);
  // Rejects impossible dates like 2026-02-31 (Date.UTC would silently roll over).
  const back = utcToRiyadh(utc);
  if (back.date !== date || back.slot !== slot) throw new RangeError('invalid date');
  return utc;
}

export function utcToRiyadh(instant: Date) {
  const local = new Date(instant.getTime() + OFFSET_MS);
  const iso = local.toISOString();
  return { date: iso.slice(0, 10), slot: iso.slice(11, 16), weekday: local.getUTCDay() };
}

export const addHours = (d: Date, h: number) => new Date(d.getTime() + h * 3_600_000);
export const addMinutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

/** Hour slots covered by [startsAt, startsAt + minutes). */
export function coveredHours(startsAt: Date, minutes: number) {
  return Array.from({ length: Math.ceil(minutes / 60) }, (_, i) => addHours(startsAt, i));
}

/**
 * Travel time after every booking: experts go to the customer's home, so the hour(s) right after a service are
 * held too — the next customer can't be booked until the expert has had time to get there.
 */
export const TRAVEL_BUFFER_HOURS = 1;

/** Hours held for travel after a service starting at `startsAt` lasting `minutes`. */
export function travelHours(startsAt: Date, minutes: number) {
  const serviceHours = Math.ceil(minutes / 60);
  return Array.from({ length: TRAVEL_BUFFER_HOURS }, (_, i) => addHours(startsAt, serviceHours + i));
}

/** An expert's day off / hours off (ExpertTimeOff). from/to null = the whole day; `toSlot` is exclusive. */
export type TimeOff = { date: string; fromSlot: string | null; toSlot: string | null };

/** Is the hour starting at `slot` ("HH:00") on `date` inside one of her time-offs? ("HH:00" strings compare in order.) */
export const inTimeOff = (offs: TimeOff[], date: string, slot: string) =>
  offs.some((o) => o.date === date && (o.fromSlot === null || o.toSlot === null || (slot >= o.fromSlot && slot < o.toSlot)));

export const sar =(halalas: number) => halalas / 100;

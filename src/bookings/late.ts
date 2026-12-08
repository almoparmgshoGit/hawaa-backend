import { addHours, addMinutes } from '../common/time.js';

/**
 * Expert running late (تأخر الخبيرة — user rule, 2026-11-25): the appointment time came and the expert hasn't
 * tapped «أنا في الطريق». The customer is alerted and offered: wait (لا مشكلة), contact the expert, change the time
 * (allowed even inside the usual 24h limit) or file a complaint.
 *
 * "The time" = the appointment, or the later arrival time she was already told (etaAt from the expert's previous
 * visit) — she isn't told "late" before the time she was promised.
 */
export const EXPERT_LATE_GRACE_MINUTES = 5;
/** Late alerts are only sent this long after the appointment (an API restart must not send stale alerts). */
export const EXPERT_LATE_ALERT_WINDOW_HOURS = 6;

type LateInput = {
  status: string;
  startsAt: Date;
  departedAt: Date | null;
  etaAt: Date | null;
  bookingStatus: string;
};

/** When the expert became late on this service, or null when she isn't (yet). */
export function lateSince(i: LateInput, now = new Date()): Date | null {
  if (i.status !== 'ACTIVE' || i.departedAt) return null;
  if (i.bookingStatus !== 'UPCOMING' && i.bookingStatus !== 'IN_PROGRESS') return null;
  const promised = i.etaAt && i.etaAt > i.startsAt ? i.etaAt : i.startsAt;
  const since = addMinutes(promised, EXPERT_LATE_GRACE_MINUTES);
  return since <= now ? since : null;
}

/** Window for the ticker's query: services whose appointment passed within the alert window. */
export const lateAlertRange = (now = new Date()) => ({
  startsFrom: addHours(now, -EXPERT_LATE_ALERT_WINDOW_HOURS),
  dueBy: addMinutes(now, -EXPERT_LATE_GRACE_MINUTES),
});

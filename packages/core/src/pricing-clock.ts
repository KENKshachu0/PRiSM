import { formatLocalDate, parseLocalDateTime } from "./pricing-time";
import { PrismDomainError } from "./errors";
import { formatOffsetTimestamp, timestampDisplayParts } from "./api-time";
type ClockRule = {
  timeRange?: { start: string; end: string };
  weekdays?: readonly number[];
  specificDates?: readonly string[];
};

/**
 * When a shop's day turns over, on its own clock: where a new all-day rule starts, and so when its daily cap starts again.
 * Late enough that a night out is one day, as in games that reset at four.
 */
export const BUSINESS_DAY_START = "04:00";

/** A whole business day of a shop in that zone, as the UTC clock range a rule keeps. */
export function allDayInUtc(timeZone: string, now = new Date()): { start: string; end: string } {
  const local = { timeRange: { start: BUSINESS_DAY_START, end: BUSINESS_DAY_START } };
  return convertPricingRuleClock(local, timeZone, "UTC", formatLocalDate(now, timeZone)).timeRange;
}

/** Boundary conversion only: persisted schedules and billing use UTC. */
export function convertPricingRuleClock<T extends ClockRule>(
  rule: T, fromTimeZone: string, toTimeZone: string, referenceDate: string,
): T {
  if (!rule.timeRange || fromTimeZone === toTimeZone) return { ...rule };
  const parts = (at: Date) => {
    const fields = timestampDisplayParts(formatOffsetTimestamp(at.toISOString(), toTimeZone))!;
    return { date: fields.date, clock: fields.time };
  };
  const anchorDate = rule.specificDates?.[0] ?? referenceDate;
  const start = parts(parseLocalDateTime(anchorDate, rule.timeRange.start, fromTimeZone));
  const endDate = rule.timeRange.start >= rule.timeRange.end ? addDays(anchorDate, 1) : anchorDate;
  const end = rule.timeRange.start === rule.timeRange.end ? start : parts(parseLocalDateTime(endDate, rule.timeRange.end, fromTimeZone));
  for (const date of rule.specificDates ?? []) {
    const datedStart = parts(parseLocalDateTime(date, rule.timeRange.start, fromTimeZone));
    const datedEnd = rule.timeRange.start === rule.timeRange.end ? datedStart : parts(parseLocalDateTime(rule.timeRange.start >= rule.timeRange.end ? addDays(date, 1) : date, rule.timeRange.end, fromTimeZone));
    if (datedStart.clock !== start.clock || datedEnd.clock !== end.clock) {
      throw new PrismDomainError("Dates with different UTC offsets require separate pricing rules.", "PRICING_DATES_REQUIRE_SEPARATE_UTC_RULES");
    }
  }
  const dayShift = Math.round((Date.parse(`${start.date}T00:00:00Z`) - Date.parse(`${anchorDate}T00:00:00Z`)) / 86_400_000);
  return {
    ...rule,
    timeRange: { start: start.clock, end: end.clock },
    ...(rule.weekdays ? { weekdays: rule.weekdays.map(day => (day + dayShift + 7) % 7) } : {}),
    ...(rule.specificDates ? { specificDates: rule.specificDates.map(date =>
      parts(parseLocalDateTime(date, rule.timeRange!.start, fromTimeZone)).date) } : {}),
  };
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

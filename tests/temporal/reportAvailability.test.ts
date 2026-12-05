import { expect, it } from 'vitest';
import { reportAvailabilityWindow } from '../../src/policy/reportAvailability.js';

it('keeps the obligation open without confirmed final task closure, including Run changes', () => {
  expect(reportAvailabilityWindow(null, Date.UTC(2040, 0))).toEqual({
    requiredThroughMs: null,
    required: true,
  });
});

it('counts elapsed days from final closure, including the exact endpoint across a leap day', () => {
  const closed = Date.parse('2028-02-10T13:34:56.789Z');
  const end = Date.parse('2028-03-11T13:34:56.789Z');
  for (const now of [closed, end - 86_400_000, end - 1, end])
    expect(reportAvailabilityWindow(closed, now)).toEqual({
      requiredThroughMs: end,
      required: true,
    });
  expect(reportAvailabilityWindow(closed, end + 1)).toEqual({
    requiredThroughMs: end,
    required: false,
  });
});

it('rejects invalid or imprecise times instead of shortening the obligation', () => {
  for (const invalid of [NaN, Infinity, -1, 1.5])
    expect(() => reportAvailabilityWindow(null, invalid)).toThrow('report-availability-time');
  for (const invalid of [NaN, -1, 1.5, Number.MAX_SAFE_INTEGER])
    expect(() => reportAvailabilityWindow(invalid, Number.MAX_SAFE_INTEGER)).toThrow(
      'report-availability-time',
    );
});

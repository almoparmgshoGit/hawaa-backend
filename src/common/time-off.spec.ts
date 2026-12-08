import { describe, expect, it } from 'vitest';

import { inTimeOff } from './time.js';

describe('inTimeOff', () => {
  const offs = [
    { date: '2026-12-05', fromSlot: null, toSlot: null },
    { date: '2026-12-06', fromSlot: '14:00', toSlot: '18:00' },
  ];

  it('blocks every hour of a whole day off', () => {
    expect(inTimeOff(offs, '2026-12-05', '09:00')).toBe(true);
    expect(inTimeOff(offs, '2026-12-05', '22:00')).toBe(true);
  });

  it('blocks only [from, to) of an hour range', () => {
    expect(inTimeOff(offs, '2026-12-06', '13:00')).toBe(false);
    expect(inTimeOff(offs, '2026-12-06', '14:00')).toBe(true);
    expect(inTimeOff(offs, '2026-12-06', '17:00')).toBe(true);
    expect(inTimeOff(offs, '2026-12-06', '18:00')).toBe(false);
  });

  it('leaves other dates alone', () => {
    expect(inTimeOff(offs, '2026-12-07', '15:00')).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';

import { exemptionEnd, serviceNet } from './exemptions.js';

describe('exemptionEnd', () => {
  const start = new Date('2026-01-31T10:00:00Z');
  it('adds days', () => expect(exemptionEnd(start, 'DAYS', 10)?.toISOString()).toBe('2026-02-10T10:00:00.000Z'));
  it('adds calendar months, clamped to the month end', () => expect(exemptionEnd(start, 'MONTHS', 1)?.toISOString()).toBe('2026-02-28T10:00:00.000Z'));
  it('has no end for N orders', () => expect(exemptionEnd(start, 'ORDERS', 5)).toBeNull());
});

describe('serviceNet (her balance for one service)', () => {
  // 500 SAR service, 15% platform commission, 10% deposit.
  const deposit = { depositBaseHalalas: 5_000, subtotalHalalas: 50_000, commissionPct: 15 };
  const full = { depositBaseHalalas: 50_000, subtotalHalalas: 50_000, commissionPct: 15 };

  it('deposit + commission → debt of the difference', () => expect(serviceNet(deposit, { priceHalalas: 50_000, commissionPct: 15 }).net).toBe(-2_500));
  it('deposit + exempt → the whole deposit', () => expect(serviceNet(deposit, { priceHalalas: 50_000, commissionPct: 0 }).net).toBe(5_000));
  it('full + commission → price minus commission', () => expect(serviceNet(full, { priceHalalas: 50_000, commissionPct: 15 }).net).toBe(42_500));
  it('full + exempt → the whole price', () => expect(serviceNet(full, { priceHalalas: 50_000, commissionPct: 0 }).net).toBe(50_000));
  it('older rows use the booking rate', () => expect(serviceNet(full, { priceHalalas: 50_000, commissionPct: null }).commission).toBe(7_500));
});

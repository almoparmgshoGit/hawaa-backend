import { describe, expect, it, vi } from 'vitest';

import { collectFines } from './penalties.js';

type Fine = {
  id: string;
  amountHalalas: number;
  collectedHalalas: number;
  fineMethod: 'NEXT_BOOKING' | 'PERCENT' | 'FIXED';
  finePercent: number | null;
  fineFixedHalalas: number | null;
  status?: string;
};

/** Minimal in-memory stand-in for the transaction client parts collectFines uses. */
function fakeTx(fines: Fine[]) {
  const txns: { amountHalalas: number; refId: string }[] = [];
  const tx = {
    expertPenalty: {
      findMany: vi.fn(async () => fines.filter((f) => (f.status ?? 'ACTIVE') === 'ACTIVE').map((f) => ({ ...f }))),
      updateMany: vi.fn(async ({ where, data }: { where: { id: string; collectedHalalas: number }; data: { collectedHalalas: { increment: number }; status?: string } }) => {
        const f = fines.find((x) => x.id === where.id && x.collectedHalalas === where.collectedHalalas);
        if (!f) return { count: 0 };
        f.collectedHalalas += data.collectedHalalas.increment;
        if (data.status) f.status = data.status;
        return { count: 1 };
      }),
    },
    walletTxn: { create: vi.fn(async ({ data }: { data: { amountHalalas: number; refId: string } }) => void txns.push(data)) },
  };
  return { tx: tx as never, txns };
}

const fine = (id: string, amount: number, method: Fine['fineMethod'], extra: Partial<Fine> = {}): Fine => ({
  id,
  amountHalalas: amount,
  collectedHalalas: 0,
  fineMethod: method,
  finePercent: null,
  fineFixedHalalas: null,
  ...extra,
});

describe('collectFines', () => {
  it('NEXT_BOOKING takes the whole earning, then the rest from the next booking', async () => {
    const fines = [fine('f1', 15_000, 'NEXT_BOOKING')];
    const { tx, txns } = fakeTx(fines);
    expect(await collectFines(tx, 'e', 'i1', 10_000, 'HW-1')).toBe(10_000);
    expect(fines[0].status).toBeUndefined();
    expect(await collectFines(tx, 'e', 'i2', 10_000, 'HW-2')).toBe(5_000);
    expect(fines[0].status).toBe('SETTLED');
    expect(txns.map((t) => t.amountHalalas)).toEqual([-10_000, -5_000]);
    expect(txns[0].refId).toBe('f1:i1');
  });

  it('PERCENT takes that share of each earning until paid', async () => {
    const fines = [fine('f1', 3_000, 'PERCENT', { finePercent: 20 })];
    const { tx } = fakeTx(fines);
    expect(await collectFines(tx, 'e', 'i1', 10_000, 'HW-1')).toBe(2_000);
    expect(await collectFines(tx, 'e', 'i2', 10_000, 'HW-2')).toBe(1_000);
    expect(fines[0].status).toBe('SETTLED');
  });

  it('FIXED takes the fixed amount, never more than the earning', async () => {
    const fines = [fine('f1', 10_000, 'FIXED', { fineFixedHalalas: 4_000 })];
    const { tx } = fakeTx(fines);
    expect(await collectFines(tx, 'e', 'i1', 3_000, 'HW-1')).toBe(3_000);
    expect(await collectFines(tx, 'e', 'i2', 9_000, 'HW-2')).toBe(4_000);
    expect(fines[0].collectedHalalas).toBe(7_000);
  });

  it('several fines share one earning, oldest first, and never exceed it', async () => {
    const fines = [fine('f1', 2_000, 'FIXED', { fineFixedHalalas: 2_000 }), fine('f2', 50_000, 'NEXT_BOOKING')];
    const { tx } = fakeTx(fines);
    expect(await collectFines(tx, 'e', 'i1', 5_000, 'HW-1')).toBe(5_000);
    expect(fines[0].status).toBe('SETTLED');
    expect(fines[1].collectedHalalas).toBe(3_000);
  });

  it('nothing open → nothing taken', async () => {
    const { tx, txns } = fakeTx([]);
    expect(await collectFines(tx, 'e', 'i1', 5_000, 'HW-1')).toBe(0);
    expect(txns).toHaveLength(0);
  });
});

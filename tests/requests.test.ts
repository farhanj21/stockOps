import { describe, expect, it } from 'vitest';
import { requestPeriods, requestsByDay, requestsByMonth, requestsIn, requestTotals } from '@/lib/requests';
import type { PurchaseOrder } from '@/lib/types';

const price = (ing: string) => ({ sugar: 2, bags: 6 })[ing] ?? 0;
const got = (qty: number, date: string) => ({ qty, date, by: 'W', note: '' });

const POS: PurchaseOrder[] = [
  // Raised 1 Nov, both items received in full on 3 Nov → closed 3 Nov.
  {
    id: 'PR-1',
    date: '2026-11-01',
    status: 'Received',
    received: '2026-11-03',
    by: 'A',
    lines: [
      { ing: 'sugar', packs: 4, qty: 100, done: true, received: got(100, '2026-11-03') },
      { ing: 'bags', packs: 1, qty: 1000, done: true, received: got(1000, '2026-11-03') },
    ],
  },
  // Raised 3 Nov, sugar arrived short the same day, bags still to come.
  {
    id: 'PR-2',
    date: '2026-11-03',
    status: 'Open',
    by: 'A',
    lines: [
      { ing: 'sugar', packs: 2, qty: 50, done: true, received: got(40, '2026-11-03') },
      { ing: 'bags', packs: 1, qty: 1000 },
    ],
  },
  // Raised in October, received in November: counts as raised in Oct, received/closed in Nov.
  { id: 'PR-0', date: '2026-10-30', status: 'Received', received: '2026-11-01', by: 'A', lines: [{ ing: 'sugar', packs: 1, qty: 25, done: true, received: got(25, '2026-11-01') }] },
];

describe('purchase request summaries', () => {
  it('a day counts what was raised, received and closed on it', () => {
    const t = requestTotals(POS, '2026-11-03', price);
    expect(t).toMatchObject({ raised: 1, itemsRaised: 2, valueRaised: 50 * 2 + 1000 * 6, itemsReceived: 3, shortItems: 1, closed: 1, open: 1, partly: 1, itemsPending: 1 });
    expect(t.valueReceived).toBe(100 * 2 + 1000 * 6 + 40 * 2);
  });

  it('a month includes requests raised earlier but received in it', () => {
    const nov = requestTotals(POS, '2026-11', price);
    expect(nov).toMatchObject({ raised: 2, itemsReceived: 4, closed: 2, open: 1 });
    expect(requestTotals(POS, '2026-10', price)).toMatchObject({ raised: 1, itemsReceived: 0, closed: 0, open: 0 });
  });

  it('day-by-day rows only cover days with activity; month-by-month always has twelve', () => {
    expect(requestsByDay(POS, '2026-11', price).map((r) => r.day)).toEqual(['2026-11-01', '2026-11-03']);
    const year = requestsByMonth(POS, '2026', price);
    expect(year).toHaveLength(12);
    expect(year[10]).toMatchObject({ month: '2026-11', raised: 2 });
  });

  it('each part delivery counts in its own period; short only once the item is force closed', () => {
    const r = (qty: number, date: string) => ({ ...got(qty, date), grn: 'G' });
    const line = { ing: 'sugar', packs: 4, qty: 100, received: got(70, '2026-12-02'), receipts: [r(30, '2026-11-20'), r(40, '2026-12-02')], done: false };
    const po: PurchaseOrder = { id: 'PR-3', date: '2026-11-10', status: 'Open', by: 'A', lines: [line] };
    expect(requestTotals([po], '2026-11', price)).toMatchObject({ itemsReceived: 1, valueReceived: 60, shortItems: 0, open: 1, partly: 1, itemsPending: 1 });
    expect(requestTotals([po], '2026-12', price)).toMatchObject({ itemsReceived: 1, valueReceived: 80, shortItems: 0 });
    const closed: PurchaseOrder = { ...po, status: 'Received', received: '2026-12-05', lines: [{ ...line, done: true, forceClosed: { date: '2026-12-05', by: 'A', note: '' } }] };
    expect(requestTotals([closed], '2026-12', price)).toMatchObject({ shortItems: 1, closed: 1 });
    expect(requestsIn([closed], '2026-11-20')).toHaveLength(1);
  });

  it('lists the requests involved in a period and the periods with activity', () => {
    expect(requestsIn(POS, '2026-11-01').map((p) => p.id)).toEqual(['PR-1', 'PR-0']);
    expect(requestPeriods(POS)).toEqual({ days: ['2026-11-03', '2026-11-01', '2026-10-30'], months: ['2026-11', '2026-10'], years: ['2026'] });
  });
});

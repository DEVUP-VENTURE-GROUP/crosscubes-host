const api = { transactions: jest.fn() };
jest.mock('../infrastructure/wheelbase-api.client', () => {
  const actual = jest.requireActual('../infrastructure/wheelbase-api.client');
  return { ...actual, wheelbaseApi: api, wheelbaseApiConfigured: () => true };
});

import { WheelbaseApiError } from '../infrastructure/wheelbase-api.client';
import { wheelbaseLedgerService } from './wheelbase-ledger.service';

const money = (value: number) => ({ value, currency: 'USD', display: '' });

describe('money ledger', () => {
  beforeEach(() => api.transactions.mockReset());

  it('lists money movements and totals settled ones by category, with fees', async () => {
    api.transactions.mockResolvedValue([
      { id: 1, category: 'charge', type: 'booking_charge', display_type: 'Booking Charge', status: 'completed', amount: money(22055), fees: { cc_fee: money(640) }, method: { kind: 'card', brand: 'discover' }, dates: { charged: '2026-04-24' }, booking: { id: 12717617 } },
      { id: 2, category: 'payout', type: 'payout', display_type: 'Payout', status: 'completed', amount: money(11349), dates: { created: '2026-04-28T10:00:00Z' }, booking: { id: 12717617 } },
      { id: 3, category: 'charge', type: 'reservation_charge', display_type: 'Reservation Charge', status: 'failed', amount: money(500), dates: { created: '2026-04-29T10:00:00Z' } },
    ]);
    const l = await wheelbaseLedgerService.ledger('2026-04-01', '2026-04-30');
    expect(l.totals).toEqual({ charge: 22055, payout: 11349 });
    expect(l.feesCents).toBe(640);
    expect(l.lines[0]).toMatchObject({ date: '2026-04-24', bookingId: '12717617', type: 'Booking Charge', method: 'discover card' });
  });

  it('refuses a bad range and explains a key without Reports', async () => {
    await expect(wheelbaseLedgerService.ledger('2026-05-01', '2026-04-01')).rejects.toThrow('valid date range');
    api.transactions.mockRejectedValue(new WheelbaseApiError(403, 'missing scope'));
    await expect(wheelbaseLedgerService.ledger('2026-04-01', '2026-04-30')).rejects.toMatchObject({ code: 'WHEELBASE_KEY_SCOPE' });
  });
});

import { ConflictError, ValidationError } from '../../../core/errors/app-error';
import { wheelbaseApi, wheelbaseApiConfigured, WheelbaseApiError, type Money } from '../infrastructure/wheelbase-api.client';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const cents = (m?: Money | null) => (m && Number.isFinite(m.value) ? Math.round(m.value) : 0);

/** HQ's view of every money movement on the Wheelbase account: charges, refunds, payouts and fees. */
export const wheelbaseLedgerService = {
  async ledger(from: string, to: string) {
    if (!wheelbaseApiConfigured()) throw new ConflictError('The Wheelbase API is not set up on the server.', 'WHEELBASE_API_OFF');
    if (!DAY.test(from) || !DAY.test(to) || to < from) throw new ValidationError('Choose a valid date range.');
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 370) throw new ValidationError('The ledger covers at most a year at a time.');
    let rows: Awaited<ReturnType<typeof wheelbaseApi.transactions>>;
    try {
      rows = await wheelbaseApi.transactions(from, to);
    } catch (err) {
      if (err instanceof WheelbaseApiError && err.status === 403) throw new ConflictError('The ledger needs the Wheelbase key with the Reports permission on the server.', 'WHEELBASE_KEY_SCOPE');
      throw err;
    }
    const lines = rows.map((t) => ({
      id: t.id,
      date: (t.dates?.charged || t.dates?.created || '').slice(0, 10),
      bookingId: t.booking?.id ? String(t.booking.id) : null,
      category: t.category,
      type: t.display_type || t.type,
      status: t.status,
      amountCents: cents(t.amount),
      refundedCents: cents(t.refunded),
      feesCents: Object.values(t.fees ?? {}).reduce((sum, m) => sum + cents(m), 0),
      method: t.method?.kind ? [t.method.brand, t.method.kind].filter(Boolean).join(' ') : '',
      depositedAt: t.dates?.deposited_at ?? null,
    }));
    const totals: Record<string, number> = {};
    for (const l of lines) if (/complete|paid|deposited|succeed/i.test(l.status)) totals[l.category] = (totals[l.category] ?? 0) + l.amountCents;
    const fees = lines.reduce((sum, l) => sum + l.feesCents, 0);
    return { from, to, lines, totals, feesCents: fees, capped: rows.length >= 1000 };
  },
};

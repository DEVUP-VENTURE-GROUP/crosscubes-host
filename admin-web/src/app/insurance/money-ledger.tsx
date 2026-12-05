'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { DataTable, type Column } from '@/features/admin/components/data-table';
import { adminApi, type WheelbaseLedger } from '@/features/admin/api';
import { ApiError } from '@/lib/api/types';

type Line = WheelbaseLedger['lines'][number] & { _id: string };
const usd = (c: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(c / 100);
const monthBounds = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return { from: `${ym}-01`, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) };
};
const TONE: Record<string, 'success' | 'warning' | 'muted' | 'default'> = { charge: 'success', payout: 'default', refund: 'warning', fee: 'muted' };

/** Every charge, refund, payout and fee on the Wheelbase account for one month. */
export function MoneyLedger() {
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const { from, to } = monthBounds(month);
  const q = useQuery({ queryKey: ['wheelbase-ledger', from, to], queryFn: () => adminApi.wheelbaseLedger(from, to), retry: false });
  const columns: Column<Line>[] = [
    { header: 'Date', cell: (l) => l.date, sortValue: (l) => l.date },
    { header: 'Type', cell: (l) => <Badge tone={TONE[l.category] ?? 'default'}>{l.type}</Badge> },
    { header: 'Booking', cell: (l) => (l.bookingId ? `#${l.bookingId}` : '–'), hideOnMobile: true },
    { header: 'Status', cell: (l) => l.status, hideOnMobile: true },
    { header: 'Amount', numeric: true, cell: (l) => usd(l.amountCents), sortValue: (l) => l.amountCents },
    { header: 'Refunded', numeric: true, hideOnMobile: true, cell: (l) => (l.refundedCents ? usd(l.refundedCents) : '–') },
    { header: 'Fees', numeric: true, hideOnMobile: true, cell: (l) => (l.feesCents ? usd(l.feesCents) : '–') },
    { header: 'Method', cell: (l) => l.method || '–', hideOnMobile: true },
  ];
  return (
    <section className="space-y-3" aria-labelledby="wb-ledger">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="wb-ledger" className="text-lg font-semibold">Money ledger</h2>
          <p className="text-sm text-muted-foreground">Every charge, refund, payout and fee on the Wheelbase account, straight from Wheelbase.</p>
        </div>
        <input type="month" aria-label="Month" value={month} max={new Date().toISOString().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} className="h-9 rounded-md border border-border bg-card px-3 text-sm" />
      </div>
      {q.data && (
        <div className="flex flex-wrap gap-2 text-sm">
          {Object.entries(q.data.totals).map(([k, v]) => <Badge key={k} tone={TONE[k] ?? 'default'}>{k}: {usd(v)}</Badge>)}
          {q.data.feesCents > 0 && <Badge tone="muted">fees: {usd(q.data.feesCents)}</Badge>}
          {q.data.capped && <span className="text-warning">Showing the first 1,000 entries.</span>}
        </div>
      )}
      <DataTable
        columns={columns}
        rows={q.data?.lines.map((l) => ({ ...l, _id: String(l.id) }))}
        isLoading={q.isLoading}
        isError={q.isError}
        onRetry={() => void q.refetch()}
        errorMessage={q.error instanceof ApiError ? q.error.message : 'We couldn’t load the ledger.'}
        emptyTitle="No money movements this month"
        emptyDescription="Charges, refunds and payouts appear here as Wheelbase records them."
        caption={q.data ? `${q.data.lines.length} entries` : undefined}
      />
    </section>
  );
}

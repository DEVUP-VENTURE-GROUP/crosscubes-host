'use client';

import { useState } from 'react';
import { Users, BadgeCheck, Car, LifeBuoy, TrendingUp, Wallet, Clock, Undo2, Landmark, ShieldCheck, ShieldAlert } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/states';
import { PageHeader } from '@/components/ui/page-header';
import { StatTile } from '@/components/ui/stat-tile';
import { BarChart } from '@/components/ui/charts';
import { formatMoney } from '@/lib/utils/format';
import { adminApi, type WheelbasePeriod, type WheelbaseSource } from '@/features/admin/api';

const PERIODS: { value: WheelbasePeriod; label: string }[] = [
  { value: 'month', label: 'This month' },
  { value: '30d', label: 'Last 30 days' },
  { value: 'year', label: 'This year' },
  { value: 'all', label: 'All time' },
];
const SOURCES: { value: WheelbaseSource; label: string }[] = [
  { value: 'all', label: 'All Wheelbase bookings' },
  { value: 'crosscubes', label: 'Booked on CrossCubes' },
];
import { adminPath } from '@/lib/admin-path';

export default function AdminDashboard() {
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: ['admin-metrics'], queryFn: () => adminApi.metrics(), refetchInterval: 30_000 });
  const [period, setPeriod] = useState<WheelbasePeriod>('month');
  const [source, setSource] = useState<WheelbaseSource>('all');
  const wbAll = useQuery({ queryKey: ['admin-wheelbase-analytics', 'all', 'all'], queryFn: () => adminApi.wheelbaseAnalytics('all', 'all'), refetchInterval: 60_000 });
  const wb = useQuery({ queryKey: ['admin-wheelbase-analytics', period, source], queryFn: () => adminApi.wheelbaseAnalytics(period, source), refetchInterval: 60_000, placeholderData: (prev) => prev });

  if (isError && !data) return <ErrorState message="We couldn’t load the platform numbers." retry={() => void refetch()} />;
  if (isLoading || !data)
    return (
      <div className="space-y-8" aria-busy="true">
        <Skeleton className="h-12 w-72" />
        {[0, 1].map((r) => (
          <div key={r} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-32 w-full rounded-lg" />)}
          </div>
        ))}
        <div className="grid gap-6 lg:grid-cols-3 [&>*]:min-w-0">
          <Skeleton className="h-64 w-full rounded-lg lg:col-span-2" />
          <Skeleton className="h-64 w-full rounded-lg" />
        </div>
      </div>
    );

  const cur = data.revenue.currency;
  const w = wb.data;
  // Work to do is never hidden by the period or source chosen above.
  const waiting = wbAll.data?.byState.pending ?? 0;
  const queue = data.hosts.pending + data.vehicles.pendingVerification + data.tickets.open + waiting + (wbAll.data?.claims.notFiled ?? 0);
  const STATE_LABEL: Record<string, string> = { checkout_open: 'Checkout not finished', pending: 'Requested', active: 'Booked', completed: 'Completed', cancelled: 'Cancelled' };
  const stateTotal = w ? Object.values(w.byState).reduce((a, b) => a + (b ?? 0), 0) : 0;

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Admin"
        title="Platform overview"
        description={
          queue > 0
            ? `${queue} item${queue === 1 ? '' : 's'} need your attention. Metrics refresh automatically.`
            : 'All queues clear. Metrics refresh automatically.'
        }
      />

      {/* Business health */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Business</h2>
          <div className="flex flex-wrap gap-2">
            <select aria-label="Period" value={period} onChange={(e) => setPeriod(e.target.value as WheelbasePeriod)} className="h-9 rounded-md border border-border bg-card px-3 text-sm">
              {PERIODS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
            <select aria-label="Source" value={source} onChange={(e) => setSource(e.target.value as WheelbaseSource)} className="h-9 rounded-md border border-border bg-card px-3 text-sm">
              {SOURCES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-5">
          <StatTile tone="primary" icon={<TrendingUp className="h-5 w-5" />} label="Booked value" value={w ? formatMoney({ amount: w.totals.grossCents, currency: cur }) : '…'} sub={w ? `${w.totals.booked} booked trips · ${w.totals.requests} requests` : 'Wheelbase bookings'} href={adminPath('insurance')} />
          <StatTile tone="primary" icon={<Wallet className="h-5 w-5" />} label="Guests paid" value={w ? formatMoney({ amount: w.totals.paidCents, currency: cur }) : '…'} sub="Rent, protection and tax, collected by Wheelbase" href={adminPath('insurance')} />
          <StatTile tone="primary" icon={<Landmark className="h-5 w-5" />} label="Paid out to you" value={w ? formatMoney({ amount: w.totals.payoutCents, currency: cur }) : '…'} sub={w ? `${w.totals.onCrossCubes} of ${w.totals.requests} booked on CrossCubes` : ''} href={adminPath('insurance')} />
          <StatTile icon={<Users className="h-5 w-5" />} label="Users" value={data.users.total.toLocaleString()} href={adminPath('users')} sub={`+${data.users.newThisWeek} this week`} />
          <StatTile icon={<Car className="h-5 w-5" />} label="Vehicles listed" value={data.vehicles.listed.toLocaleString()} href={adminPath('vehicles')} sub={`${data.vehicles.pendingVerification} pending verification`} />
        </div>
      </section>

      {/* Action queues — emphasised when non-zero so work never hides. */}
      <section className="space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Action queues</h2>
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
          <StatTile tone={data.hosts.pending ? 'warning' : 'default'} emphasis={data.hosts.pending > 0} icon={<BadgeCheck className="h-5 w-5" />} label="Hosts pending" value={data.hosts.pending} href={adminPath('hosts?status=pending')} />
          <StatTile tone={data.vehicles.pendingVerification ? 'warning' : 'default'} emphasis={data.vehicles.pendingVerification > 0} icon={<Car className="h-5 w-5" />} label="Vehicles to verify" value={data.vehicles.pendingVerification} href={adminPath('vehicles?verification=pending')} />
          <StatTile tone={waiting ? 'warning' : 'default'} emphasis={waiting > 0} icon={<Clock className="h-5 w-5" />} label="Requests waiting" value={waiting} sub="Answered by each city’s hub" href={adminPath('insurance')} />
 <StatTile tone={wbAll.data?.deposits.overdue ? 'warning' : 'default'} emphasis={(wbAll.data?.deposits.overdue ?? 0) > 0} icon={<ShieldCheck className="h-5 w-5" />} label="Deposits held" value={wbAll.data ? formatMoney({ amount: wbAll.data.deposits.heldCents, currency: cur }) : '…'} sub={wbAll.data ? `${wbAll.data.deposits.held} held · ${wbAll.data.deposits.overdue} overdue for release` : ''} href={adminPath('insurance')} />
          <StatTile tone={wbAll.data?.claims.notFiled ? 'destructive' : 'default'} emphasis={(wbAll.data?.claims.notFiled ?? 0) > 0} icon={<ShieldAlert className="h-5 w-5" />} label="Open claims" value={wbAll.data?.claims.open ?? '…'} sub={wbAll.data ? `${wbAll.data.claims.notFiled} not filed in Wheelbase yet` : ''} href={adminPath('insurance')} />
          <StatTile icon={<Undo2 className="h-5 w-5" />} label="Refunded" value={w ? formatMoney({ amount: w.totals.refundedCents, currency: cur }) : '…'} sub="Back to guests from what they paid; deposits not counted" href={adminPath('insurance')} />
          <StatTile icon={<Clock className="h-5 w-5" />} label="Still to be charged" value={w ? formatMoney({ amount: w.totals.scheduledCents ?? 0, currency: cur }) : '…'} sub="Remaining balances Wheelbase charges before pickup" href={adminPath('insurance')} />
          <StatTile tone={data.tickets.open ? 'destructive' : 'default'} emphasis={data.tickets.open > 0} icon={<LifeBuoy className="h-5 w-5" />} label="Open tickets" value={data.tickets.open} href={adminPath('support')} />
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-3 [&>*]:min-w-0">
        <Card className="min-w-0 lg:col-span-2">
          <CardHeader>
            <CardTitle>Booking requests per day, last 14 days{source === 'crosscubes' ? ' (CrossCubes)' : ''}</CardTitle>
          </CardHeader>
          <CardContent>
            {wb.isLoading ? (
              <Skeleton className="h-[180px] w-full" />
            ) : wb.isError ? (
              <ErrorState message="We couldn’t load the Wheelbase bookings." retry={() => void wb.refetch()} />
            ) : (
              <BarChart
                data={(w?.perDay ?? []).map((d) => ({ label: String(Number(d.day.slice(8))), value: d.count }))}
                height={180}
                format={(v) => `${v} request${v === 1 ? '' : 's'}`}
              />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Where every booking stands</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {!w || stateTotal === 0 ? (
              <p className="text-sm text-muted-foreground">No Wheelbase bookings yet.</p>
            ) : (
              Object.entries(w.byState)
                .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
                .map(([state, count]) => (
                  <div key={state} className="space-y-1">
                    <div className="flex items-center justify-between text-sm">
                      <span>{STATE_LABEL[state] ?? state}</span>
                      <span className="font-medium tabular-nums">{count}</span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full bg-primary/70" style={{ width: `${Math.round(((count ?? 0) / stateTotal) * 100)}%` }} />
                    </div>
                  </div>
                ))
            )}
          </CardContent>
        </Card>
      </div>

      {w && w.byHub.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>By city</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="divide-y divide-border text-sm">
              {w.byHub.map((h) => (
                <li key={h.hubId ?? 'none'} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <span className="font-medium">{h.name}</span>
                  <span className="tabular-nums text-muted-foreground">
                    {h.bookings} requests · {h.booked} booked · {formatMoney({ amount: h.grossCents, currency: cur })}
                    {h.waiting > 0 && <span className="ms-2 font-medium text-warning">{h.waiting} waiting</span>}
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { ApiError } from '@/lib/api/types';
import { useMyHubInsurance, usePriceRules, type PriceRule, type PriceRuleInput, type Weekday } from './api';

const DAYS: { key: Weekday; label: string }[] = [
  { key: 'mon', label: 'Mon' }, { key: 'tue', label: 'Tue' }, { key: 'wed', label: 'Wed' }, { key: 'thu', label: 'Thu' },
  { key: 'fri', label: 'Fri' }, { key: 'sat', label: 'Sat' }, { key: 'sun', label: 'Sun' },
];
const today = () => new Date().toISOString().slice(0, 10);
const fmt = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0 })}`;

function describe(r: PriceRule): string {
  const what =
    r.kind === 'min_stay' ? `Minimum ${r.minNights ?? '?'} day${r.minNights === 1 ? '' : 's'}`
    : r.mode === 'percent' && r.percent != null ? (r.percent < 0 ? `${-r.percent}% off` : `${r.percent}% more`)
    : r.mode === 'amount' && r.amountCents != null ? `${r.amountCents < 0 ? '−' : '+'}${usd(Math.abs(r.amountCents))} a day`
    : r.amountCents != null ? `${usd(r.amountCents)} a day` : 'Price change';
  const days = r.days.length && r.days.length < 7 ? DAYS.filter((d) => r.days.includes(d.key)).map((d) => d.label).join(', ') : 'every day';
  const dates = r.from && r.to ? `${fmt(r.from)}${r.to !== r.from ? ` → ${fmt(r.to)}` : ''}` : 'all dates';
  return `${what} · ${days} · ${dates}`;
}

/** Seasonal prices, weekend prices and minimum stays. Rules live in Wheelbase, so every quote and checkout uses them. */
export function PriceRules() {
  const cars = useMyHubInsurance();
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [kind, setKind] = useState<PriceRuleInput['kind']>('price');
  const [mode, setMode] = useState<'set' | 'percent'>('set');
  const [value, setValue] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [days, setDays] = useState<Weekday[]>([]);
  const [label, setLabel] = useState('');
  const { list, add, remove } = usePriceRules(vehicleId);
  const confirm = useConfirm();
  const err = (e: unknown) => (e instanceof ApiError ? e.message : 'That didn’t work. Please try again.');

  const n = Number(value);
  const datesOk = (!from && !to) || (!!from && !!to && to >= from && to >= today());
  const valueOk =
    kind === 'min_stay' ? Number.isInteger(n) && n >= 1 && n <= 30
    : mode === 'set' ? n >= 1 && n <= 10_000
    : Number.isInteger(n) && n !== 0 && n >= -90 && n <= 200;
  const valid = !!vehicleId && value !== '' && valueOk && datesOk;

  const input = (): PriceRuleInput => ({
    kind,
    ...(from && to ? { from, to } : {}),
    ...(days.length ? { days } : {}),
    ...(kind === 'min_stay' ? { minNights: n } : mode === 'set' ? { mode, amountCents: Math.round(n * 100) } : { mode, percent: n }),
    ...(label.trim() ? { label: label.trim() } : {}),
  });
  const reset = () => { setValue(''); setFrom(''); setTo(''); setDays([]); setLabel(''); };
  const toggle = (d: Weekday) => setDays((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d]));

  return (
    <Card>
      <CardHeader><CardTitle>Prices and minimum stay</CardTitle></CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-muted-foreground">Set a season or weekend price, a discount, or a minimum number of days. Rules are saved in Wheelbase and apply at once to new quotes on every channel; bookings already made keep their price. Car cards show the everyday price; the guest sees the rule’s price in their total.</p>
        <select aria-label="Car" value={vehicleId ?? ''} onChange={(e) => setVehicleId(e.target.value || null)} className="h-10 w-full rounded-md border border-border bg-card px-3">
          <option value="">Choose a car</option>
          {(cars.data?.cars ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}{c.plate ? ` · ${c.plate}` : ''}</option>)}
        </select>

        {vehicleId && (
          <>
            <form
              className="space-y-3 rounded-lg border border-border p-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (valid) add.mutate(input(), { onSuccess: reset });
              }}
            >
              <div className="grid gap-2 sm:grid-cols-3">
                <select aria-label="Rule" value={kind} onChange={(e) => { setKind(e.target.value as PriceRuleInput['kind']); setValue(''); }} className="h-10 rounded-md border border-border bg-card px-3">
                  <option value="price">Daily price</option>
                  <option value="min_stay">Minimum stay</option>
                </select>
                {kind === 'price' && (
                  <select aria-label="How" value={mode} onChange={(e) => { setMode(e.target.value as 'set' | 'percent'); setValue(''); }} className="h-10 rounded-md border border-border bg-card px-3">
                    <option value="set">Set the price ($ a day)</option>
                    <option value="percent">Change by % (−15 = 15% off)</option>
                  </select>
                )}
                <Input
                  type="number"
                  inputMode="decimal"
                  aria-label={kind === 'min_stay' ? 'Days' : mode === 'set' ? 'Dollars a day' : 'Percent'}
                  placeholder={kind === 'min_stay' ? 'Days, e.g. 3' : mode === 'set' ? 'e.g. 89' : 'e.g. -15'}
                  step={kind === 'price' && mode === 'set' ? '0.01' : '1'}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                />
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Input type="date" aria-label="From (optional)" min={today()} value={from} onChange={(e) => setFrom(e.target.value)} />
                <Input type="date" aria-label="To (optional)" min={from || today()} value={to} onChange={(e) => setTo(e.target.value)} />
              </div>
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Days of the week">
                {DAYS.map((d) => (
                  <button
                    key={d.key}
                    type="button"
                    aria-pressed={days.includes(d.key)}
                    onClick={() => toggle(d.key)}
                    className={`h-8 rounded-full border px-3 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${days.includes(d.key) ? 'border-primary bg-primary text-primary-foreground' : 'border-border text-muted-foreground hover:text-foreground'}`}
                  >
                    {d.label}
                  </button>
                ))}
                <span className="ml-1 text-xs text-muted-foreground">{days.length ? '' : 'None picked = every day'}</span>
              </div>
              <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
                <Input aria-label="Label (optional)" placeholder="Label, e.g. Holiday season (optional)" maxLength={120} value={label} onChange={(e) => setLabel(e.target.value)} />
                <Button type="submit" loading={add.isPending} disabled={!valid}>Add rule</Button>
              </div>
              {!datesOk && <p className="text-xs text-destructive">Pick both dates, the end on or after the start, or leave both empty for all dates.</p>}
            </form>
            {add.isError && <p role="alert" className="text-destructive">{err(add.error)}</p>}

            {list.isLoading ? (
              <Skeleton className="h-12 w-full" />
            ) : list.isError ? (
              <p className="text-destructive">{err(list.error)}</p>
            ) : !list.data?.length ? (
              <p className="text-muted-foreground">No rules on this car. It sells at its everyday price with no minimum stay beyond Wheelbase’s own.</p>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {list.data.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3 p-3">
                    <span className="min-w-0">
                      <span className="block">{describe(r)}</span>
                      {(r.label || !r.active) && <span className="block text-xs text-muted-foreground">{[r.label, r.active ? '' : 'Paused in Wheelbase'].filter(Boolean).join(' · ')}</span>}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={remove.isPending && remove.variables === r.id}
                      onClick={async () => {
                        const { ok } = await confirm({ title: 'Remove this rule?', description: 'New quotes go back to the everyday price and stay rules at once.', confirmLabel: 'Remove rule', cancelLabel: 'Keep it' });
                        if (ok) remove.mutate(r.id);
                      }}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {remove.isError && <p role="alert" className="text-destructive">{err(remove.error)}</p>}
          </>
        )}
      </CardContent>
    </Card>
  );
}

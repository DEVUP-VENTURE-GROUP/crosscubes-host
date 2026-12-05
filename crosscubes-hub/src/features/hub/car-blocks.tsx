'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { ApiError } from '@/lib/api/types';
import { useCarBlocks, useMyHubInsurance } from './api';

const REASONS = ['Maintenance', 'Repair', 'Cleaning', 'Personal use', 'Other'];
const today = () => new Date().toISOString().slice(0, 10);
const fmt = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** Take a car off the market for some days. The block lives in Wheelbase, so every channel stops selling those days. */
export function CarBlocks() {
  const cars = useMyHubInsurance();
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [reason, setReason] = useState(REASONS[0]);
  const { list, add, remove } = useCarBlocks(vehicleId);
  const confirm = useConfirm();
  const err = (e: unknown) => (e instanceof ApiError ? e.message : 'That didn’t work. Please try again.');
  const valid = !!vehicleId && !!from && !!to && to >= from && from >= today();

  return (
    <Card>
      <CardHeader><CardTitle>Block dates</CardTitle></CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-muted-foreground">Take a car off the market for maintenance or personal use. The block is saved in Wheelbase, so CrossCubes, Wheelbase and Outdoorsy all stop selling those days. Existing bookings are never touched; dates with a booking can’t be blocked.</p>
        <select aria-label="Car" value={vehicleId ?? ''} onChange={(e) => setVehicleId(e.target.value || null)} className="h-10 w-full rounded-md border border-border bg-card px-3">
          <option value="">Choose a car</option>
          {(cars.data?.cars ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}{c.plate ? ` · ${c.plate}` : ''}</option>)}
        </select>

        {vehicleId && (
          <>
            <form
              className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]"
              onSubmit={(e) => {
                e.preventDefault();
                if (valid) add.mutate({ from, to, reason }, { onSuccess: () => { setFrom(''); setTo(''); } });
              }}
            >
              <Input type="date" aria-label="From" min={today()} value={from} onChange={(e) => setFrom(e.target.value)} />
              <Input type="date" aria-label="To" min={from || today()} value={to} onChange={(e) => setTo(e.target.value)} />
              <select aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} className="h-10 rounded-md border border-border bg-card px-3">
                {REASONS.map((r) => <option key={r}>{r}</option>)}
              </select>
              <Button type="submit" loading={add.isPending} disabled={!valid}>Block</Button>
            </form>
            {add.isError && <p role="alert" className="text-destructive">{err(add.error)}</p>}

            {list.isLoading ? (
              <Skeleton className="h-12 w-full" />
            ) : list.isError ? (
              <p className="text-destructive">{err(list.error)}</p>
            ) : !list.data?.length ? (
              <p className="text-muted-foreground">No blocks on this car.</p>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {list.data.map((b) => (
                  <li key={b.id} className="flex items-center justify-between gap-3 p-3">
                    <span>{fmt(b.from)}{b.to !== b.from ? ` → ${fmt(b.to)}` : ''}<span className="text-muted-foreground"> · {b.reason || 'Blocked'}</span></span>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={remove.isPending && remove.variables === b.id}
                      onClick={async () => {
                        const { ok } = await confirm({ title: 'Remove this block?', description: 'The dates open for booking again on every channel.', confirmLabel: 'Remove block', cancelLabel: 'Keep it' });
                        if (ok) remove.mutate(b.id);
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

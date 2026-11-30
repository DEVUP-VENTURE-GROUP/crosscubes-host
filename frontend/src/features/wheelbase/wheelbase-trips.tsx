'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/types';
import { cn } from '@/lib/utils/cn';
import { wheelbaseApi, type WbTrip } from './api';

const STATE: Record<WbTrip['state'], { label: string; tone: string; next: string }> = {
  pending: { label: 'Requested', tone: 'bg-warning/15 text-warning', next: 'Finish checkout on Wheelbase if you haven’t, then we’ll confirm your trip.' },
  active: { label: 'Confirmed', tone: 'bg-success/15 text-success', next: 'You’re booked. Pickup details and your rental agreement are in your Wheelbase emails.' },
  completed: { label: 'Completed', tone: 'bg-muted text-muted-foreground', next: 'Thanks for riding with CrossCubes.' },
  cancelled: { label: 'Cancelled', tone: 'bg-muted text-muted-foreground', next: 'This booking is closed.' },
};

const usd = (cents: number, currency: string) => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
const dateText = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Trips the guest booked on CrossCubes through Wheelbase; renders nothing while there are none. */
export function WheelbaseTrips() {
  const trips = useQuery({ queryKey: ['wb-trips'], queryFn: wheelbaseApi.mine, staleTime: 30_000 });
  const pay = useMutation({
    mutationFn: (id: string) => wheelbaseApi.payLink(id),
    onSuccess: (r) => window.location.assign(r.checkoutUrl),
  });

  if (trips.isLoading) return <Skeleton className="h-28 w-full" />;
  if (!trips.data?.length) return null;

  return (
    <section aria-labelledby="wb-trips" className="space-y-3">
      <h2 id="wb-trips" className="text-lg font-semibold">Booked on CrossCubes</h2>
      {pay.isError && <p role="alert" className="text-sm text-destructive">{pay.error instanceof ApiError ? pay.error.message : 'The payment page couldn’t be opened. Please try again.'}</p>}
      {trips.data.map((t) => {
        const s = STATE[t.state];
        return (
          <Card key={t.id}>
            <CardContent className="flex gap-4 p-4">
              {t.photoUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={t.photoUrl} alt="" className="h-20 w-28 shrink-0 rounded-md object-cover" />
              ) : null}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold">{t.car}</p>
                  <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', s.tone)}>{s.label}</span>
                </div>
                <p className="text-sm text-muted-foreground">{dateText(t.start)} → {dateText(t.end)} · Booking #{t.id}</p>
                {t.money && (
                  <p className="text-sm">
                    Total {usd(t.money.totalCents, t.currency)}
                    {t.money.balanceCents !== undefined && t.money.balanceCents > 0 && t.money.balanceCents < t.money.totalCents ? ` · ${usd(t.money.balanceCents, t.currency)} still due` : ''}
                  </p>
                )}
                <p className="text-sm text-muted-foreground">{s.next}</p>
              </div>
              {t.canPay && (
                <Button className="self-center" size="sm" loading={pay.isPending && pay.variables === t.id} onClick={() => pay.mutate(t.id)}>
                  {t.state === 'pending' ? 'Continue checkout' : 'Pay balance'}
                </Button>
              )}
            </CardContent>
          </Card>
        );
      })}
    </section>
  );
}

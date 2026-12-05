'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText } from 'lucide-react';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api/types';
import { cn } from '@/lib/utils/cn';
import { usePlatformConfig } from '@/features/platform/config';
import { MoneyTimeline, moneySummary } from '@/features/insurance/money-timeline';
import { wheelbaseApi, priceBeforeProtection, openCheckoutTab, goToCheckout, closeCheckoutTab, type WbTrip } from './api';

const STATE: Record<WbTrip['state'], { label: string; tone: string; next: string }> = {
  pending: { label: 'Requested', tone: 'bg-warning/15 text-warning', next: 'Finish checkout on Wheelbase if you haven’t. Your trip confirms as soon as checkout is done.' },
  active: { label: 'Confirmed', tone: 'bg-success/15 text-success', next: 'You’re booked. Pickup details and your rental agreement are in your Wheelbase emails.' },
  completed: { label: 'Completed', tone: 'bg-muted text-muted-foreground', next: 'Thanks for riding with CrossCubes.' },
  cancelled: { label: 'Cancelled', tone: 'bg-muted text-muted-foreground', next: 'This booking is closed.' },
};

const usd = (cents: number, currency: string) => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
const hour = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return new Date(2000, 0, 1, h, m || 0).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); };
const dateText = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Trips the guest booked on CrossCubes through Wheelbase; renders nothing while there are none. */
function TripDocuments({ id }: { id: string }) {
  const docs = useQuery({ queryKey: ['wb-docs', id], queryFn: () => wheelbaseApi.documents(id), staleTime: 60_000 });
  if (docs.isLoading) return <Skeleton className="h-5 w-48" />;
  if (docs.isError) return <p className="text-sm text-destructive">{docs.error instanceof ApiError ? docs.error.message : 'Documents couldn’t be loaded.'}</p>;
  if (!docs.data?.length) return <p className="text-sm text-muted-foreground">Your receipt and rental agreement appear here once Wheelbase confirms the trip.</p>;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      {docs.data.map((d) => (
        <li key={d.type}>
          <a href={d.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline"><FileText className="h-3.5 w-3.5" />{d.label}</a>
        </li>
      ))}
    </ul>
  );
}

/** A request's new dates, priced again by Wheelbase; only before the hub approves. */
function ChangeDates({ t, onDone }: { t: WbTrip; onDone: () => void }) {
  const qc = useQueryClient();
  const [start, setStart] = useState(t.start);
  const [end, setEnd] = useState(t.end);
  const today = new Date().toISOString().slice(0, 10);
  const save = useMutation({
    mutationFn: () => wheelbaseApi.changeDates(t.id, start, end),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['wb-trips'] }); onDone(); },
  });
  const valid = start >= today && end > start && (start !== t.start || end !== t.end);
  return (
    <form className="space-y-1.5 pt-1" onSubmit={(e) => { e.preventDefault(); if (valid) save.mutate(); }}>
      <div className="flex flex-wrap items-center gap-2">
        <Input type="date" aria-label="New pickup date" min={today} value={start} onChange={(e) => setStart(e.target.value)} className="h-9 w-40" />
        <span className="text-muted-foreground">→</span>
        <Input type="date" aria-label="New return date" min={start || today} value={end} onChange={(e) => setEnd(e.target.value)} className="h-9 w-40" />
        <Button type="submit" size="sm" loading={save.isPending} disabled={!valid}>Save dates</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
      </div>
      <p className="text-xs text-muted-foreground">Wheelbase works out the new price; you’ll see it here and at checkout.</p>
      {save.isError && <p role="alert" className="text-sm text-destructive">{save.error instanceof ApiError ? save.error.message : 'Your dates couldn’t be changed. Please try again.'}</p>}
    </form>
  );
}

const EXTENSION_TEXT: Record<string, string> = {
  booked: 'Extension placed. Finish its checkout to confirm the extra days.',
  requested: 'Extension asked. Your city is extending it in Wheelbase; you pay the difference there.',
  done: 'Trip extended.',
  declined: 'Your extension wasn’t possible.',
  cancelled: 'Extension withdrawn.',
};

/** More days on a confirmed trip, up to the car's next booking; paid and insured at Wheelbase checkout. */
function ExtendTrip({ t, onDone, onWaiting }: { t: WbTrip; onDone: () => void; onWaiting: (id: string) => void }) {
  const qc = useQueryClient();
  const platform = usePlatformConfig();
  const terms = platform.data?.legal;
  const [end, setEnd] = useState('');
  const [agreed, setAgreed] = useState(false);
  const opts = useQuery({ queryKey: ['wb-extend', t.id], queryFn: () => wheelbaseApi.extendOptions(t.id), staleTime: 30_000 });
  const latest = opts.data?.latestEnd ?? null;
  const valid = !!latest && end > t.end && end <= latest;
  const quote = useQuery({ queryKey: ['wb-extend-quote', t.id, end], queryFn: () => wheelbaseApi.extendQuote(t.id, end), enabled: valid });
  const go = useMutation({
    mutationFn: (_tab: Window | null) => wheelbaseApi.extend(t.id, end, terms?.termsVersion ?? ''),
    onSuccess: (r, tab) => {
      void qc.invalidateQueries({ queryKey: ['wb-trips'] });
      if (r.checkoutUrl) goToCheckout(tab, r.checkoutUrl, r.reservationId, () => onWaiting(r.reservationId));
      else { tab?.close(); onDone(); }
    },
    onError: (_e, tab) => tab?.close(),
  });
  const usd = (c: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: t.currency || 'USD' }).format(c / 100);

  if (opts.isLoading) return <Skeleton className="h-10 w-full" />;
  if (opts.isError) return <p className="text-sm text-destructive">{opts.error instanceof ApiError ? opts.error.message : 'The car’s calendar couldn’t be read. Please try again.'}</p>;
  if (!opts.data?.canExtend || !latest) return <p className="text-sm text-muted-foreground">{opts.data?.reason ?? 'This trip can’t be extended.'}</p>;
  return (
    <form className="space-y-2 pt-1" onSubmit={(e) => { e.preventDefault(); if (valid && agreed) go.mutate(openCheckoutTab()); }}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted-foreground">New return</span>
        <Input type="date" aria-label="New return date" min={new Date(Date.parse(`${t.end}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10)} max={latest} value={end} onChange={(e) => setEnd(e.target.value)} className="h-9 w-40" />
        <span className="text-xs text-muted-foreground">Latest {dateText(latest)}</span>
      </div>
      {valid && (
        quote.isFetching ? <Skeleton className="h-5 w-56" />
        : quote.isError ? <p className="text-sm text-destructive">{quote.error instanceof ApiError ? quote.error.message : 'The price couldn’t be worked out.'}</p>
        : quote.data ? <p className="text-sm">Extra days: <span className="font-semibold">{usd(priceBeforeProtection(quote.data))}</span> before protection. You choose protection and pay on Wheelbase, like your first booking.</p>
        : null
      )}
      {terms?.termsVersion && (
        <label className="flex items-start gap-2 text-xs text-muted-foreground">
          <input type="checkbox" className="mt-0.5" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          <span>I agree to the <a href={terms.termsUrl} target="_blank" rel="noreferrer" className="underline">Terms &amp; Conditions</a>.</span>
        </label>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={go.isPending} disabled={!valid || !agreed || quote.isFetching}>Extend and pay</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
      </div>
      {go.isError && <p role="alert" className="text-sm text-destructive">{go.error instanceof ApiError ? go.error.message : 'Your extension couldn’t be placed. Please try again.'}</p>}
    </form>
  );
}

const WAIT_MS = 30 * 60_000;

/** Shown while the guest finishes checkout in Wheelbase's tab; asks Wheelbase every few seconds and says when the trip is booked. */
function CheckoutWatch({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [since] = useState(() => Date.now());
  const live = useQuery({
    queryKey: ['wb-live', id],
    queryFn: () => wheelbaseApi.live(id),
    refetchInterval: (q) => (q.state.data?.state === 'active' || q.state.data?.state === 'cancelled' || Date.now() - since > WAIT_MS ? false : 5_000),
    refetchIntervalInBackground: true,
  });
  const t = live.data;
  useEffect(() => {
    if (t && !t.checkoutOpen) void qc.invalidateQueries({ queryKey: ['wb-trips'] });
    // Booked or closed: the Wheelbase tab has done its job, and closing it brings the guest back here.
    if (t?.state === 'active' || t?.state === 'cancelled') closeCheckoutTab();
  }, [t?.state, t?.checkoutOpen, qc]); // eslint-disable-line react-hooks/exhaustive-deps
  const reopen = useMutation({
    mutationFn: (tab: Window | null) => wheelbaseApi.payLink(id).then((r) => ({ ...r, tab })),
    onSuccess: (r) => goToCheckout(r.tab, r.checkoutUrl, id, () => undefined),
    onError: (_e, tab) => tab?.close(),
  });

  const done = t?.state === 'active';
  const closed = t?.state === 'cancelled';
  return (
    <div role="status" aria-live="polite" className={cn('flex flex-wrap items-center gap-3 rounded-lg border p-4 text-sm', done ? 'border-success/40 bg-success/10' : closed ? 'border-border bg-muted' : 'border-primary/30 bg-primary/5')}>
      <div className="min-w-0 flex-1">
        {done ? (
          <>
            <p className="font-semibold text-success">You’re booked! Trip #{id} is confirmed.</p>
            <p className="text-muted-foreground">Wheelbase emails your receipt and rental agreement. Finish the driver’s licence check from that email before pickup.</p>
          </>
        ) : closed ? (
          <p className="font-semibold">This booking was closed in Wheelbase. Start a new one from the car’s page.</p>
        ) : t && !t.checkoutOpen ? (
          <p className="font-semibold">Checkout received. Confirming your trip…</p>
        ) : (
          <>
            <p className="font-semibold">Finish checkout in the Wheelbase tab</p>
            <p className="text-muted-foreground">Choose protection, sign and pay there. This page updates by itself the moment you’re booked.</p>
          </>
        )}
      </div>
      {!done && !closed && (
        <Button size="sm" variant="outline" loading={reopen.isPending} onClick={() => reopen.mutate(openCheckoutTab())}>Open checkout again</Button>
      )}
      <Button size="sm" variant="ghost" onClick={onClose}>{done ? 'Close' : 'Hide'}</Button>
    </div>
  );
}

export function WheelbaseTrips() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [openDocs, setOpenDocs] = useState<string | null>(null);
  const [openMoney, setOpenMoney] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [extending, setExtending] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('waiting');
    if (id && /^\d{1,20}$/.test(id)) setWaiting(id);
  }, []);
  const closeWaiting = () => {
    setWaiting(null);
    window.history.replaceState(null, '', window.location.pathname);
  };
  const withdrawExt = useMutation({
    mutationFn: (id: string) => wheelbaseApi.withdrawExtension(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['wb-trips'] }),
  });
  const cancel = useMutation({
    mutationFn: (v: { id: string; reason?: string }) => wheelbaseApi.cancel(v.id, v.reason),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['wb-trips'] }),
  });
  const askCancel = async (t: WbTrip) => {
    const { ok, reason } = await confirm({
      title: t.state === 'pending' ? 'Withdraw this request?' : 'Cancel this trip?',
      description: t.state === 'pending' ? 'The car is released and nothing is charged.' : 'Wheelbase applies the car’s cancellation policy to any refund and emails you the details.',
      confirmLabel: t.state === 'pending' ? 'Withdraw request' : 'Cancel trip',
      cancelLabel: 'Keep it',
      tone: 'destructive',
      reason: { label: 'Reason (optional)' },
    });
    if (ok) cancel.mutate({ id: t.id, reason: reason.trim() || undefined });
  };
  const trips = useQuery({ queryKey: ['wb-trips'], queryFn: wheelbaseApi.mine, staleTime: 30_000 });
  const pay = useMutation({
    mutationFn: (v: { id: string; tab: Window | null }) => wheelbaseApi.payLink(v.id),
    onSuccess: (r, v) => goToCheckout(v.tab, r.checkoutUrl, v.id, () => setWaiting(v.id)),
    onError: (_e, v) => v.tab?.close(),
  });

  if (trips.isLoading) return <Skeleton className="h-28 w-full" />;
  if (!trips.data?.length && !waiting) return null;

  return (
    <section aria-labelledby="wb-trips" className="space-y-3">
      <h2 id="wb-trips" className="text-lg font-semibold">Booked on CrossCubes</h2>
      {waiting && <CheckoutWatch id={waiting} onClose={closeWaiting} />}
      {cancel.isError && <p role="alert" className="text-sm text-destructive">{cancel.error instanceof ApiError ? cancel.error.message : 'The booking couldn’t be cancelled. Please try again.'}</p>}
      {pay.isError && <p role="alert" className="text-sm text-destructive">{pay.error instanceof ApiError ? pay.error.message : 'The payment page couldn’t be opened. Please try again.'}</p>}
      {(trips.data ?? []).map((t) => {
        const s = t.checkoutOpen ? { label: 'Checkout not finished', tone: 'bg-muted text-muted-foreground', next: 'Nothing is booked or charged yet. Continue checkout on Wheelbase to request the car.' } : STATE[t.state];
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
                <p className="text-sm text-muted-foreground">{dateText(t.start)}{t.times ? `, ${hour(t.times.start)}` : ''} → {dateText(t.end)}{t.times ? `, ${hour(t.times.end)}` : ''} · Booking #{t.id}</p>
                {t.money && (
                  <p className="text-sm">
                    Total {usd(t.money.totalCents, t.currency)}
                    {t.money.balanceCents !== undefined && t.money.balanceCents > 0 && t.money.balanceCents < t.money.totalCents ? ` · ${usd(t.money.balanceCents, t.currency)} still due` : ''}
                  </p>
                )}
                {moneySummary(t.moneyEntries, t.currency) && <p className="text-sm text-muted-foreground">{moneySummary(t.moneyEntries, t.currency)}</p>}
                <p className="text-sm text-muted-foreground">{s.next}</p>
                {t.extendsId && <p className="text-xs text-muted-foreground">Extra days for booking #{t.extendsId}. You keep the car; no new pickup.</p>}
                {t.extension && (
                  <p className={cn('text-sm', t.extension.status === 'declined' ? 'text-destructive' : t.extension.status === 'done' ? 'text-success' : 'text-muted-foreground')}>
                    {EXTENSION_TEXT[t.extension.status]} New return {dateText(t.extension.end)}.{t.extension.note ? ` ${t.extension.note}` : ''}
                    {(t.extension.status === 'booked' || t.extension.status === 'requested') && (
                      <button type="button" className="ml-2 font-medium text-muted-foreground underline-offset-2 hover:underline" disabled={withdrawExt.isPending} onClick={() => withdrawExt.mutate(t.id)}>Withdraw</button>
                    )}
                  </p>
                )}
                {t.zeroHour && (t.state === 'pending' || t.state === 'active') && (
                  <p className="rounded bg-warning/10 px-2 py-1 text-sm text-warning">
                    Your return time is at or before your pickup time, which gives you no time with the car. {t.state === 'pending' ? 'Continue checkout and set your return to a later day.' : 'Contact us so we can fix your return date.'}
                  </p>
                )}
                {!t.checkoutOpen && (t.state === 'pending' || t.state === 'active') && t.licenceCleared != null && (
                  t.licenceCleared ? (
                    <p className="text-sm text-success">✓ Driver’s licence verified</p>
                  ) : (
                    <p className="rounded bg-warning/10 px-2 py-1 text-sm text-warning">
                      Your driver’s licence isn’t verified yet. Finish the verification link in your Wheelbase email before pickup; the car can’t be handed over until it’s done.
                    </p>
                  )
                )}
                {t.deposit && t.deposit.amountCents > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t.deposit.claimedCents > 0
                      ? `${usd(t.deposit.claimedCents, t.currency)} of your ${usd(t.deposit.amountCents, t.currency)} deposit was used for a damage claim.`
                      : t.deposit.outstanding
                        ? `Refundable deposit of ${usd(t.deposit.amountCents, t.currency)} held by Wheelbase; it is released after the trip.`
                        : `Your ${usd(t.deposit.amountCents, t.currency)} deposit was released.`}
                  </p>
                )}
                {t.mileage?.used ? <p className="text-xs text-muted-foreground">{t.mileage.used} miles driven</p> : null}
                {t.datesChanged && !t.zeroHour && t.bookedStart && t.bookedEnd && (
                  <p className="text-xs text-muted-foreground">
                    Dates changed in Wheelbase checkout: you picked {dateText(t.bookedStart)} → {dateText(t.bookedEnd)}.
                  </p>
                )}
                <div className="flex flex-wrap gap-3 pt-1 text-sm">
                  {t.state !== 'cancelled' && !t.checkoutOpen && (
                    <button type="button" className="font-medium text-primary underline-offset-2 hover:underline" aria-expanded={openDocs === t.id} onClick={() => setOpenDocs((d) => (d === t.id ? null : t.id))}>
                      Documents
                    </button>
                  )}
                  {t.moneyEntries.length > 0 && (
                    <button type="button" className="font-medium text-primary underline-offset-2 hover:underline" aria-expanded={openMoney === t.id} onClick={() => setOpenMoney((m) => (m === t.id ? null : t.id))}>
                      Payments
                    </button>
                  )}
                  {t.state === 'pending' && (
                    <button type="button" className="font-medium text-primary underline-offset-2 hover:underline" aria-expanded={editing === t.id} onClick={() => setEditing((e) => (e === t.id ? null : t.id))}>
                      Change dates
                    </button>
                  )}
                  {t.canExtend && (
                    <button type="button" className="font-medium text-primary underline-offset-2 hover:underline" aria-expanded={extending === t.id} onClick={() => setExtending((e) => (e === t.id ? null : t.id))}>
                      Extend trip
                    </button>
                  )}
                  {(t.state === 'pending' || t.state === 'active') && (
                    <button type="button" className="font-medium text-muted-foreground underline-offset-2 hover:underline" disabled={cancel.isPending} onClick={() => void askCancel(t)}>
                      {t.checkoutOpen ? 'Discard' : t.state === 'pending' ? 'Withdraw request' : 'Cancel trip'}
                    </button>
                  )}
                </div>
                {editing === t.id && <ChangeDates t={t} onDone={() => setEditing(null)} />}
                {extending === t.id && <ExtendTrip t={t} onDone={() => setExtending(null)} onWaiting={(id) => { setExtending(null); setWaiting(id); }} />}
                {withdrawExt.isError && withdrawExt.variables === t.id && <p role="alert" className="text-sm text-destructive">{withdrawExt.error instanceof ApiError ? withdrawExt.error.message : 'The extension couldn’t be withdrawn.'}</p>}
                {openDocs === t.id && <TripDocuments id={t.id} />}
                {openMoney === t.id && <MoneyTimeline entries={t.moneyEntries} currency={t.currency} className="mt-1" />}
              </div>
              {t.canPay && (
                <Button className="self-center" size="sm" loading={pay.isPending && pay.variables?.id === t.id} onClick={() => pay.mutate({ id: t.id, tab: openCheckoutTab() })}>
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

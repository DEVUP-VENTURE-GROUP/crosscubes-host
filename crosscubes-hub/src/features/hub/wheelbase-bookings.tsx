'use client';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/states';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/types';
import { RESERVATION_LABEL, RESERVATION_TONE, reservationAmount, reservationDates, tripTimeIssue, tripHours, datesChangedInCheckout, depositLabel } from '@/features/insurance/labels';
import { useState } from 'react';
import { FileText } from 'lucide-react';
import { useExtensionDecision, useMyHubWheelbaseBookings, useWheelbaseBookingAction, useWheelbaseBookingDocuments, useWheelbaseBookingDrivers, CLAIM_LABEL, type MyHubWheelbaseBooking, type WheelbaseAction } from './api';
import { BookingClaim } from './booking-claim';
import { MoneyTimeline, moneySummary } from '@/features/insurance/money-timeline';

function BookingDrivers({ id }: { id: string }) {
  const drivers = useWheelbaseBookingDrivers(id);
  if (drivers.isLoading) return <Skeleton className="h-5 w-56" />;
  if (drivers.isError) return <p className="text-xs text-destructive">{drivers.error instanceof ApiError ? drivers.error.message : 'Driver checks couldn’t be loaded.'}</p>;
  if (!drivers.data?.length) return <p className="text-xs text-muted-foreground">No drivers on this booking yet.</p>;
  return (
    <ul className="space-y-0.5 text-xs">
      {drivers.data.map((d, i) => (
        <li key={i} className={d.cleared ? 'text-success' : 'text-warning'}>
          {d.cleared ? '✓' : '!'} {d.name}{d.isRenter ? ' (renter)' : ''}: {d.label}{d.ageVerified ? '' : ' · age not verified'}
        </li>
      ))}
      {drivers.data.some((d) => !d.cleared) && <li className="text-muted-foreground">Do not hand over the keys to anyone who isn’t verified.</li>}
    </ul>
  );
}

function BookingDocuments({ id }: { id: string }) {
  const docs = useWheelbaseBookingDocuments(id);
  if (docs.isLoading) return <Skeleton className="h-5 w-48" />;
  if (docs.isError) return <p className="text-xs text-destructive">{docs.error instanceof ApiError ? docs.error.message : 'Documents couldn’t be loaded.'}</p>;
  if (!docs.data?.length) return <p className="text-xs text-muted-foreground">Wheelbase adds the receipt, agreement and condition forms as the trip moves on.</p>;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {docs.data.map((d) => (
        <li key={d.type}>
          <a href={d.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline"><FileText className="h-3.5 w-3.5" />{d.label}</a>
        </li>
      ))}
    </ul>
  );
}

const isDraft = (b: MyHubWheelbaseBooking) => b.state === 'pending' && /draft/i.test(b.status);

const COPY: Record<WheelbaseAction, { title: string; label: string; done: string; destructive: boolean; detail: string }> = {
  approve: { title: 'Approve this request?', label: 'Approve', done: 'Approved', destructive: false, detail: 'Wheelbase emails the guest to pay and sign.' },
  decline: { title: 'Decline this request?', label: 'Decline', done: 'Declined', destructive: true, detail: 'Wheelbase tells the guest it was declined.' },
  cancel: { title: 'Cancel this trip?', label: 'Cancel trip', done: 'Cancelled', destructive: true, detail: 'Wheelbase applies the car’s cancellation policy to any refund and emails the guest.' },
};

/** The city's Wheelbase bookings: the hub answers requests and cancels trips here. */
const dayText = (d: string) => new Date(d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

export function HubWheelbaseBookings({ carName }: { carName: (vehicleId?: string) => string | undefined }) {
  const q = useMyHubWheelbaseBookings();
  const [openDocs, setOpenDocs] = useState<string | null>(null);
  const act = useWheelbaseBookingAction();
  const ext = useExtensionDecision();
  const confirm = useConfirm();
  const toast = useToast();
  const waiting = q.data?.filter((b) => b.state === 'pending' && !isDraft(b)).length ?? 0;
  const extensions = q.data?.filter((b) => b.extension?.status === 'requested').length ?? 0;

  const answerExtension = async (b: MyHubWheelbaseBooking, action: 'done' | 'decline') => {
    const until = b.extension ? dayText(b.extension.end) : '';
    const { ok, reason } = await confirm(
      action === 'done'
        ? { title: 'Extended in Wheelbase?', description: `Change the return date to ${until} in the Wheelbase dashboard first (the guest pays the difference there). We then check Wheelbase and tell the guest.`, confirmLabel: 'Check and confirm', cancelLabel: 'Not yet' }
        : { title: 'Decline this extension?', description: 'The guest returns the car on the original date. They are told at once.', confirmLabel: 'Decline extension', cancelLabel: 'Keep it', tone: 'destructive', reason: { label: 'Note to the guest (optional)' } },
    );
    if (!ok) return;
    ext.mutate(
      { id: b._id, action, note: reason?.trim() || undefined },
      {
        onSuccess: () => toast({ tone: 'success', title: action === 'done' ? 'Trip extended' : 'Extension declined', description: 'The guest has been told.' }),
        onError: (e) => toast({ tone: 'error', title: 'Not done yet', description: e instanceof ApiError ? e.message : 'Try again in a moment.' }),
      },
    );
  };

  const ask = async (b: MyHubWheelbaseBooking, action: WheelbaseAction) => {
    const c = COPY[action];
    const { ok, reason } = await confirm({
      title: c.title,
      description: `${b.renterName || 'The guest'}, ${reservationDates(b.period.start, b.period.end)}. ${c.detail}`,
      confirmLabel: c.label,
      cancelLabel: 'Keep it',
      tone: c.destructive ? 'destructive' : 'default',
      reason: action === 'approve' ? undefined : { label: 'Note to the guest (optional)' },
    });
    if (!ok) return;
    act.mutate(
      { id: b._id, action, reason: reason.trim() || undefined },
      {
        onSuccess: () => toast({ tone: 'success', title: c.done, description: 'Wheelbase has emailed the guest.' }),
        onError: (e) => toast({ tone: 'error', title: 'Wheelbase said no', description: e instanceof ApiError ? e.message : 'Try again, or use the Wheelbase dashboard.' }),
      },
    );
  };

  return (
    <Card>
      <CardHeader><CardTitle>Wheelbase bookings</CardTitle></CardHeader>
      <CardContent>
        {q.isLoading ? (
          <Skeleton className="h-24 w-full" />
        ) : q.isError ? (
          <ErrorState message="We couldn’t load your Wheelbase bookings." retry={() => void q.refetch()} />
        ) : !q.data?.length ? (
          <p className="text-sm text-muted-foreground">No Wheelbase bookings yet. Trips guests book on your cars appear here on their own.</p>
        ) : (
          <>
            <p className="pb-2 text-sm text-muted-foreground">Guests book on CrossCubes and pay through Wheelbase, which insures every trip. Approved trips block the car’s dates and count in your monthly statement once they end.</p>
            {extensions > 0 && (
              <p role="status" className="pb-2 text-sm font-medium text-warning">
                {extensions} guest{extensions === 1 ? ' wants' : 's want'} to extend their trip. Extend it in the Wheelbase dashboard, then confirm here.
              </p>
            )}
            {waiting > 0 && (
              <p role="status" className="pb-3 text-sm font-medium text-warning">
                {waiting} request{waiting === 1 ? '' : 's'} waiting for your answer. Wheelbase lets unanswered requests expire.
              </p>
            )}
            <ul className="divide-y divide-border rounded-lg border border-border">
              {q.data.map((b) => {
                const m = b.money;
                const busy = act.isPending && act.variables?.id === b._id;
                return (
                  <li key={b._id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">
                        {carName(b.vehicleId) ?? b.listingName ?? 'Car'}
                        {b.renterName ? <span className="text-muted-foreground"> · {b.renterName}</span> : null}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground tabular-nums">
                        {reservationDates(b.period.start, b.period.end)}{tripHours(b) ? ` (${tripHours(b)})` : ''} · {reservationAmount(m?.totalCents ?? b.amountCents, b.currency)}
                        {b.mileage?.used ? ` · ${b.mileage.used} miles` : ''}
                        {m?.paidCents ? ` · paid ${reservationAmount(m.paidCents, b.currency)}` : ''}
                        {moneySummary(b.moneyEntries, b.currency) ? ` · ${moneySummary(b.moneyEntries, b.currency)}` : m?.refundedCents ? ` · refunded ${reservationAmount(m.refundedCents, b.currency)}` : ''}
                        {b.userId ? ' · booked on CrossCubes' : ''} · #{b._id}
                      </span>
                    </span>
                    {isDraft(b) ? <Badge tone="muted">Checkout not finished</Badge> : <Badge tone={RESERVATION_TONE[b.state]}>{RESERVATION_LABEL[b.state]}</Badge>}
                    {(() => { const t = (b.state === 'pending' || b.state === 'active') ? tripTimeIssue(b) : null; return t ? <Badge tone={t.kind === 'zero' ? 'destructive' : 'warning'}>{t.text}</Badge> : null; })()}
                    {datesChangedInCheckout(b) && <Badge tone="warning">Dates changed in checkout</Badge>}
                    {b.extendsId && <Badge tone="muted">Extra days for #{b.extendsId}: no handover</Badge>}
                    {b.extension && b.extension.status !== 'cancelled' && (
                      <Badge tone={b.extension.status === 'requested' ? 'warning' : b.extension.status === 'declined' ? 'muted' : 'success'}>
                        {b.extension.status === 'requested' ? 'Extension asked' : b.extension.status === 'booked' ? 'Extension in checkout' : b.extension.status === 'done' ? 'Extended' : 'Extension declined'} to {dayText(b.extension.end)}
                      </Badge>
                    )}
                    {b.extension?.status === 'requested' && (
                      <span className="flex gap-2">
                        <Button size="sm" loading={ext.isPending && ext.variables?.id === b._id && ext.variables.action === 'done'} onClick={() => void answerExtension(b, 'done')}>Done in Wheelbase</Button>
                        <Button size="sm" variant="outline" disabled={ext.isPending && ext.variables?.id === b._id} onClick={() => void answerExtension(b, 'decline')}>Decline</Button>
                      </span>
                    )}
                    {(() => { const d = depositLabel(b.deposit); return d ? <Badge tone={d.tone}>{d.text}</Badge> : null; })()}
                    {b.claim?.status && b.claim.status !== 'closed' && (
                      <Badge tone={b.claim.status === 'reported' ? 'destructive' : 'warning'}>Claim: {CLAIM_LABEL[b.claim.status]}</Badge>
                    )}
                    {(b.state === 'active' || (b.state === 'pending' && !isDraft(b))) && b.driverCheck && (
                      b.driverCheck.cleared ? <Badge tone="success">Licence verified</Badge> : <Badge tone="warning">Licence not verified</Badge>
                    )}
                    {b.state === 'pending' && !isDraft(b) && (
                      <span className="flex gap-2">
                        <Button
                          size="sm"
                          loading={busy}
                          disabled={tripTimeIssue(b)?.kind === 'zero'}
                          title={tripTimeIssue(b)?.kind === 'zero' ? 'The return time is at or before pickup. Decline with a note, or change the return in Wheelbase first.' : undefined}
                          onClick={() => void ask(b, 'approve')}
                        >
                          Approve
                        </Button>
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void ask(b, 'decline')}>Decline</Button>
                      </span>
                    )}
                    {b.state === 'active' && (
                      <Button size="sm" variant="ghost" loading={busy} onClick={() => void ask(b, 'cancel')}>Cancel</Button>
                    )}
                    {!isDraft(b) && (
                      <button type="button" className="text-xs font-medium text-primary underline-offset-2 hover:underline" aria-expanded={openDocs === b._id} onClick={() => setOpenDocs((d) => (d === b._id ? null : b._id))}>
                        Money, drivers, documents & damage
                      </button>
                    )}
                    {openDocs === b._id && (
                      <div className="basis-full space-y-2 rounded-md bg-muted/40 p-3">
                        <div className="space-y-1">
                          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Money</p>
                          <MoneyTimeline entries={b.moneyEntries ?? []} currency={b.currency} />
                        </div>
                        <BookingDrivers id={b._id} />
                        <BookingDocuments id={b._id} />
                        <BookingClaim b={b} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}

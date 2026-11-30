'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldCheck, Lock, Truck, Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/types';
import { cn } from '@/lib/utils/cn';
import { useAuthStore } from '@/features/auth/store';
import { usePlatformConfig, leadMinutes, bookingsOpen } from '@/features/platform/config';
import { TripDatesField } from '@/features/vehicles/components/trip-dates-field';
import { accountApi } from '@/features/account/api';
import { ContactStep } from '@/features/account/booking-readiness';
import { wheelbaseApi, type TripChoice, type WbDeliveryAddress } from './api';

const day = (iso: string) => (iso ? iso.slice(0, 10) : '');
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const EMPTY_ADDRESS: WbDeliveryAddress = { line_1: '', line_2: '', city: '', state: '', zip: '' };
const addressReady = (a: WbDeliveryAddress) => !!a.line_1.trim() && !!a.city.trim() && /^[A-Za-z]{2}$/.test(a.state.trim()) && /^\d{5}$/.test(a.zip.trim());

/** Every calendar day inside Wheelbase's taken ranges, so the picker can grey them out. */
function takenDays(ranges: { start: string; end: string }[]): Set<string> {
  const out = new Set<string>();
  for (const r of ranges) {
    for (let t = Date.parse(`${r.start}T12:00:00Z`), last = Date.parse(`${r.end}T12:00:00Z`); t <= last; t += 86_400_000) out.add(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** The car page's booking box: Wheelbase prices the trip live; the guest pays, signs and is checked on Wheelbase. */
export function WheelbaseBookPanel({ vehicleId, advanceNoticeHours, initialStart, initialEnd }: { vehicleId: string; advanceNoticeHours: number; initialStart?: string; initialEnd?: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const status = useAuthStore((s) => s.status);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [insuranceId, setInsuranceId] = useState<string | undefined>();
  const [addons, setAddons] = useState<Record<number, number>>({});
  const [codeDraft, setCodeDraft] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState<string | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [deliver, setDeliver] = useState(false);
  const [address, setAddress] = useState<WbDeliveryAddress>(EMPTY_ADDRESS);
  const [deliveryTo, setDeliveryTo] = useState<WbDeliveryAddress | null>(null);
  const [guest, setGuest] = useState({ firstName: '', lastName: '', phone: '' });
  const qc = useQueryClient();
  // Same query the session uses, so the account is read once.
  const me = useQuery({ queryKey: ['me'], queryFn: () => accountApi.me(), enabled: status === 'authenticated', staleTime: 60_000 });
  const needs = {
    firstName: !!me.data && !me.data.firstName?.trim(),
    lastName: !!me.data && !me.data.lastName?.trim(),
    phone: !!me.data && !me.data.phone?.trim(),
    email: !!me.data && me.data.emailVerified === false,
  };
  const detailsReady = (!needs.firstName || !!guest.firstName.trim()) && (!needs.lastName || !!guest.lastName.trim());
  const platform = usePlatformConfig();
  const open = bookingsOpen(platform.data);
  const terms = platform.data?.legal;
  const earliest = new Date(Date.now() + leadMinutes(platform.data, advanceNoticeHours) * 60_000);

  // Dates come back from sign-in in the address; otherwise from the search the guest arrived with.
  useEffect(() => {
    const s = params.get('start') ?? initialStart ?? '';
    const e = params.get('end') ?? initialEnd ?? '';
    if (DAY.test(s) && DAY.test(e) && e > s) {
      setStart(`${s}T12:00`);
      setEnd(`${e}T12:00`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vehicleId]);

  const options = useQuery({ queryKey: ['wb-options', vehicleId], queryFn: () => wheelbaseApi.options(vehicleId), staleTime: 10 * 60_000 });
  const blocked = useMemo(() => takenDays(options.data?.unavailable ?? []), [options.data]);

  const choice: TripChoice = {
    vehicleId,
    start: day(start),
    end: day(end),
    ...(insuranceId ? { insuranceOptionId: insuranceId } : {}),
    ...(Object.keys(addons).length ? { addons: Object.entries(addons).map(([id, quantity]) => ({ id: Number(id), quantity })) } : {}),
    ...(code ? { discountCode: code } : {}),
    ...(deliver && deliveryTo ? { delivery: { address: { ...deliveryTo, line_2: deliveryTo.line_2 || undefined, state: deliveryTo.state.toUpperCase() } } } : {}),
    ...(terms?.termsVersion ? { acceptedTermsVersion: terms.termsVersion } : {}),
  };
  const hasPlans = !!options.data?.insurance.length;
  // The guest chooses their own protection; nothing is priced until they have.
  const ready = DAY.test(choice.start) && DAY.test(choice.end) && choice.end > choice.start && !options.isLoading && (!deliver || !!deliveryTo) && (!hasPlans || !!insuranceId);
  const quote = useQuery({
    queryKey: ['wb-quote', { ...choice, acceptedTermsVersion: undefined }],
    queryFn: () => wheelbaseApi.quote(choice),
    enabled: ready,
    staleTime: 60_000,
    retry: false,
  });

  const guestPatch = Object.fromEntries(
    (['firstName', 'lastName', 'phone'] as const).filter((k) => needs[k] && guest[k].trim()).map((k) => [k, guest[k].trim()]),
  );
  const book = useMutation({
    mutationFn: () => wheelbaseApi.book({ ...choice, ...(Object.keys(guestPatch).length ? { guest: guestPatch } : {}) }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['me'] }),
    onSuccess: (r) => {
      if (r.checkoutUrl) window.location.assign(r.checkoutUrl);
      else setSent(r.reservationId);
    },
  });

  const onBook = () => {
    if (status !== 'authenticated') {
      const back = `/vehicles/${vehicleId}?start=${choice.start}&end=${choice.end}`;
      router.push(`/login?next=${encodeURIComponent(back)}`);
      return;
    }
    book.mutate();
  };

  const err = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');
  const q = quote.data;
  const reserve = q?.payment?.reserve?.amount;

  if (sent) {
    return (
      <div role="status" className="space-y-3 rounded-lg border border-border bg-card p-5">
        <p className="text-lg font-semibold">Request sent</p>
        <p className="text-sm text-muted-foreground">We’ve asked for this car for your dates. You’ll get an email from Wheelbase, our booking and insurance partner, with a link to pay and sign. Your trip is in My bookings.</p>
        <Button onClick={() => router.push('/bookings')}>Go to My bookings</Button>
      </div>
    );
  }

  return (
    <div id="book" className="scroll-mt-24 space-y-5 rounded-lg border border-border bg-card p-5 shadow-sm">
      {options.data?.prices.day && (
        <p className="text-sm text-muted-foreground">
          <span className="text-2xl font-bold text-foreground">{options.data.prices.day.display}</span> / day
          {options.data.prices.week ? ` · ${options.data.prices.week.display} / week` : ''}
        </p>
      )}
      <div className="rounded-md border border-border">
        <TripDatesField dateOnly start={start} end={end} onChange={(s, e) => { setStart(s); setEnd(e); }} earliest={earliest} blocked={blocked} />
      </div>
      {blocked.size > 0 && <p className="-mt-3 text-xs text-muted-foreground">Crossed-out days are already booked.</p>}

      {options.data?.delivery && (
        <section aria-labelledby="wb-delivery" className="space-y-2">
          <h3 id="wb-delivery" className="text-sm font-semibold">Pickup or delivery</h3>
          <div role="radiogroup" className="grid grid-cols-2 gap-2 text-sm">
            {([[false, 'Pick up'], [true, 'Deliver to me']] as const).map(([value, label]) => (
              <label key={label} className={cn('flex cursor-pointer items-center gap-2 rounded-md border p-2.5', deliver === value ? 'border-primary bg-primary/5' : 'border-border')}>
                <input type="radio" name="wb-delivery" checked={deliver === value} onChange={() => setDeliver(value)} />
                {value ? <Truck className="h-4 w-4" /> : null}
                {label}
              </label>
            ))}
          </div>
          {deliver && (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (addressReady(address)) setDeliveryTo({ ...address });
              }}
            >
              <Input aria-label="Street address" placeholder="Street address" autoComplete="address-line1" value={address.line_1} maxLength={120} onChange={(e) => setAddress((a) => ({ ...a, line_1: e.target.value }))} />
              <Input aria-label="Apartment, suite (optional)" placeholder="Apt, suite (optional)" autoComplete="address-line2" value={address.line_2} maxLength={120} onChange={(e) => setAddress((a) => ({ ...a, line_2: e.target.value }))} />
              <div className="grid grid-cols-[1fr_4.5rem_6rem] gap-2">
                <Input aria-label="City" placeholder="City" autoComplete="address-level2" value={address.city} maxLength={80} onChange={(e) => setAddress((a) => ({ ...a, city: e.target.value }))} />
                <Input aria-label="State" placeholder="TX" autoComplete="address-level1" value={address.state} maxLength={2} onChange={(e) => setAddress((a) => ({ ...a, state: e.target.value }))} />
                <Input aria-label="ZIP code" placeholder="ZIP" inputMode="numeric" autoComplete="postal-code" value={address.zip} maxLength={5} onChange={(e) => setAddress((a) => ({ ...a, zip: e.target.value.replace(/\D/g, '') }))} />
              </div>
              <Button type="submit" variant="outline" className="w-full" disabled={!addressReady(address)}>
                {deliveryTo ? 'Update delivery price' : 'Get delivery price'}
              </Button>
              <p className="text-xs text-muted-foreground">
                {options.data.delivery.tiers.map((t) => `${t.perUnit.value ? `${t.perUnit.display}/${options.data!.delivery!.unit}` : 'free'}${t.upTo ? ` up to ${t.upTo} ${options.data!.delivery!.unit}s` : ' after that'}`).join(' · ')}
              </p>
            </form>
          )}
        </section>
      )}

      <section aria-labelledby="wb-protection">
        <h3 id="wb-protection" className="text-sm font-semibold">Choose your protection</h3>
        <p className="mb-2 text-xs text-muted-foreground">Every trip is insured through Wheelbase. Pick the plan that suits you.</p>
        {options.isLoading ? (
          <Skeleton className="h-20 w-full" />
        ) : options.isError ? (
          <p className="text-sm text-destructive">{err(options.error)}</p>
        ) : (
          <div role="radiogroup" className="space-y-2">
            {options.data?.insurance.map((o) => (
              <label key={o.id} className={cn('flex cursor-pointer gap-3 rounded-md border p-3 text-sm transition-colors', insuranceId === o.id ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/40')}>
                <input type="radio" name="wb-protection" className="mt-1" checked={insuranceId === o.id} onChange={() => setInsuranceId(o.id)} />
                <span className="min-w-0 flex-1">
                  <span className="flex justify-between gap-2 font-medium">
                    <span>{o.name}</span>
                    <span>{o.pricePerDay.value ? `${o.pricePerDay.display}/day` : 'Included'}</span>
                  </span>
                  <span className="block text-muted-foreground">{o.deductible.value > 0 ? `Deductible ${o.deductible.display}` : 'No deductible'}</span>
                  {/roamly/i.test(o.name) && (
                    // Wheelbase's checkout enforces this but the API does not say so, so guests are told before they choose it.
                    <span className="mt-1.5 block rounded bg-warning/10 px-2 py-1 text-xs text-warning">
                      For travellers: only if your home is more than 100 miles from pickup. Covers damage to the car, not liability, so you’ll need your own liability insurance.
                    </span>
                  )}
                  {o.features.length > 0 && (
                    <ul className="mt-1.5 space-y-0.5 text-xs text-muted-foreground">
                      {o.features.filter((f) => f.category !== 'Deductible').map((f) => {
                        const detail = f.items.map((i) => i.name).filter(Boolean).join(', ');
                        return <li key={f.category} className="flex gap-1.5"><Check className="mt-0.5 h-3 w-3 shrink-0 text-success" />{f.category}{detail ? `: ${detail}` : ''}</li>;
                      })}
                    </ul>
                  )}
                </span>
              </label>
            ))}
          </div>
        )}
      </section>

      {!!options.data?.addons.length && (
        <section aria-labelledby="wb-extras">
          <h3 id="wb-extras" className="mb-2 text-sm font-semibold">Extras</h3>
          <div className="space-y-2">
            {options.data.addons.map((a) => (
              <label key={a.id} className="flex cursor-pointer items-start gap-3 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={!!addons[a.id]}
                  onChange={(e) => setAddons((prev) => {
                    const next = { ...prev };
                    if (e.target.checked) next[a.id] = 1;
                    else delete next[a.id];
                    return next;
                  })}
                />
                <span className="flex-1">
                  {a.name}
                  <span className="block text-muted-foreground">{a.percent ? `${Math.round(a.percent * 100)}% of rental` : `${a.price.display}${a.daily ? '/day' : ''}`}</span>
                </span>
              </label>
            ))}
          </div>
        </section>
      )}

      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setCode(codeDraft.trim()); }}>
        <Input aria-label="Promo code" placeholder="Promo code" value={codeDraft} onChange={(e) => setCodeDraft(e.target.value)} maxLength={40} />
        <Button type="submit" variant="outline" disabled={!codeDraft.trim()}>Apply</Button>
      </form>

      <section aria-live="polite" className="space-y-1.5 text-sm">
        {!ready ? (
          <p className="text-muted-foreground">
            {!(DAY.test(choice.start) && DAY.test(choice.end)) ? 'Choose your dates to see the full price.' : hasPlans && !insuranceId ? 'Choose a protection plan to see the full price.' : deliver && !deliveryTo ? 'Add the delivery address to see the full price.' : 'Choose your dates to see the full price.'}
          </p>
        ) : quote.isLoading ? (
          <Skeleton className="h-28 w-full" />
        ) : quote.isError ? (
          <p className="text-destructive">{err(quote.error)}</p>
        ) : q ? (
          <>
            {q.line_items.filter((l) => l.amount.value > 0).map((l, i) => (
              <div key={i} className="flex justify-between gap-3">
                <span className="text-muted-foreground">{l.type === 'rental' ? `${l.quantity} day${l.quantity === 1 ? '' : 's'}` : l.name}</span>
                <span>{l.amount.display}</span>
              </div>
            ))}
            {q.totals.discount.value > 0 && (
              <div className="flex justify-between text-success"><span>Discount</span><span>−{q.totals.discount.display}</span></div>
            )}
            {q.taxes.map((t, i) => (
              <div key={`t${i}`} className="flex justify-between"><span className="text-muted-foreground">{t.name}</span><span>{t.amount.display}</span></div>
            ))}
            {q.discount?.message && <p className="text-xs text-muted-foreground">{q.discount.message}</p>}
            <div className="flex justify-between border-t border-border pt-2 text-base font-semibold">
              <span>Total</span>
              <span>{q.totals.total.display}</span>
            </div>
            {q.totals.security_deposit.value > 0 && (
              <p className="text-xs text-muted-foreground">Plus a refundable {q.totals.security_deposit.display} security deposit.</p>
            )}
            {reserve && reserve.value > 0 && reserve.value < q.totals.total.value && (
              <p className="text-xs text-muted-foreground">{reserve.display} due now to hold the trip; the rest is charged before pickup.</p>
            )}
            <p className="text-xs text-muted-foreground">Wheelbase may add required extras at checkout, such as roadside assistance. You’ll see the final total before you pay.</p>
            {(q.trip_details?.mileage_included || q.trip_details?.check_in_time) && (
              <p className="text-xs text-muted-foreground">
                {[q.trip_details?.mileage_included ? `${q.trip_details.mileage_included} miles included` : '', q.trip_details?.check_in_time ? `pickup ${q.trip_details.check_in_time.display}` : '', q.trip_details?.check_out_time ? `return ${q.trip_details.check_out_time.display}` : '']
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
          </>
        ) : null}
      </section>

      {terms?.termsVersion && (
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          <span>
            I agree to the CrossCubes{' '}
            <a href={terms.termsUrl} target="_blank" rel="noreferrer" className="underline">Terms &amp; Conditions</a>.
          </span>
        </label>
      )}
      {status === 'authenticated' && (needs.firstName || needs.lastName || needs.phone || needs.email) && (
        <section aria-labelledby="wb-you" className="space-y-2 rounded-md border border-border p-3">
          <h3 id="wb-you" className="text-sm font-semibold">Your details</h3>
          <p className="text-xs text-muted-foreground">Asked once and saved to your account. Wheelbase uses them for your rental agreement.</p>
          {(needs.firstName || needs.lastName) && (
            <div className="grid grid-cols-2 gap-2">
              {needs.firstName && <Input aria-label="First name" placeholder="First name" autoComplete="given-name" maxLength={60} value={guest.firstName} onChange={(e) => setGuest((g) => ({ ...g, firstName: e.target.value }))} />}
              {needs.lastName && <Input aria-label="Last name" placeholder="Last name" autoComplete="family-name" maxLength={60} value={guest.lastName} onChange={(e) => setGuest((g) => ({ ...g, lastName: e.target.value }))} />}
            </div>
          )}
          {needs.phone && <Input aria-label="Mobile number (optional)" placeholder="Mobile number (optional)" type="tel" autoComplete="tel" maxLength={20} value={guest.phone} onChange={(e) => setGuest((g) => ({ ...g, phone: e.target.value }))} />}
          {needs.email && <ContactStep channel="email" onDone={() => void qc.invalidateQueries({ queryKey: ['me'] })} />}
        </section>
      )}
      {book.isError && <p role="alert" className="text-sm text-destructive">{err(book.error)}</p>}
      {!open.open && <p role="status" className="text-sm text-muted-foreground">{open.message}</p>}
      <Button className="w-full" size="lg" disabled={!open.open || !q || quote.isFetching || (!!terms?.termsVersion && !agreed) || (status === 'authenticated' && !detailsReady)} loading={book.isPending} onClick={onBook}>
        {status === 'authenticated' ? 'Book this car' : 'Sign in to book'}
      </Button>

      <div className="space-y-1.5 text-xs text-muted-foreground">
        <p className="flex gap-2"><Lock className="h-3.5 w-3.5 shrink-0" />Next you’ll pay, sign the rental agreement and confirm your driver’s licence on Wheelbase, our booking and insurance partner.</p>
        <p className="flex gap-2"><ShieldCheck className="h-3.5 w-3.5 shrink-0" />Every trip is insured through Wheelbase. Your trip shows in My bookings.</p>
      </div>
    </div>
  );
}

export type InsuranceStatus = 'approved' | 'not_approved' | 'not_linked' | 'missing';

export const INSURANCE_LABEL: Record<InsuranceStatus, string> = {
  approved: 'Insured',
  not_approved: 'Not approved',
  not_linked: 'Not linked',
  missing: 'Missing from Wheelbase',
};

export const INSURANCE_TONE: Record<InsuranceStatus, 'success' | 'warning' | 'destructive' | 'muted'> = {
  approved: 'success',
  not_approved: 'destructive',
  not_linked: 'warning',
  missing: 'warning',
};

/** What the status means for a person running the car, in one sentence. */
export const INSURANCE_HELP: Record<InsuranceStatus, string> = {
  approved: 'Wheelbase has approved its insurance.',
  not_approved: 'Wheelbase hasn’t approved its insurance yet.',
  not_linked: 'Not linked to its Wheelbase listing yet.',
  missing: 'Its listing is no longer in the Wheelbase account.',
};

export type ReservationState = 'pending' | 'active' | 'completed' | 'cancelled';

export const RESERVATION_LABEL: Record<ReservationState, string> = {
  pending: 'Requested',
  active: 'Booked',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

export const RESERVATION_TONE: Record<ReservationState, 'success' | 'muted' | 'warning' | 'default'> = {
  pending: 'default',
  active: 'success',
  completed: 'muted',
  cancelled: 'warning',
};

const dayOf = (d: string) => d.slice(0, 10);
/** Pickup and return on the same day: a 0-hour trip Wheelbase charges as one day. */
export const isSameDayTrip = (p: { start: string; end: string }) => dayOf(p.start) === dayOf(p.end);
/** The trip's dates were edited in Wheelbase's checkout after the guest picked them on CrossCubes. */
export const datesChangedInCheckout = (r: { bookedPeriod?: { start: string; end: string }; period: { start: string; end: string } }) =>
  !!r.bookedPeriod && (dayOf(r.bookedPeriod.start) !== dayOf(r.period.start) || dayOf(r.bookedPeriod.end) !== dayOf(r.period.end));

export interface DepositState { status: string; amountCents: number; claimedCents: number; outstanding: boolean; overdue?: boolean }
/** A deposit in words, and how urgent it is: claimed money, an overdue release, a hold, or done. */
export function depositLabel(d: DepositState | null | undefined): { text: string; tone: 'destructive' | 'warning' | 'default' | 'muted' } | null {
  if (!d || !d.amountCents) return null;
  const usd = (c: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(c / 100);
  if (d.claimedCents > 0) return { text: `Deposit: ${usd(d.claimedCents)} claimed`, tone: 'destructive' };
  if (d.overdue) return { text: `Deposit ${usd(d.amountCents)} overdue for release`, tone: 'warning' };
  if (d.outstanding) return { text: `Deposit ${usd(d.amountCents)} held`, tone: 'default' };
  return { text: `Deposit ${usd(d.amountCents)} ${/release/i.test(d.status) ? 'released' : d.status}`, tone: 'muted' };
}

export const reservationAmount = (cents: number | undefined, currency: string) =>
  cents === undefined ? '–' : (cents / 100).toLocaleString('en-US', { style: 'currency', currency: currency || 'USD' });

export const reservationDates = (start: string, end: string) => {
  const f = (d: string) => new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return `${f(start)} – ${f(end)}`;
};

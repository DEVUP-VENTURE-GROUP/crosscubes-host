import { createHash } from 'node:crypto';
import { ConflictError, ExternalServiceError, ForbiddenError, NotFoundError, ValidationError } from '../../../core/errors/app-error';
import { logger } from '../../../infrastructure/logging/logger';
import { VehicleModel, type VehicleDoc } from '../../vehicles/infrastructure/vehicle.model';
import { UserModel } from '../../users/infrastructure/user.model';
import { platformConfigService } from '../../platform-config/application/platform-config.service';
import { hubService } from '../../hubs/application/hub.service';
import { hostService } from '../../hosts/application/host.service';
import { documentComplianceService } from '../../documents/application/document-compliance.service';
import { vehicleLifecycleService } from '../../vehicles/application/vehicle-lifecycle.service';
import { userService } from '../../users/application/user.service';
import { userRepository } from '../../users/infrastructure/user.repository';
import { eligibilityService } from '../../bookings/application/eligibility.service';
import { riskService, type RiskContextInput } from '../../risk/application/risk.service';
import { wheelbaseApi, wheelbaseApiConfigured, WheelbaseApiError, type Money, type WbBooking, type WbDelivery, type WbPaymentEntry, type WbPayoutEntry, type WbQuote } from '../infrastructure/wheelbase-api.client';
import { WheelbaseSyncStateModel } from '../infrastructure/wheelbase-sync-state.model';
import { WheelbaseReservationModel, type MoneyEntry, type WheelbaseMoney, type WheelbaseReservationDoc } from '../infrastructure/wheelbase-reservation.model';
import { wheelbaseReservationService, reservationState, isDraft, isSameDay, isZeroHour, datesChanged, extensionBlocker } from './wheelbase-reservation.service';
import { isInsuredForBooking, wheelbaseInsuranceService } from './wheelbase-insurance.service';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TRIP_DAYS = 365;

const cents = (m?: Money | null) => (m && Number.isFinite(m.value) ? Math.round(m.value) : 0);

// Line types that are the car's own earnings; protection plans and e-signature ('service') and Wheelbase's fee ('service_fee') are not.
const CAR_EARNINGS = new Set(['rental', 'prep_fee', 'delivery', 'mileage', 'generator', 'fuel', 'add_on', 'other']);

/** What the car earned on a trip: its own line items less any discount. Undefined when the read had no line items. */
export function revenueCents(b: Pick<WbBooking, 'line_items' | 'totals'>): number | undefined {
  if (!b.line_items) return undefined;
  const earned = b.line_items.filter((l) => CAR_EARNINGS.has(l.type)).reduce((sum, l) => sum + cents(l.amount), 0);
  return Math.max(0, earned - cents(b.totals?.discount));
}

export function moneyOf(b: Pick<WbBooking, 'totals' | 'payment' | 'line_items'>): WheelbaseMoney | undefined {
  if (!b.totals) return undefined;
  const revenue = revenueCents(b);
  return {
    subtotalCents: cents(b.totals.subtotal),
    taxCents: cents(b.totals.tax_total),
    depositCents: cents(b.totals.security_deposit),
    totalCents: cents(b.totals.total),
    ...(b.payment ? { paidCents: cents(b.payment.total_paid), balanceCents: cents(b.payment.balance) } : {}),
    ...(revenue !== undefined ? { revenueCents: revenue } : {}),
  };
}

const isDeposit = (p: Pick<WbPaymentEntry, 'type'>) => p.type.startsWith('security_deposit');

/** Money returned to the guest from what they paid: what each charge says was refunded, or else the settled refunds. A released deposit is not a refund. */
export function refundedCents(payments: WbPaymentEntry[]): number {
  const charges = payments.filter((p) => !isDeposit(p) && p.type !== 'refund' && p.refunded);
  if (charges.length) return charges.reduce((sum, p) => sum + cents(p.refunded), 0);
  return payments.filter((p) => p.type === 'refund' && !p.scheduled && /complete|succeed|settled/i.test(p.status)).reduce((sum, p) => sum + cents(p.amount), 0);
}

const PAYMENT_LABEL: Record<string, string> = {
  booking_charge: 'Booking payment',
  reservation_charge: 'Reservation payment',
  remainder_charge: 'Remaining balance',
  cash_fee_charge: 'Cash handling fee',
  security_deposit_charge: 'Security deposit',
  security_deposit_refund: 'Deposit released',
  refund: 'Refund',
  payout: 'Payout to the dealer',
};
const day = (d?: string | null) => (d ? new Date(d.length === 10 ? `${d}T12:00:00Z` : d) : undefined);
const words = (t: string) => t.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/** Every charge, refund, deposit and payout on a booking, newest first, in words staff and guests can read. */
export function moneyEntries(payments: WbPaymentEntry[], payouts: WbPayoutEntry[] = []): MoneyEntry[] {
  const out: MoneyEntry[] = payments.map((p) => {
    const kind: MoneyEntry['kind'] = p.type === 'security_deposit_charge' ? 'deposit_hold' : p.type === 'security_deposit_refund' ? 'deposit_release' : p.type === 'refund' ? 'refund' : p.type.endsWith('_charge') ? 'charge' : 'other';
    const refunded = cents(p.refunded);
    return {
      id: p.id,
      kind,
      type: p.type,
      label: p.description?.trim() || PAYMENT_LABEL[p.type] || words(p.type),
      status: p.status,
      scheduled: !!p.scheduled,
      amountCents: cents(p.amount),
      ...(refunded ? { refundedCents: refunded } : {}),
      ...(p.due_date ? { dueAt: day(p.due_date) } : {}),
      ...(p.charged_at || p.created_at ? { at: day(p.charged_at ?? p.created_at) } : {}),
      ...(p.method?.last_four ? { card: `${p.method.brand ? words(p.method.brand) : 'Card'} ending ${p.method.last_four}` } : {}),
    };
  });
  for (const p of payouts) {
    if (!cents(p.amount)) continue;
    out.push({
      id: p.id, kind: 'payout', type: 'payout', label: PAYMENT_LABEL.payout, status: p.status, scheduled: false, amountCents: cents(p.amount),
      ...(p.deposited_at ? { at: day(p.deposited_at) } : {}),
      ...(p.expected_deposit_date ? { expectedAt: day(p.expected_deposit_date) } : {}),
    });
  }
  const when = (e: MoneyEntry) => (e.at ?? e.dueAt ?? e.expectedAt)?.getTime() ?? 0;
  return out.sort((a, b) => when(b) - when(a));
}

/** Money paid out to the dealer's bank: completed payouts only. */
export function payoutCents(payouts: WbPayoutEntry[] = []): number {
  return payouts.filter((p) => /complete|paid|deposited/i.test(p.status)).reduce((sum, p) => sum + cents(p.amount), 0);
}

/**
 * Refunds and payouts for a paid booking, from one payments read. A failed read keeps what was known, so a slow
 * Wheelbase never wipes figures; an unpaid booking needs no read.
 */
type MoneyFlows = Partial<Pick<WheelbaseMoney, 'refundedCents' | 'payoutCents' | 'scheduledCents' | 'nextChargeAt' | 'depositReleasedCents'>> & { entries?: MoneyEntry[] };

async function moneyFlows(id: string, paid: boolean, known?: WheelbaseMoney): Promise<MoneyFlows> {
  if (!paid) return { refundedCents: 0, payoutCents: 0 };
  try {
    const r = await wheelbaseApi.payments(Number(id));
    const later = r.payments.filter((p) => p.scheduled && !isDeposit(p) && p.type !== 'refund' && /schedul|pending/i.test(p.status));
    const next = later.map((p) => day(p.due_date)?.getTime()).filter((t): t is number => !!t).sort((a, b) => a - b)[0];
    return {
      refundedCents: refundedCents(r.payments),
      payoutCents: payoutCents(r.payouts),
      scheduledCents: later.reduce((sum, p) => sum + cents(p.amount), 0),
      ...(next ? { nextChargeAt: new Date(next) } : {}),
      depositReleasedCents: r.payments.filter((p) => p.type === 'security_deposit_refund' && !p.scheduled).reduce((sum, p) => sum + cents(p.amount), 0),
      entries: moneyEntries(r.payments, r.payouts),
    };
  } catch {
    return { refundedCents: known?.refundedCents, payoutCents: known?.payoutCents };
  }
}

const withFlows = (money: WheelbaseMoney | undefined, flows: MoneyFlows): WheelbaseMoney | undefined => {
  if (!money) return undefined;
  const { entries: _entries, ...numbers } = flows;
  const out: WheelbaseMoney = { ...money };
  for (const [k, v] of Object.entries(numbers)) if (v !== undefined) (out as unknown as Record<string, unknown>)[k] = v;
  return out;
};
const entriesOf = (flows: MoneyFlows) => (flows.entries ? { moneyEntries: flows.entries } : {});

const FULL_READ_MS = 24 * 3_600_000;
const BOOKED = new Set(['active', 'completed']);
// Opening My bookings or the hub list re-reads open bookings straight from Wheelbase, bounded so a page view stays cheap.
const INSTANT_MAX = 25;
const MONEY_FILL_MAX = 25;
const WATCH_DAYS = 3;
const WATCH_MAX = 20;
const WATCH_EVERY_MS = 50_000;
const LIVE_POLL_MS = 5_000;
const LIVE_MAX = 10;
const LIVE_EVERY_MS = 60_000;
const LIVE_CONCURRENCY = 2;
// Finished trips older than this do not change, so reads between the daily full read skip them.
const RECENT_DAYS = 60;
const FULL_READ_PAGES = 200;
const PAYMENT_CONCURRENCY = 4;

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

/** One Partner API booking in the shape the reservations store keeps. */
export function fromApi(b: WbBooking) {
  const start = b.dates?.start_date ?? b.start_date ?? '';
  const end = b.dates?.end_date ?? b.end_date ?? '';
  const name = [b.renter?.first_name, b.renter?.last_name].filter(Boolean).join(' ').trim();
  return {
    input: {
      reservationId: String(b.id),
      rentalId: String(b.listing?.id ?? ''),
      status: b.status,
      from: new Date(`${start}T12:00:00Z`),
      to: new Date(`${end}T12:00:00Z`),
      currency: (b.totals?.total.currency ?? 'USD').toUpperCase(),
      renterName: name ? name.slice(0, 120) : undefined,
      updatedAt: b.updated_at ? new Date(b.updated_at) : undefined,
      amount: undefined,
    },
    extra: {
      money: moneyOf(b),
      sourceCreatedAt: b.created_at ? new Date(b.created_at) : undefined,
      listingName: b.listing?.name?.slice(0, 200),
    },
    valid: !!b.listing?.id && DAY.test(start) && DAY.test(end) && end >= start,
  };
}

function assertTrip(start: string, end: string): void {
  if (!DAY.test(start) || !DAY.test(end)) throw new ValidationError('Choose pickup and return dates.');
  if (end <= start) throw new ValidationError('Return must be after pickup.');
  // A day of slack so a guest west of UTC can still pick their own today.
  const earliest = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  if (start < earliest) throw new ValidationError('Pickup can’t be in the past.');
  if ((Date.parse(end) - Date.parse(start)) / 86_400_000 > MAX_TRIP_DAYS) throw new ValidationError('Trips can be at most a year long.');
}

/** Turns a Wheelbase refusal into words a guest can act on; anything unexpected stays a generic upstream error. */
export function guestError(err: unknown, fallback: string): never {
  if (err instanceof WheelbaseApiError && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403) {
    throw new ConflictError(err.upstreamMessage || fallback, 'WHEELBASE_REFUSED');
  }
  if (err instanceof WheelbaseApiError || err instanceof ExternalServiceError) {
    logger.warn({ err: (err as Error).message }, 'wheelbase api call failed');
    throw new ExternalServiceError(fallback);
  }
  throw err;
}

/** The car a guest may book here: listed, verified, insured, and tied to a Wheelbase listing. */
async function bookableCar(vehicleId: string): Promise<VehicleDoc & { wheelbase: { rentalId: number } }> {
  const { insurance } = await platformConfigService.get();
  const v = await VehicleModel.findOne({ _id: vehicleId, deletedAt: null }).lean<VehicleDoc>();
  if (!v) throw new NotFoundError('Vehicle');
  const ok = v.status === 'listed' && v.verificationStatus === 'verified' && isInsuredForBooking(v.wheelbase, insurance.requireApproved) && !!v.wheelbase?.rentalId;
  if (!ok) throw new ConflictError('This car isn’t available to book right now. Please choose another car.', 'NOT_BOOKABLE');
  return v as VehicleDoc & { wheelbase: { rentalId: number } };
}

function assertConfigured(): void {
  if (!wheelbaseApiConfigured()) throw new ConflictError('Booking on CrossCubes isn’t switched on yet.', 'WHEELBASE_API_OFF');
}

export interface BookInput {
  vehicleId: string;
  start: string;
  end: string;
  insuranceOptionId?: string;
  addons?: { id: number; quantity: number }[];
  discountCode?: string;
  /** The Terms version the guest ticked; must be the current one. */
  acceptedTermsVersion?: string;
  /** Deliver to this address instead of pickup at the car's location; Wheelbase prices the fee. */
  delivery?: WbDelivery;
  /** The guest's name and mobile, asked for in the booking box when the account lacks them; saved to the account. */
  guest?: { firstName?: string; lastName?: string; phone?: string };
}

const deliveryOf = (input: BookInput) => (input.delivery ? { delivery: { ...input.delivery, address: { country: 'US', ...input.delivery.address } } } : {});
const AVAILABILITY_DAYS = 365;

/** Who is booking and from where, for the risk check and the Terms record. */
export type BookingContext = Omit<RiskContextInput, 'userId' | 'context'>;

/** The car's minimum trip length for these dates, from Wheelbase's own quote (it applies any minimum-stay rule). */
async function assertMinimumStay(listingId: number, input: BookInput): Promise<void> {
  // A quote Wheelbase cannot give leaves the check to Wheelbase itself when the booking is created.
  let q: Awaited<ReturnType<typeof wheelbaseApi.quote>> | null = null;
  try {
    q = await wheelbaseApi.quote({ listing_id: listingId, start_date: input.start, end_date: input.end });
  } catch {
    q = null;
  }
  const min = q?.trip_details?.minimum_days ?? 0;
  const nights = q?.dates?.duration_nights ?? 0;
  if (min > 1 && nights > 0 && nights < min) throw new ConflictError(`This car needs a trip of at least ${min} days for these dates.`, 'MINIMUM_STAY');
}

async function hostUserId(hostId: string): Promise<string | null> {
  try {
    return (await hostService.getById(hostId)).userId;
  } catch {
    return null;
  }
}

/**
 * Every rule a CrossCubes booking has always had, checked before Wheelbase is asked: bookings switched on, the car and
 * its city able to take a trip, the guest allowed to book it, and the risk check. Dates, prices and the ID check are
 * Wheelbase's, so they are not repeated here.
 */
async function assertMayBook(userId: string, car: VehicleDoc, input: BookInput, ctx: BookingContext): Promise<void> {
  const cfg = await platformConfigService.get();
  if (cfg.booking.guestBookingsEnabled === false) {
    throw new ConflictError(cfg.booking.guestBookingsPausedMessage || 'We’re not taking new bookings right now. Please check back soon.', 'BOOKINGS_PAUSED');
  }
  if (input.acceptedTermsVersion !== cfg.legal.termsVersion) {
    throw new ConflictError('Please review and accept the current Terms & Conditions to continue.', 'TERMS_OUTDATED');
  }
  if (!car.hubId || !(await hubService.isLive(car.hubId))) throw new ConflictError('We’re not taking bookings in this area yet.', 'HUB_NOT_LIVE');
  if (await documentComplianceService.hasExpiredMandatoryDoc(car._id)) {
    throw new ConflictError('This car is temporarily unavailable while its documents are renewed.', 'DOCS_EXPIRED');
  }
  if (!(await vehicleLifecycleService.isOperableForBooking(car._id))) throw new ConflictError('This car is temporarily out of service.', 'VEHICLE_OUT_OF_SERVICE');
  if (car.hostId && userId === (await hostUserId(car.hostId))) throw new ForbiddenError('You cannot book your own vehicle');

  const start = new Date(`${input.start}T12:00:00Z`);
  // Wheelbase hands cars over at midday local time, so notice is measured to the end of the pickup day at the latest.
  const noticeMinutes = Math.max(cfg.booking.minLeadMinutes, (car.listing?.advanceNoticeHours ?? 0) * 60);
  if (noticeMinutes > 0 && new Date(`${input.start}T23:59:59Z`).getTime() < Date.now() + noticeMinutes * 60_000) {
    const label = noticeMinutes % 60 === 0 ? `${noticeMinutes / 60} hour${noticeMinutes === 60 ? '' : 's'}` : `${noticeMinutes} minutes`;
    throw new ConflictError(`This car must be booked at least ${label} before pickup. Pick a later date.`, 'ADVANCE_NOTICE');
  }

  // Unfinished checkouts are not requests, so abandoning one never uses up the guest's allowance.
  const open = await WheelbaseReservationModel.countDocuments({ userId, state: 'pending', status: { $not: /draft/i } });
  if (open >= cfg.booking.maxOpenPendingPerGuest) {
    throw new ConflictError('You have too many booking requests waiting. Finish or cancel one before requesting another.', 'TOO_MANY_OPEN_REQUESTS');
  }
  // Address, birth date and licence are collected and checked by Wheelbase at checkout, so the old CrossCubes profile gate is not repeated here.
  const eligibility = await eligibilityService.evaluate(userId, new Date(`${input.end}T12:00:00Z`));
  if (!eligibility.canRequest) throw new ForbiddenError('This account cannot book. Contact support.');
  if (eligibility.blockers.includes('email_unverified')) throw new ConflictError('Confirm your email address to book.', 'EMAIL_UNVERIFIED');
  await wheelbaseInsuranceService.assertInsurable(car._id, userId, start);

  const risk = await riskService.evaluate({ userId, context: 'booking', ...ctx });
  // Deliberately vague: naming the signal that caught someone tunes their next attempt.
  if (risk.action === 'deny') throw new ForbiddenError('We could not complete this booking. Contact support.');
  if (risk.action === 'review') {
    await userRepository.setStatus(userId, 'under_review', { reason: `Risk review (score ${risk.score}) at booking`, by: 'system' });
    throw new ForbiddenError('We need to check a few things before confirming this booking. We will be in touch shortly.');
  }
}

const splitName = (u: { name?: string; firstName?: string; lastName?: string }) => {
  const parts = (u.name ?? '').trim().split(/\s+/).filter(Boolean);
  const first = (u.firstName ?? '').trim() || parts[0] || '';
  const last = (u.lastName ?? '').trim() || (parts.length > 1 ? parts.slice(1).join(' ') : '');
  return { first: first.slice(0, 100), last: last.slice(0, 100) };
};

const OPEN_STATES = ['pending', 'active'] as const;

// Wheelbase's driver verification states, in words a guest or a city can act on.
const DRIVER_STATUS: Record<string, string> = {
  driver_verified: 'Licence verified',
  pending_invitation: 'Not started: the driver has not opened the verification invite yet',
  waiting_on_renter: 'Waiting for the driver to finish verification',
  under_review: 'Being reviewed by Wheelbase',
  driver_failed: 'Verification failed',
  not_verified: 'Not verified',
};

export interface TripDriver {
  name: string;
  isRenter: boolean;
  cleared: boolean;
  status: string;
  label: string;
  ageVerified: boolean;
}

/** Reads who may drive and stores whether all of them are cleared; a driver is cleared only at driver_verified. */
async function readDrivers(reservationId: string, now = new Date()): Promise<TripDriver[]> {
  const rows = await wheelbaseApi.drivers(Number(reservationId));
  const drivers = rows.map((d) => ({
    name: [d.first_name, d.last_name].filter(Boolean).join(' ').trim() || 'Driver',
    isRenter: d.is_renter,
    cleared: d.verification_status === 'driver_verified',
    status: d.verification_status,
    label: DRIVER_STATUS[d.verification_status] ?? d.verification_status.replace(/_/g, ' '),
    ageVerified: d.age_verified,
  }));
  await WheelbaseReservationModel.updateOne({ _id: reservationId }, { $set: { driverCheck: { cleared: drivers.length > 0 && drivers.every((d) => d.cleared), checkedAt: now } } });
  return drivers;
}

type WbTime = { value: string; display: string } | string | null | undefined;
const timeText = (t: WbTime): string | null => (!t ? null : typeof t === 'string' ? t : t.display || t.value || null);

/** Pickup hours as plain text per day, only for days the dealer actually set; null when none are set. */
export function pickupHours(hours: Record<string, { closed: boolean; open: WbTime; close: WbTime }> | undefined): Record<string, { closed: boolean; open: string | null; close: string | null }> | null {
  if (!hours) return null;
  const out: Record<string, { closed: boolean; open: string | null; close: string | null }> = {};
  for (const [day, h] of Object.entries(hours)) {
    const open = timeText(h?.open);
    const close = timeText(h?.close);
    if (h?.closed || (open && close)) out[day.toLowerCase()] = { closed: !!h?.closed, open, close };
  }
  return Object.keys(out).length ? out : null;
}

const GUEST_DOCS = new Map([
  ['receipt', 'Receipt'],
  ['contract', 'Rental agreement'],
  ['insurance_binder', 'Insurance certificate'],
  ['protection_packages', 'Protection details'],
  ['pre_arrival_checklist', 'Before pickup checklist'],
  ['departure_form', 'Pickup condition form'],
  ['return_form', 'Return condition form'],
  ['claims_form', 'Damage claim form'],
]);

/** The guest's and the city's view of a booking's money: everything except what Wheelbase pays out to the dealer. */
export const guestEntries = (entries?: MoneyEntry[]) => (entries ?? []).filter((e) => e.kind !== 'payout');

function guestView(r: WheelbaseReservationDoc, car?: Pick<VehicleDoc, '_id' | 'photos' | 'make' | 'model' | 'year'>) {
  return {
    id: r._id,
    vehicleId: r.vehicleId ?? null,
    car: car ? `${car.year} ${car.make} ${car.model}` : (r.listingName ?? 'Your car'),
    photoUrl: car?.photos?.[0]?.url ?? null,
    start: r.period.start.toISOString().slice(0, 10),
    end: r.period.end.toISOString().slice(0, 10),
    status: r.status,
    state: r.state,
    checkoutOpen: r.state === 'pending' && isDraft(r.status),
    zeroHour: isZeroHour(r),
    times: r.times ?? null,
    mileage: r.mileage ?? null,
    licenceCleared: r.driverCheck ? r.driverCheck.cleared : null,
    deposit: r.deposit ? { status: r.deposit.status, amountCents: r.deposit.amountCents, claimedCents: r.deposit.claimedCents, outstanding: r.deposit.outstanding } : null,
    datesChanged: datesChanged(r),
    bookedStart: r.bookedPeriod ? r.bookedPeriod.start.toISOString().slice(0, 10) : null,
    bookedEnd: r.bookedPeriod ? r.bookedPeriod.end.toISOString().slice(0, 10) : null,
    currency: r.currency,
    money: r.money ?? null,
    canPay: (OPEN_STATES as readonly string[]).includes(r.state) && (r.money?.balanceCents ?? 1) > 0,
    extendsId: r.extendsId ?? null,
    extension: r.extension ? { end: r.extension.end.toISOString().slice(0, 10), status: r.extension.status, via: r.extension.via, note: r.extension.note ?? null, bookingId: r.extension.bookingId ?? null } : null,
    canExtend: !extensionBlocker(r),
    moneyEntries: guestEntries(r.moneyEntries),
  };
}

export const wheelbaseBookingService = {
  configured: wheelbaseApiConfigured,

  /**
   * Copies Wheelbase bookings into CrossCubes. Every booking once a day; in between only trips starting in the last
   * 60 days or later, since older finished trips do not change. Unchanged bookings are skipped with one database read
   * for the whole batch, and payments are fetched only for changed bookings that have money on them.
   */
  /**
   * Copies every booking's security deposit state from Wheelbase's deposit report, in one write. Needs the Reports
   * permission; without it this quietly does nothing, so an older key keeps working.
   */
  async syncDeposits(now = new Date()): Promise<number | null> {
    if (!wheelbaseApiConfigured()) return null;
    let rows: Awaited<ReturnType<typeof wheelbaseApi.securityDeposits>>;
    try {
      rows = await wheelbaseApi.securityDeposits();
    } catch (err) {
      if (err instanceof WheelbaseApiError && err.status === 403) return null;
      throw err;
    }
    if (!rows.length) return 0;
    await WheelbaseReservationModel.bulkWrite(
      rows.map((d) => ({
        updateOne: {
          filter: { _id: String(d.booking.id) },
          update: {
            $set: {
              deposit: {
                status: d.status,
                amountCents: cents(d.amount),
                claimedCents: cents(d.claimed_amount),
                outstanding: d.outstanding,
                overdue: d.overdue,
                daysHeld: d.days_held,
                readAt: now,
              },
            },
          },
        },
      })),
      { ordered: false },
    );
    return rows.length;
  },

  /**
   * From Wheelbase's booking report: each trip's pickup and return times and mileage, and, for a booking made on
   * Wheelbase directly, the CrossCubes account with the same confirmed email, so it shows in that guest's My bookings.
   * Recent and upcoming trips on every read; all time on the first. Needs Reports; skipped quietly without it.
   */
  async syncBookingDetails(now = new Date()): Promise<number | null> {
    if (!wheelbaseApiConfigured()) return null;
    const state = await WheelbaseSyncStateModel.findById('wheelbase').select('lastDetailsFullAt').lean<{ lastDetailsFullAt?: Date }>();
    const from = state?.lastDetailsFullAt ? new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10) : '2020-01-01';
    let rows: Awaited<ReturnType<typeof wheelbaseApi.bookingReport>>;
    try {
      rows = await wheelbaseApi.bookingReport(from);
    } catch (err) {
      if (err instanceof WheelbaseApiError && err.status === 403) return null;
      throw err;
    }
    const ids = rows.map((r) => String(r.id));
    const unlinked = new Set(
      (await WheelbaseReservationModel.find({ _id: { $in: ids }, userId: { $exists: false } }).select('_id').lean<{ _id: string }[]>()).map((r) => r._id),
    );
    const emails = [...new Set(rows.filter((r) => unlinked.has(String(r.id)) && r.renter?.email).map((r) => r.renter!.email!.trim().toLowerCase()))];
    // Only a confirmed email links a booking, so nobody sees another person's trip by signing up with their address.
    const accounts = new Map(
      (emails.length ? await UserModel.find({ email: { $in: emails }, emailVerified: true, deletedAt: null }).select('_id email').lean<{ _id: string; email: string }[]>() : []).map((u) => [u.email.toLowerCase(), u._id]),
    );
    const ops = rows.map((r) => {
      const $set: Record<string, unknown> = {};
      const st = r.dates?.start_time?.value;
      const et = r.dates?.end_time?.value;
      if (st && et) $set.times = { start: st.slice(0, 5), end: et.slice(0, 5) };
      if (r.usage) $set.mileage = { out: r.usage.mileage_out ?? 0, in: r.usage.mileage_in ?? 0, used: r.usage.mileage_used ?? 0 };
      const owner = unlinked.has(String(r.id)) && r.renter?.email ? accounts.get(r.renter.email.trim().toLowerCase()) : undefined;
      if (owner) $set.userId = owner;
      return { updateOne: { filter: { _id: String(r.id) }, update: { $set } } };
    }).filter((o) => Object.keys(o.updateOne.update.$set).length);
    if (ops.length) await WheelbaseReservationModel.bulkWrite(ops, { ordered: false });
    if (!state?.lastDetailsFullAt) await WheelbaseSyncStateModel.updateOne({ _id: 'wheelbase' }, { $set: { lastDetailsFullAt: now } }, { upsert: true });

    // With times known, a 0-hour CrossCubes request can now be corrected.
    const zero = await WheelbaseReservationModel.find({ _id: { $in: ids }, state: 'pending', userId: { $exists: true }, sameDayFixAt: { $exists: false }, 'times.start': { $exists: true } })
      .select('_id period times')
      .lean<Pick<WheelbaseReservationDoc, '_id' | 'period' | 'times'>[]>();
    for (const r of zero) if (isZeroHour(r)) await this.fixSameDay(r._id, now);
    return rows.length;
  },

  async syncBookings(now = new Date()): Promise<{ bookings: number; changed: number; full: boolean } | null> {
    if (!wheelbaseApiConfigured()) return null;
    const state = await WheelbaseSyncStateModel.findById('wheelbase').select('lastBookingsFullAt').lean<{ lastBookingsFullAt?: Date }>();
    const full = !state?.lastBookingsFullAt || now.getTime() - new Date(state.lastBookingsFullAt).getTime() >= FULL_READ_MS;
    const startFrom = new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10);
    const rows = await wheelbaseApi.listBookings(full ? { maxPages: FULL_READ_PAGES } : { startFrom });

    const parsed = rows.map(fromApi).filter((r) => r.valid);
    const known = new Map(
      (await WheelbaseReservationModel.find({ _id: { $in: parsed.map((r) => r.input.reservationId) } }).select('status state sourceUpdatedAt money').lean<Pick<WheelbaseReservationDoc, '_id' | 'status' | 'state' | 'sourceUpdatedAt' | 'money'>[]>())
        .map((r) => [r._id, r]),
    );
    const changed = parsed.filter(({ input, extra }) => {
      const k = known.get(input.reservationId);
      // A paid booking whose refunds were never read, or a booked trip whose earnings were never read, is read once, so older trips fill in too.
      const refundsUnread = (extra.money?.paidCents ?? k?.money?.paidCents ?? 0) > 0 && (k?.money?.refundedCents === undefined || k?.money?.payoutCents === undefined);
      const earningsUnread = BOOKED.has(reservationState(input.status)) && k?.money?.revenueCents === undefined;
      return !k || refundsUnread || earningsUnread || k.status !== input.status || !k.sourceUpdatedAt || !input.updatedAt || +new Date(k.sourceUpdatedAt) !== +input.updatedAt;
    });

    await mapLimit(changed, PAYMENT_CONCURRENCY, async ({ input, extra }) => {
      try {
        // The list has no line items, so a booked trip's earnings come from reading that one booking.
        if (BOOKED.has(reservationState(input.status))) {
          const full = await wheelbaseApi.getBooking(Number(input.reservationId)).catch(() => null);
          const fullMoney = full ? moneyOf(full) : undefined;
          if (fullMoney) extra = { ...extra, money: { ...extra.money, ...fullMoney } };
        }
        const hadMoney = (extra.money?.paidCents ?? 0) > 0 || (known.get(input.reservationId)?.money?.paidCents ?? 0) > 0;
        // A failed payments read keeps the last known refund rather than failing the booking.
        const flows = await moneyFlows(input.reservationId, hadMoney, known.get(input.reservationId)?.money);
        await wheelbaseReservationService.ingest(input, { ...extra, money: withFlows(extra.money, flows), ...entriesOf(flows) }, now);
      } catch (err) {
        logger.warn({ reservationId: input.reservationId, err: (err as Error).message }, 'wheelbase booking ingest failed');
      }
    });
    if (full) await WheelbaseSyncStateModel.updateOne({ _id: 'wheelbase' }, { $set: { lastBookingsFullAt: now } }, { upsert: true });
    return { bookings: rows.length, changed: changed.length, full };
  },

  /** Everything Wheelbase offers on this car for the booking box: protection, extras, delivery, prices, pickup place and taken days. */
  async options(vehicleId: string) {
    assertConfigured();
    const car = await bookableCar(vehicleId);
    const id = car.wheelbase.rentalId;
    const from = new Date().toISOString().slice(0, 10);
    const to = new Date(Date.now() + AVAILABILITY_DAYS * 86_400_000).toISOString().slice(0, 10);
    try {
      const [insurance, addons, listing, availability, locations] = await Promise.all([
        wheelbaseApi.insuranceOptions(id),
        wheelbaseApi.addons(id),
        wheelbaseApi.listing(id),
        wheelbaseApi.availability(id, from, to),
        // Pickup hours are a nicety; the box still works without them.
        wheelbaseApi.locations().catch(() => []),
      ]);
      const place = listing.location?.id ? locations.find((l) => l.id === listing.location!.id) : undefined;
      return {
        insurance: insurance
          .sort((a, b) => a.tier - b.tier)
          .map((o) => ({ id: o.id, name: o.name, isDefault: o.is_default, description: o.description, disclaimer: o.disclaimer, pricePerDay: o.price_per_day, deductible: o.deductible, features: o.features })),
        addons: addons.map((a) => ({ id: a.id, name: a.name, description: a.description, price: a.price, daily: a.daily, percent: a.pricing_type === 'percent_of_rental' ? a.percent : 0, maxQuantity: a.max_quantity })),
        delivery: listing.delivery?.available
          ? { unit: listing.delivery.unit, included: listing.delivery.included, includedPeriod: listing.delivery.included_period, tiers: listing.delivery.tiers.map((t) => ({ upTo: t.up_to, perUnit: t.per_unit, minimumFee: t.minimum_fee })) }
          : null,
        prices: { day: listing.prices?.day ?? null, week: listing.prices?.week ?? null, month: listing.prices?.month ?? null },
        securityDeposit: listing.security_deposit?.value ? listing.security_deposit : null,
        instantBook: listing.instant_book === true,
        rating: listing.rating ?? null,
        reviewsCount: listing.reviews_count ?? 0,
        pickup: listing.location ? { name: listing.location.name, city: listing.location.city, state: listing.location.state, hours: pickupHours(place?.hours?.pickup) } : null,
        unavailable: availability.unavailable.map((u) => ({ start: u.start_date.slice(0, 10), end: u.end_date.slice(0, 10) })),
      };
    } catch (err) {
      return guestError(err, 'This car’s booking details couldn’t be loaded. Please try again.');
    }
  },

  /** Wheelbase's full price for the trip. Reserves nothing. */
  async quote(input: BookInput): Promise<WbQuote> {
    assertConfigured();
    assertTrip(input.start, input.end);
    const car = await bookableCar(input.vehicleId);
    try {
      return await wheelbaseApi.quote({
        listing_id: car.wheelbase.rentalId,
        start_date: input.start,
        end_date: input.end,
        ...(input.insuranceOptionId ? { insurance_option_id: input.insuranceOptionId } : {}),
        ...(input.addons?.length ? { addons: input.addons } : {}),
        ...(input.discountCode ? { discount_code: input.discountCode } : {}),
        ...deliveryOf(input),
      });
    } catch (err) {
      return guestError(err, 'The price couldn’t be worked out. Please try again.');
    }
  },

  /**
   * Places the guest's request in Wheelbase under their own customer record and returns the Wheelbase checkout,
   * where they pay, sign and are checked. Asking twice for the same trip returns the same booking.
   */
  async book(userId: string, input: BookInput, ctx: BookingContext = {}): Promise<{ reservationId: string; checkoutUrl: string | null }> {
    assertConfigured();
    assertTrip(input.start, input.end);
    const car = await bookableCar(input.vehicleId);
    // Details typed in the booking box fill the account once, so the guest is never sent away to a profile page.
    const patch = Object.fromEntries(Object.entries(input.guest ?? {}).map(([k, v]) => [k, v?.trim()]).filter(([, v]) => v));
    if (Object.keys(patch).length) await userService.updateProfile(userId, patch);
    const user = await UserModel.findById(userId).select('name firstName lastName email phone dateOfBirth').lean<{
      name?: string; firstName?: string; lastName?: string; email?: string; phone?: string; dateOfBirth?: string;
    }>();
    if (!user) throw new NotFoundError('User');
    if (!user.email) throw new ConflictError('Add your email address to book.', 'EMAIL_REQUIRED');
    const { first, last } = splitName(user);
    if (!first || !last) throw new ConflictError('Add your first and last name to book.', 'NAME_REQUIRED');

    const start = new Date(`${input.start}T12:00:00Z`);
    const end = new Date(`${input.end}T12:00:00Z`);
    // A double click or a retry reopens the guest's own request for the same trip instead of making a second one.
    const open = await WheelbaseReservationModel.findOne({ userId, rentalId: car.wheelbase.rentalId, 'period.start': start, 'period.end': end, state: { $in: OPEN_STATES } }).lean<WheelbaseReservationDoc>();
    if (open) return { reservationId: open._id, checkoutUrl: await this.linkFor(open) };
    await assertMayBook(userId, car, input, ctx);
    await assertMinimumStay(car.wheelbase.rentalId, input);
    const { legal } = await platformConfigService.get();

    // Earlier closed requests for the same trip are counted in, so asking again after a decline is a new booking, not a replay of the old one.
    const earlier = await WheelbaseReservationModel.countDocuments({ userId, rentalId: car.wheelbase.rentalId, 'period.start': start, 'period.end': end });
    const key = createHash('sha256')
      .update([userId, car.wheelbase.rentalId, input.start, input.end, input.insuranceOptionId ?? '', JSON.stringify(input.addons ?? []), input.discountCode ?? '', JSON.stringify(input.delivery ?? null), earlier].join('|'))
      .digest('hex');
    let booking: WbBooking;
    let customerId: number;
    try {
      const customer = await wheelbaseApi.upsertCustomer({
        first_name: first,
        last_name: last,
        email: user.email,
        ...(user.phone ? { phone: user.phone.slice(0, 30) } : {}),
        ...(user.dateOfBirth && DAY.test(user.dateOfBirth) ? { birthdate: user.dateOfBirth } : {}),
      });
      customerId = customer.id;
      booking = await wheelbaseApi.createBooking(
        {
          listing_id: car.wheelbase.rentalId,
          start_date: input.start,
          end_date: input.end,
          customer_id: customer.id,
          ...(input.insuranceOptionId ? { insurance_option_id: input.insuranceOptionId } : {}),
          ...(input.addons?.length ? { addons: input.addons } : {}),
          ...(input.discountCode ? { discount_code: input.discountCode } : {}),
          ...deliveryOf(input),
        },
        key,
      );
    } catch (err) {
      return guestError(err, 'Your booking couldn’t be placed. Please try again.');
    }

    const { input: row, extra } = fromApi({ ...booking, listing: booking.listing ?? { id: car.wheelbase.rentalId, name: car.listing?.title ?? '' } });
    await wheelbaseReservationService.ingest(
      { ...row, from: start, to: end, rentalId: String(car.wheelbase.rentalId), renterName: `${first} ${last}`.slice(0, 120) },
      { ...extra, userId, customerId, sourceCreatedAt: new Date(), bookedPeriod: { start, end }, terms: { version: legal.termsVersion, acceptedAt: new Date(), ...(ctx.ip ? { ip: ctx.ip } : {}) } },
    );
    const saved = await WheelbaseReservationModel.findById(String(booking.id)).lean<WheelbaseReservationDoc>();
    return { reservationId: String(booking.id), checkoutUrl: saved ? await this.linkFor(saved) : null };
  },

  /** A fresh Wheelbase checkout link: the full checkout for a request, the payment step once approved. Null if Wheelbase refuses one. */
  async linkFor(r: WheelbaseReservationDoc): Promise<string | null> {
    try {
      const link = await wheelbaseApi.checkoutLink(Number(r._id), r.state === 'pending' ? 'booking' : 'payment');
      return /^https:\/\//.test(link.url) ? link.url : null;
    } catch (err) {
      logger.warn({ reservationId: r._id, err: (err as Error).message }, 'wheelbase checkout link refused');
      return null;
    }
  },

  /** The guest's own trips booked on CrossCubes, newest pickup first. */
  /**
   * A request whose return is the same day as pickup and at or before the pickup time (Wheelbase's checkout lets the
   * guest edit dates and times) is a 0-hour trip charged as one day; a same-day rental with real hours is left alone. For a booking made on CrossCubes that is still a request, the return moves to the next day at
   * the same time: the price does not change and the guest gets the day they pay for. Tried once per booking; confirmed
   * trips cannot be changed through the API, so the hub is shown the problem instead.
   */
  async fixSameDay(reservationId: string, now = new Date()): Promise<boolean> {
    if (!wheelbaseApiConfigured()) return false;
    // Claimed before calling Wheelbase, so two reads at once cannot both change the booking.
    const r = await WheelbaseReservationModel.findOneAndUpdate(
      { _id: reservationId, state: 'pending', userId: { $exists: true }, sameDayFixAt: { $exists: false }, 'times.start': { $exists: true } },
      { $set: { sameDayFixAt: now } },
      { new: false },
    ).lean<WheelbaseReservationDoc>();
    if (!r || !isZeroHour(r)) return false;
    const start = r.period.start.toISOString().slice(0, 10);
    const nextDay = new Date(Date.parse(`${start}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    try {
      const b = await wheelbaseApi.updateDates(Number(reservationId), { start_date: start, end_date: nextDay });
      const { input, extra, valid } = fromApi(b);
      if (valid) await wheelbaseReservationService.ingest(input, { ...extra, userId: r.userId }, now);
      logger.info({ reservationId, start, end: nextDay }, 'wheelbase same-day return moved to the next day');
      return valid && !isSameDay({ start: input.from, end: input.to });
    } catch (err) {
      logger.warn({ reservationId, err: (err as Error).message }, 'wheelbase same-day fix refused');
      return false;
    }
  },

  /**
   * Re-reads open bookings (requests, unfinished checkouts and confirmed trips) straight from Wheelbase, so a guest back
   * from checkout or a hub answering a request sees the current state without waiting for the scheduled read.
   */
  async refreshOpen(filter: { userId?: string; hubId?: string }, now = new Date()): Promise<number> {
    if (!wheelbaseApiConfigured() || (!filter.userId && !filter.hubId)) return 0;
    const due = await WheelbaseReservationModel.find({
      ...filter,
      state: { $in: OPEN_STATES },
      $or: [{ checkedAt: { $exists: false } }, { checkedAt: { $lt: new Date(now.getTime() - LIVE_EVERY_MS) } }],
    })
      .sort({ 'period.start': 1 })
      .limit(LIVE_MAX)
      .select('_id userId money')
      .lean<Pick<WheelbaseReservationDoc, '_id' | 'userId' | 'money'>[]>();
    await mapLimit(due, LIVE_CONCURRENCY, (r) => this.reread(r, now));
    if (due.length) await this.instantApprove(now).catch((err: Error) => logger.warn({ err: err.message }, 'wheelbase instant approve failed'));
    return due.length;
  },

  /** Paid bookings without a money record (read before records were kept) get one, a batch per sync, until all have it. */
  async fillMoneyRecords(): Promise<number> {
    if (!wheelbaseApiConfigured()) return 0;
    const due = await WheelbaseReservationModel.find({ 'money.paidCents': { $gt: 0 }, moneyEntries: { $exists: false } }).limit(MONEY_FILL_MAX).select('_id money').lean<Pick<WheelbaseReservationDoc, '_id' | 'money'>[]>();
    await mapLimit(due, PAYMENT_CONCURRENCY, async (r) => {
      const flows = await moneyFlows(r._id, true, r.money);
      if (!flows.entries) return;
      await WheelbaseReservationModel.updateOne({ _id: r._id }, { $set: { money: withFlows(r.money, flows), moneyEntries: flows.entries } });
    });
    return due.length;
  },

  /** Every minute: re-reads checkouts guests opened in the last days, so a guest who never comes back is still confirmed quickly. */
  async watchCheckouts(now = new Date()): Promise<number> {
    if (!wheelbaseApiConfigured()) return 0;
    const due = await WheelbaseReservationModel.find({
      state: 'pending',
      'acceptedTerms.acceptedAt': { $gte: new Date(now.getTime() - WATCH_DAYS * 86_400_000) },
      'period.end': { $gt: now },
      $or: [{ checkedAt: { $exists: false } }, { checkedAt: { $lt: new Date(now.getTime() - WATCH_EVERY_MS) } }],
    })
      .sort({ 'acceptedTerms.acceptedAt': -1 })
      .limit(WATCH_MAX)
      .select('_id userId money')
      .lean<Pick<WheelbaseReservationDoc, '_id' | 'userId' | 'money'>[]>();
    await mapLimit(due, LIVE_CONCURRENCY, (r) => this.reread(r, now));
    if (due.length) await this.instantApprove(now).catch((err: Error) => logger.warn({ err: err.message }, 'wheelbase instant approve failed'));
    return due.length;
  },

  /** One booking read straight from Wheelbase, at most every few seconds, for the guest waiting on our page during checkout. */
  async live(userId: string, reservationId: string, now = new Date()) {
    const r = await WheelbaseReservationModel.findOneAndUpdate(
      { _id: reservationId, userId, $or: [{ checkedAt: { $exists: false } }, { checkedAt: { $lt: new Date(now.getTime() - LIVE_POLL_MS) } }] },
      { $set: { checkedAt: now } },
      { new: false },
    ).select('_id userId money state').lean<Pick<WheelbaseReservationDoc, '_id' | 'userId' | 'money' | 'state'>>();
    if (r && r.state === 'pending' && wheelbaseApiConfigured()) {
      await this.reread(r, now);
      await this.instantApprove(now).catch((err: Error) => logger.warn({ err: err.message }, 'wheelbase instant approve failed'));
    }
    const row = await WheelbaseReservationModel.findOne({ _id: reservationId, userId }).lean<WheelbaseReservationDoc>();
    if (!row) throw new NotFoundError('Booking');
    const car = row.vehicleId ? await VehicleModel.findById(row.vehicleId).select('photos make model year').lean<Pick<VehicleDoc, '_id' | 'photos' | 'make' | 'model' | 'year'>>() : null;
    return guestView(row, car ?? undefined);
  },

  /** Re-reads one booking from Wheelbase and stores it; a failure leaves the last reading for the next try. */
  async reread(r: Pick<WheelbaseReservationDoc, '_id' | 'userId' | 'money'>, now = new Date()): Promise<void> {
    try {
      const b = await wheelbaseApi.getBooking(Number(r._id));
      const { input, extra, valid } = fromApi(b);
      if (valid) {
        const flows = await moneyFlows(r._id, (extra.money?.paidCents ?? 0) > 0, r.money);
        await wheelbaseReservationService.ingest(input, { ...extra, money: withFlows(extra.money, flows), ...entriesOf(flows), ...(r.userId ? { userId: r.userId } : {}) }, now);
        if (!isDraft(input.status)) await readDrivers(r._id, now).catch((err: Error) => logger.warn({ reservationId: r._id, err: err.message }, 'wheelbase drivers read failed'));
      }
    } catch (err) {
      logger.warn({ reservationId: r._id, err: (err as Error).message }, 'wheelbase booking re-read failed');
    }
    await WheelbaseReservationModel.updateOne({ _id: r._id }, { $set: { checkedAt: now } });
  },

  /**
   * Approves bookings guests finished on CrossCubes, so they are confirmed without waiting for the city. Each is
   * tried once; anything Wheelbase or our checks refuse (dates taken, a 0-hour trip) goes to the city as a request.
   */
  async instantApprove(now = new Date()): Promise<number> {
    if (!wheelbaseApiConfigured() || !(await platformConfigService.get()).insurance.instantBook) return 0;
    const due = await WheelbaseReservationModel.find({ state: 'pending', 'acceptedTerms.acceptedAt': { $exists: true }, instantTriedAt: { $exists: false }, 'period.end': { $gt: now } })
      .sort({ 'period.start': 1 })
      .limit(INSTANT_MAX)
      .select('_id status hubId vehicleId listingName period renterName')
      .lean<Pick<WheelbaseReservationDoc, '_id' | 'status' | 'hubId' | 'vehicleId' | 'listingName' | 'period' | 'renterName'>[]>();
    let approved = 0;
    for (const r of due) {
      if (isDraft(r.status)) continue;
      // The claim makes a sync and a page refresh running together approve a booking only once.
      const claim = await WheelbaseReservationModel.updateOne({ _id: r._id, instantTriedAt: { $exists: false } }, { $set: { instantTriedAt: now } });
      if (!claim.modifiedCount) continue;
      try {
        await this.act(r._id, 'approve');
        approved += 1;
      } catch (err) {
        logger.warn({ reservationId: r._id, err: (err as Error).message }, 'wheelbase instant approve refused; the city answers it');
        wheelbaseReservationService.alertRequest(r);
      }
    }
    return approved;
  },

  async mine(userId: string) {
    await this.refreshOpen({ userId });
    const rows = await WheelbaseReservationModel.find({ userId }).sort({ 'period.start': -1 }).limit(100).lean<WheelbaseReservationDoc[]>();
    const ids = [...new Set(rows.map((r) => r.vehicleId).filter((v): v is string => !!v))];
    const cars = new Map(
      (await VehicleModel.find({ _id: { $in: ids } }).select('photos make model year').lean<Pick<VehicleDoc, '_id' | 'photos' | 'make' | 'model' | 'year'>[]>()).map((c) => [c._id, c]),
    );
    return rows.map((r) => guestView(r, r.vehicleId ? cars.get(r.vehicleId) : undefined));
  },

  /** A new checkout link for the guest's own open trip. */
  async payLink(userId: string, reservationId: string): Promise<{ checkoutUrl: string }> {
    assertConfigured();
    const r = await WheelbaseReservationModel.findOne({ _id: reservationId, userId }).lean<WheelbaseReservationDoc>();
    if (!r) throw new NotFoundError('Booking');
    if (!(OPEN_STATES as readonly string[]).includes(r.state)) throw new ConflictError('This booking is closed.', 'BOOKING_CLOSED');
    const url = await this.linkFor(r);
    if (!url) throw new ExternalServiceError('Wheelbase couldn’t open the payment page just now. Please try again, or contact us.');
    return { checkoutUrl: url };
  },

  /** The guest's own papers from Wheelbase: receipt, rental agreement, insurance certificate. */
  async documents(scope: { userId: string } | { hubId: string }, reservationId: string) {
    assertConfigured();
    // The guest sees their own trip's papers, a city sees its own trips'; anything else looks like no booking.
    const r = await WheelbaseReservationModel.findOne({ _id: reservationId, ...scope }).lean<WheelbaseReservationDoc>();
    if (!r) throw new NotFoundError('Booking');
    try {
      const docs = await wheelbaseApi.documents(Number(reservationId));
      return docs.generated.filter((d) => GUEST_DOCS.has(d.type) && /^https:\/\//.test(d.url)).map((d) => ({ type: d.type, label: GUEST_DOCS.get(d.type)!, url: d.url }));
    } catch (err) {
      return guestError(err, 'Your documents couldn’t be loaded. Please try again.');
    }
  },

  /** Who may drive on the trip and whether Wheelbase has cleared each of them, for the guest who booked it or its city. */
  async drivers(scope: { userId: string } | { hubId: string }, reservationId: string): Promise<TripDriver[]> {
    assertConfigured();
    const r = await WheelbaseReservationModel.findOne({ _id: reservationId, ...scope }).select('_id').lean<{ _id: string }>();
    if (!r) throw new NotFoundError('Booking');
    try {
      return await readDrivers(reservationId);
    } catch (err) {
      return guestError(err, 'Driver checks couldn’t be loaded. Please try again.');
    }
  },

  /**
   * The guest moves their own request to other dates before the hub approves it. Wheelbase re-prices it; confirmed
   * trips cannot be changed through the API, so they are refused here with a clear reason.
   */
  async changeDates(userId: string, reservationId: string, input: { start: string; end: string }) {
    assertConfigured();
    assertTrip(input.start, input.end);
    const r = await WheelbaseReservationModel.findOne({ _id: reservationId, userId }).lean<WheelbaseReservationDoc>();
    if (!r) throw new NotFoundError('Booking');
    if (r.state !== 'pending') throw new ConflictError('Only a request that has not been approved yet can change dates. Contact us to change a confirmed trip.', 'NOT_PENDING');
    await assertMinimumStay(r.rentalId, { vehicleId: r.vehicleId ?? '', start: input.start, end: input.end });
    let b: WbBooking;
    try {
      b = await wheelbaseApi.updateDates(Number(reservationId), { start_date: input.start, end_date: input.end });
    } catch (err) {
      return guestError(err, 'Your dates couldn’t be changed. Please try again.');
    }
    const { input: row, extra, valid } = fromApi(b);
    const start = new Date(`${input.start}T12:00:00Z`);
    const end = new Date(`${input.end}T12:00:00Z`);
    // The new dates are the guest's own choice now, so they become what "dates changed in checkout" compares against.
    if (valid) await wheelbaseReservationService.ingest(row, { ...extra, userId, bookedPeriod: { start, end } });
    return (await this.mine(userId)).find((t) => t.id === reservationId) ?? null;
  },

  /** The guest withdraws their own request or cancels their trip; Wheelbase applies the car's cancellation policy to any refund. */
  async cancelMine(userId: string, reservationId: string, reason?: string) {
    const r = await WheelbaseReservationModel.findOne({ _id: reservationId, userId }).lean<WheelbaseReservationDoc>();
    if (!r) throw new NotFoundError('Booking');
    return this.act(reservationId, 'cancel', reason || (r.state === 'pending' ? 'Withdrawn by the guest on CrossCubes' : undefined));
  },

  /** Staff approve, decline or cancel a booking in Wheelbase; the guest is emailed by Wheelbase and the row refreshes at once. */
  async act(reservationId: string, action: 'approve' | 'decline' | 'cancel', reason?: string, scope: { hubId?: string } = {}) {
    assertConfigured();
    const r = await WheelbaseReservationModel.findById(reservationId).lean<WheelbaseReservationDoc>();
    // A city answers only its own bookings; another city's looks like no booking at all.
    if (!r || (scope.hubId && r.hubId !== scope.hubId)) throw new NotFoundError('Booking');
    if (action !== 'cancel' && (r.state !== 'pending' || isDraft(r.status))) {
      throw new ConflictError(isDraft(r.status) ? 'The guest hasn’t finished checkout yet, so there is nothing to answer.' : 'Only a request waiting for an answer can be approved or declined.', 'NOT_PENDING');
    }
    if (action === 'cancel' && r.state !== 'active' && r.state !== 'pending') throw new ConflictError('This booking is already closed.', 'BOOKING_CLOSED');
    if (action === 'approve' && isZeroHour(r)) {
      // A 0-hour trip is never approved: the guest pays a day but the agreement gives them no time. One fix is tried first.
      const fixed = await this.fixSameDay(reservationId);
      if (!fixed) {
        throw new ConflictError('The return time is at or before the pickup time on this request. Decline it with a note, or change the return date in Wheelbase first.', 'SAME_DAY_TRIP');
      }
    }
    let b: WbBooking;
    try {
      // Wheelbase cancels only confirmed trips; a request or unfinished checkout is ended by declining it.
      const call = action === 'cancel' && r.state === 'pending' ? 'decline' : action;
      await wheelbaseApi.transition(Number(reservationId), call, { ...(reason ? { reason } : {}), notify: true });
      b = await wheelbaseApi.getBooking(Number(reservationId));
    } catch (err) {
      if (err instanceof WheelbaseApiError && err.status >= 400 && err.status < 500) throw new ConflictError(err.upstreamMessage, 'WHEELBASE_REFUSED');
      throw err;
    }
    const { input, extra, valid } = fromApi(b);
    const flows = await moneyFlows(reservationId, (extra.money?.paidCents ?? 0) > 0, r.money);
    if (valid) await wheelbaseReservationService.ingest(input, { ...extra, money: withFlows(extra.money, flows), ...entriesOf(flows), ...(r.userId ? { userId: r.userId } : {}) });
    return { reservationId, status: b.status, state: reservationState(b.status) };
  },
};

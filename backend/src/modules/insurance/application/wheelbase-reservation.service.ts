import type { MoneyEntry } from '../infrastructure/wheelbase-reservation.model';
import { logger } from '../../../infrastructure/logging/logger';
import { VehicleModel } from '../../vehicles/infrastructure/vehicle.model';
import { HubModel } from '../../hubs/infrastructure/hub.model';
import { availabilityService } from '../../availability/application/availability.service';
import { notificationService } from '../../notifications/application/notification.service';
import { emit } from '../../../shared/events/event-bus';
import { platformConfigService } from '../../platform-config/application/platform-config.service';
import { EVENTS } from '../../../core/events/event-names';
import {
  WheelbaseReservationModel,
  type WheelbaseMoney,
  type WheelbaseReservationDoc,
  type WheelbaseReservationState,
} from '../infrastructure/wheelbase-reservation.model';

/** One Wheelbase booking as the reservations store keeps it; dates are calendar days held at midday UTC. */
export interface WheelbaseReservationInput {
  reservationId: string;
  rentalId: string;
  status: string;
  from: Date;
  to: Date;
  currency?: string;
  renterName?: string;
  updatedAt?: Date;
}

/** Wheelbase status words grouped by what they mean for the car's calendar and the money. */
export function reservationState(status: string): WheelbaseReservationState {
  const s = status.toLowerCase();
  if (/cancel|declin|expir|reject|void|withdr/.test(s)) return 'cancelled';
  if (/return|complet|finish|closed/.test(s)) return 'completed';
  if (/negotiat|request|pending|draft|quote|inquir/.test(s)) return 'pending';
  return 'active';
}

/** A booking Wheelbase opened for checkout that the guest has not submitted yet: not a request anyone can answer. */
export const isDraft = (status?: string): boolean => /draft/i.test(status ?? '');

/** What is known about a booking beyond its dates and status. */
export interface ReservationExtra {
  money?: WheelbaseMoney;
  sourceCreatedAt?: Date;
  customerId?: number;
  listingName?: string;
  userId?: string;
  terms?: { version: string; acceptedAt: Date; ip?: string };
  bookedPeriod?: { start: Date; end: Date };
  extendsId?: string;
  moneyEntries?: MoneyEntry[];
}

const dayOf = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
/** Pickup and return on the same calendar day. Fine for a day rental; see isZeroHour for the real problem. */
export const isSameDay = (p: { start: Date | string; end: Date | string }): boolean => dayOf(p.start) === dayOf(p.end);
/** Same day and the return time is at or before pickup: the guest pays a day but gets no time. Needs the report's times. */
export const isZeroHour = (r: { period: { start: Date | string; end: Date | string }; times?: { start?: string; end?: string } }): boolean =>
  isSameDay(r.period) && !!r.times?.start && !!r.times?.end && r.times.end <= r.times.start;
/** The trip's dates in Wheelbase no longer match what the guest picked on CrossCubes. */
export const datesChanged = (r: { bookedPeriod?: { start: Date | string; end: Date | string }; period: { start: Date | string; end: Date | string } }): boolean =>
  !!r.bookedPeriod && (dayOf(r.bookedPeriod.start) !== dayOf(r.period.start) || dayOf(r.bookedPeriod.end) !== dayOf(r.period.end));

export const OPEN_EXTENSION = ['booked', 'requested'] as const;
export const extensionOpen = (e?: { status: string } | null): boolean => !!e && (OPEN_EXTENSION as readonly string[]).includes(e.status);
/** Why a trip can't be extended now, or null when it can. */
export function extensionBlocker(r: { state: string; period: { end: Date | string }; extension?: { status: string } | null }, now = new Date()): string | null {
  if (r.state !== 'active') return 'Only a confirmed trip can be extended.';
  // Until the end of the return day, so a guest can still ask on the day the car is due back.
  if (now.getTime() > new Date(`${dayOf(r.period.end)}T23:59:59Z`).getTime()) return 'This trip has ended.';
  if (extensionOpen(r.extension)) return 'You have already asked to extend this trip.';
  return null;
}

export type AnalyticsPeriod = 'month' | '30d' | 'year' | 'all';

/** Start of an analytics period in UTC; null means all time. */
function periodStart(period: AnalyticsPeriod, now: Date): Date | null {
  if (period === 'month') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  if (period === 'year') return new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  if (period === '30d') return new Date(now.getTime() - 30 * 86_400_000);
  return null;
}

/**
 * The one rule every statement uses for Wheelbase money: an approved trip that ended inside the period counts at what
 * the car earned. Not every dealer marks a trip returned in Wheelbase, so an approved trip that has ended counts too;
 * requests, drafts and cancellations never do.
 */
export const endedTripFilter = (start: Date, end: Date) => ({ state: { $in: ['active', 'completed'] }, 'period.end': { $gte: start, $lt: end } });

export interface WheelbaseTrip {
  id: string;
  vehicleId: string;
  start: Date;
  end: Date;
  status: string;
  earnedCents: number;
}

const asTrip = (r: Pick<WheelbaseReservationDoc, '_id' | 'vehicleId' | 'period' | 'status' | 'amountCents'>): WheelbaseTrip => ({
  id: r._id,
  vehicleId: r.vehicleId!,
  start: r.period.start,
  end: r.period.end,
  status: r.status,
  earnedCents: r.amountCents ?? 0,
});

// Older rows met on the first read of the account are recorded quietly; only fresh ones alert anyone.
const FRESH_MS = 48 * 3_600_000;

export const wheelbaseReservationService = {
  /** Records a new or changed Wheelbase reservation and keeps the car's calendar in step. Safe to receive twice. */
  async ingest(
    input: WheelbaseReservationInput,
    extra: ReservationExtra = {},
    now = new Date(),
  ): Promise<{ reservationId: string; state: WheelbaseReservationState; linked: boolean; ignored?: 'stale' | 'unchanged' }> {
    const existing = await WheelbaseReservationModel.findById(input.reservationId).lean<WheelbaseReservationDoc>();
    // A slow read can land after a newer one; an older update must not undo a newer one.
    if (existing?.sourceUpdatedAt && input.updatedAt && input.updatedAt < existing.sourceUpdatedAt) {
      return { reservationId: existing._id, state: existing.state, linked: !!existing.vehicleId, ignored: 'stale' };
    }

    const rentalId = Number(input.rentalId);
    const vehicle = await VehicleModel.findOne({ 'wheelbase.rentalId': rentalId, deletedAt: null }).select('_id hubId make model year').lean<{ _id: string; hubId?: string; make?: string; model?: string; year?: number }>();
    const state = reservationState(input.status);
    // A list read carries no line items or refunds, so what an earlier full read learned is kept rather than lost.
    const money = extra.money
      ? {
          ...extra.money,
          ...(extra.money.revenueCents === undefined && existing?.money?.revenueCents !== undefined ? { revenueCents: existing.money.revenueCents } : {}),
          ...(extra.money.refundedCents === undefined && existing?.money?.refundedCents !== undefined ? { refundedCents: existing.money.refundedCents } : {}),
          ...(extra.money.payoutCents === undefined && existing?.money?.payoutCents !== undefined ? { payoutCents: existing.money.payoutCents } : {}),
          ...(extra.money.scheduledCents === undefined && existing?.money?.scheduledCents !== undefined ? { scheduledCents: existing.money.scheduledCents, ...(existing.money.nextChargeAt ? { nextChargeAt: existing.money.nextChargeAt } : {}) } : {}),
          ...(extra.money.depositReleasedCents === undefined && existing?.money?.depositReleasedCents !== undefined ? { depositReleasedCents: existing.money.depositReleasedCents } : {}),
        }
      : undefined;
    const amountCents = money?.revenueCents ?? money?.subtotalCents;
    const newRefundRead = (extra.money?.refundedCents !== undefined && existing?.money?.refundedCents === undefined) ||
      (extra.money?.payoutCents !== undefined && existing?.money?.payoutCents === undefined) || (extra.money?.revenueCents !== undefined && existing?.money?.revenueCents === undefined);
    if (existing && !newRefundRead && existing.sourceUpdatedAt && input.updatedAt && +existing.sourceUpdatedAt === +input.updatedAt && existing.state === state) {
      return { reservationId: existing._id, state, linked: !!existing.vehicleId, ignored: 'unchanged' };
    }

    await WheelbaseReservationModel.updateOne(
      { _id: input.reservationId },
      {
        $set: {
          rentalId,
          status: input.status,
          state,
          period: { start: input.from, end: input.to },
          currency: (input.currency ?? existing?.currency ?? 'USD').toUpperCase(),
          ...(vehicle ? { vehicleId: vehicle._id, hubId: vehicle.hubId } : {}),
          ...(amountCents !== undefined ? { amountCents } : {}),
          ...(input.renterName ? { renterName: input.renterName } : {}),
          ...(input.updatedAt ? { sourceUpdatedAt: input.updatedAt } : {}),
          source: 'api',
          ...(money ? { money } : {}),
          ...(extra.sourceCreatedAt ? { sourceCreatedAt: extra.sourceCreatedAt } : {}),
          ...(extra.customerId ? { customerId: extra.customerId } : {}),
          ...(extra.listingName ? { listingName: extra.listingName } : {}),
          ...(extra.userId ? { userId: extra.userId } : {}),
          ...(extra.terms ? { acceptedTerms: extra.terms } : {}),
          ...(extra.bookedPeriod ? { bookedPeriod: extra.bookedPeriod } : {}),
          ...(extra.extendsId ? { extendsId: extra.extendsId } : {}),
          ...(extra.moneyEntries ? { moneyEntries: extra.moneyEntries } : {}),
        },
      },
      { upsert: true },
    );

    const ref = `wheelbase:${input.reservationId}`;
    if (!vehicle) {
      logger.warn({ reservationId: input.reservationId, rentalId }, 'wheelbase reservation for a listing not linked to any car');
    } else if (state === 'cancelled' || state === 'pending') {
      await availabilityService.releaseBooking(ref);
    } else {
      await availabilityService.reserveExternal(vehicle._id, input.from, input.to, ref);
    }

    const fresh = !extra.sourceCreatedAt || now.getTime() - extra.sourceCreatedAt.getTime() < FRESH_MS;
    // Staff hear about a request once the guest has submitted it, not while checkout is still open.
    if (fresh && state === 'pending' && !isDraft(input.status) && (!existing || isDraft(existing.status))) {
      // A CrossCubes booking is approved by instantApprove; the hub hears only if that fails.
      const instant = !!(existing?.acceptedTerms || extra.terms) && (await platformConfigService.get()).insurance.instantBook;
      if (!instant) this.alertRequest({ _id: input.reservationId, hubId: vehicle?.hubId, listingName: extra.listingName, period: { start: input.from, end: input.to }, renterName: input.renterName }, vehicle, rentalId);
    }
    await this.settleExtension(existing, input.reservationId, state, input.to, extra.extendsId, now);
    if (vehicle && fresh && state === 'active' && (!existing || existing.state === 'pending')) await this.tellCity(vehicle, input);
    return { reservationId: input.reservationId, state, linked: !!vehicle };
  },

  /** Closes a trip's extension when Wheelbase shows it happened: the extra-days booking confirmed, or the hub moved the return. */
  async settleExtension(existing: WheelbaseReservationDoc | null, id: string, state: WheelbaseReservationState, to: Date, extendsId: string | undefined, now: Date): Promise<void> {
    const ext = existing?.extension;
    if (ext?.status === 'requested' && to.getTime() >= new Date(ext.end).getTime() - 12 * 3_600_000) {
      await WheelbaseReservationModel.updateOne({ _id: id, 'extension.status': 'requested' }, { $set: { 'extension.status': 'done', 'extension.decidedAt': now, ...(existing?.bookedPeriod ? { 'bookedPeriod.end': to } : {}) } });
      if (existing?.userId) await this.tellGuest(existing.userId, 'Your trip is extended', `Your new return date is ${dayOf(to)}.`, id);
    }
    const parent = existing?.extendsId ?? extendsId;
    if (!parent || existing?.state === state) return;
    if (state === 'active') {
      await WheelbaseReservationModel.updateOne({ _id: parent, 'extension.bookingId': id, 'extension.status': 'booked' }, { $set: { 'extension.status': 'done', 'extension.decidedAt': now } });
    } else if (state === 'cancelled') {
      await WheelbaseReservationModel.updateOne({ _id: parent, 'extension.bookingId': id, 'extension.status': 'booked' }, { $set: { 'extension.status': 'cancelled', 'extension.decidedAt': now } });
    }
  },

  async tellGuest(userId: string, title: string, body: string, reservationId: string): Promise<void> {
    await notificationService
      .send({ userId, templateKey: 'trip.wheelbase_extension', title, body, data: { reservationId }, priority: 'high', deepLink: '/bookings' })
      .catch((err: Error) => logger.warn({ err: err.message }, 'wheelbase guest notice failed'));
  },

  /** Tells the city a request is waiting for its answer. */
  alertRequest(
    r: { _id: string; hubId?: string; listingName?: string; period: { start: Date; end: Date }; renterName?: string },
    vehicle?: { make?: string; model?: string; year?: number } | null,
    rentalId?: number,
  ): void {
    emit(EVENTS.WHEELBASE_REQUEST_RECEIVED, r._id, {
      reservationId: r._id,
      hubId: r.hubId,
      car: r.listingName ?? (vehicle ? [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ') : `listing ${rentalId ?? ''}`.trim()),
      from: new Date(r.period.start).toISOString().slice(0, 10),
      to: new Date(r.period.end).toISOString().slice(0, 10),
      renterName: r.renterName,
    });
  },

  async tellCity(vehicle: { hubId?: string; make?: string; model?: string; year?: number }, input: WheelbaseReservationInput): Promise<void> {
    if (!vehicle.hubId) return;
    const hub = await HubModel.findById(vehicle.hubId).select('operatorUserId').lean<{ operatorUserId?: string }>();
    if (!hub?.operatorUserId) return;
    const car = [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ') || 'A car';
    const day = (d: Date) => d.toISOString().slice(0, 10);
    await notificationService
      .send({
        userId: hub.operatorUserId,
        templateKey: 'hub.wheelbase_booking',
        title: `New Wheelbase booking: ${car}`,
        body: `${day(input.from)} to ${day(input.to)}. Booked and paid through Wheelbase.`,
        data: { reservationId: input.reservationId },
      })
      .catch((err: Error) => logger.warn({ err: err.message }, 'wheelbase booking notice failed'));
  },

  /** A city's Wheelbase reservations (or every city's for HQ), newest pickup first. */
  async list(opts: { hubId?: string; limit?: number } = {}): Promise<WheelbaseReservationDoc[]> {
    return WheelbaseReservationModel.find(opts.hubId ? { hubId: opts.hubId } : {})
      .sort({ 'period.start': -1 })
      .limit(Math.min(Math.max(opts.limit ?? 100, 1), 500))
      .lean<WheelbaseReservationDoc[]>();
  },

  /** Once a listing is linked, its earlier reservations join the car: city, calendar and statements. */
  async attachToVehicle(rentalId: number, vehicleId: string): Promise<number> {
    const car = await VehicleModel.findById(vehicleId).select('hubId').lean<{ hubId?: string }>();
    const rows = await WheelbaseReservationModel.find({ rentalId, vehicleId: { $exists: false } }).lean<WheelbaseReservationDoc[]>();
    for (const r of rows) {
      await WheelbaseReservationModel.updateOne({ _id: r._id }, { $set: { vehicleId, ...(car?.hubId ? { hubId: car.hubId } : {}) } });
      if (r.state === 'active' || r.state === 'completed') await availabilityService.reserveExternal(vehicleId, r.period.start, r.period.end, `wheelbase:${r._id}`);
    }
    return rows.length;
  },

  /**
   * HQ's analytics over every Wheelbase booking, in one aggregation: where each stands, booked value, paid and refunded,
   * the share made on CrossCubes, each city's numbers, and new requests per day. Unfinished checkouts are kept apart.
   */
  async analytics(opts: { period?: AnalyticsPeriod; source?: 'all' | 'crosscubes'; days?: number } = {}, now = new Date()) {
    const days = opts.days ?? 14;
    const since = new Date(now.getTime() - days * 86_400_000);
    const from = periodStart(opts.period ?? 'all', now);
    // Bookings are counted in the period they were made; "CrossCubes" means booked on our own site or app.
    const scope: Record<string, unknown> = {
      ...(from ? { $expr: { $gte: [{ $ifNull: ['$sourceCreatedAt', '$createdAt'] }, from] } } : {}),
      ...(opts.source === 'crosscubes' ? { userId: { $exists: true } } : {}),
    };
    const draft = { $and: [{ $eq: ['$state', 'pending'] }, { $regexMatch: { input: { $ifNull: ['$status', ''] }, regex: 'draft', options: 'i' } }] };
    const booked = { $in: ['$state', ['active', 'completed']] };
    const sum = (field: string, when: unknown = true) => ({ $sum: { $cond: [when, { $ifNull: [field, 0] }, 0] } });
    const [r] = await WheelbaseReservationModel.aggregate<{
      byState: { _id: string; count: number }[];
      totals: { booked: number; gross: number; paid: number; refunded: number; payout: number; scheduled: number; onCrossCubes: number; requests: number; depositsHeld: number; depositsHeldCents: number; depositsOverdue: number; depositsClaimedCents: number; claimsOpen: number; claimsUnfiled: number }[];
      byHub: { _id: string | null; bookings: number; booked: number; gross: number; waiting: number }[];
      perDay: { _id: string; count: number }[];
    }>([
      ...(Object.keys(scope).length ? [{ $match: scope }] : []),
      { $addFields: { _draft: draft, _booked: booked } },
      {
        $facet: {
          byState: [{ $group: { _id: { $cond: ['$_draft', 'checkout_open', '$state'] }, count: { $sum: 1 } } }],
          totals: [
            {
              $group: {
                _id: null,
                booked: { $sum: { $cond: ['$_booked', 1, 0] } },
                gross: sum('$money.totalCents', '$_booked'),
                paid: sum('$money.paidCents'),
                refunded: sum('$money.refundedCents'),
                payout: sum('$money.payoutCents'),
                scheduled: sum('$money.scheduledCents'),
                depositsHeld: { $sum: { $cond: [{ $eq: ['$deposit.outstanding', true] }, 1, 0] } },
                depositsHeldCents: sum('$deposit.amountCents', { $eq: ['$deposit.outstanding', true] }),
                depositsOverdue: { $sum: { $cond: [{ $eq: ['$deposit.overdue', true] }, 1, 0] } },
                depositsClaimedCents: sum('$deposit.claimedCents'),
                claimsOpen: { $sum: { $cond: [{ $and: [{ $gt: ['$claim.status', null] }, { $ne: ['$claim.status', 'closed'] }] }, 1, 0] } },
                claimsUnfiled: { $sum: { $cond: [{ $eq: ['$claim.status', 'reported'] }, 1, 0] } },
                onCrossCubes: { $sum: { $cond: [{ $and: [{ $not: ['$_draft'] }, { $gt: ['$userId', null] }] }, 1, 0] } },
                requests: { $sum: { $cond: ['$_draft', 0, 1] } },
              },
            },
          ],
          byHub: [
            { $match: { _draft: false } },
            {
              $group: {
                _id: '$hubId',
                bookings: { $sum: 1 },
                booked: { $sum: { $cond: ['$_booked', 1, 0] } },
                gross: sum('$money.totalCents', '$_booked'),
                waiting: { $sum: { $cond: [{ $eq: ['$state', 'pending'] }, 1, 0] } },
              },
            },
          ],
          perDay: [
            { $addFields: { _at: { $ifNull: ['$sourceCreatedAt', '$createdAt'] } } },
            { $match: { _draft: false, _at: { $gte: since } } },
            { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$_at' } }, count: { $sum: 1 } } },
          ],
        },
      },
    ]).exec();
    const hubs = new Map((await HubModel.find({ _id: { $in: r.byHub.map((h) => h._id).filter(Boolean) } }).select('name code').lean<{ _id: string; name: string; code: string }[]>()).map((h) => [h._id, h]));
    const counts = new Map(r.perDay.map((d) => [d._id, d.count]));
    const t = r.totals[0] ?? { booked: 0, gross: 0, paid: 0, refunded: 0, payout: 0, scheduled: 0, onCrossCubes: 0, requests: 0, depositsHeld: 0, depositsHeldCents: 0, depositsOverdue: 0, depositsClaimedCents: 0, claimsOpen: 0, claimsUnfiled: 0 };
    return {
      byState: Object.fromEntries(r.byState.map((s) => [s._id, s.count])) as Partial<Record<'checkout_open' | WheelbaseReservationState, number>>,
      period: opts.period ?? 'all',
      source: opts.source ?? 'all',
      totals: { requests: t.requests, booked: t.booked, grossCents: t.gross, paidCents: t.paid, payoutCents: t.payout, refundedCents: t.refunded, scheduledCents: t.scheduled, onCrossCubes: t.onCrossCubes },
      deposits: { held: t.depositsHeld, heldCents: t.depositsHeldCents, overdue: t.depositsOverdue, claimedCents: t.depositsClaimedCents },
      claims: { open: t.claimsOpen, notFiled: t.claimsUnfiled },
      byHub: r.byHub
        .map((h) => ({ hubId: h._id, name: (h._id && hubs.get(h._id)?.name) || 'No city', bookings: h.bookings, booked: h.booked, grossCents: h.gross, waiting: h.waiting }))
        .sort((a, b) => b.bookings - a.bookings),
      perDay: Array.from({ length: days }, (_, i) => {
        const day = new Date(now.getTime() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
        return { day, count: counts.get(day) ?? 0 };
      }),
    };
  },

  /** Counted trips on these cars that ended in [start, end), oldest first: what a partner statement and its PDF list. */
  async endedTrips(vehicleIds: string[], start: Date, end: Date): Promise<WheelbaseTrip[]> {
    if (!vehicleIds.length) return [];
    const rows = await WheelbaseReservationModel.find({ vehicleId: { $in: vehicleIds }, ...endedTripFilter(start, end) })
      .sort({ 'period.start': 1 })
      .select('vehicleId period status amountCents')
      .lean<Pick<WheelbaseReservationDoc, '_id' | 'vehicleId' | 'period' | 'status' | 'amountCents'>[]>();
    return rows.map(asTrip);
  },

  /** One car's latest counted trips, and its approved trips still to come or under way. */
  async carTrips(vehicleId: string, now = new Date(), limit = 20): Promise<{ recent: WheelbaseTrip[]; upcoming: WheelbaseTrip[] }> {
    const select = 'vehicleId period status amountCents';
    const [recent, upcoming] = await Promise.all([
      WheelbaseReservationModel.find({ vehicleId, state: { $in: ['active', 'completed'] }, 'period.end': { $lt: now } }).sort({ 'period.start': -1 }).limit(limit).select(select).lean<Pick<WheelbaseReservationDoc, '_id' | 'vehicleId' | 'period' | 'status' | 'amountCents'>[]>(),
      WheelbaseReservationModel.find({ vehicleId, state: 'active', 'period.end': { $gte: now } }).sort({ 'period.start': 1 }).limit(10).select(select).lean<Pick<WheelbaseReservationDoc, '_id' | 'vehicleId' | 'period' | 'status' | 'amountCents'>[]>(),
    ]);
    return { recent: recent.map(asTrip), upcoming: upcoming.map(asTrip) };
  },

  /** Trips that ended in [start, end) for a city: what its statement counts. */
  async completedTotals(hubId: string, start: Date, end: Date): Promise<{ trips: number; grossCents: number }> {
    const [row] = await WheelbaseReservationModel.aggregate<{ trips: number; gross: number }>([
      { $match: { hubId, ...endedTripFilter(start, end) } },
      { $group: { _id: null, trips: { $sum: 1 }, gross: { $sum: { $ifNull: ['$amountCents', 0] } } } },
    ]).exec();
    return { trips: row?.trips ?? 0, grossCents: row?.gross ?? 0 };
  },
};

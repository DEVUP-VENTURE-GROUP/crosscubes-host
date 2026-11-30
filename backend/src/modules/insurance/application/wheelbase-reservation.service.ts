import { logger } from '../../../infrastructure/logging/logger';
import { VehicleModel } from '../../vehicles/infrastructure/vehicle.model';
import { HubModel } from '../../hubs/infrastructure/hub.model';
import { availabilityService } from '../../availability/application/availability.service';
import { notificationService } from '../../notifications/application/notification.service';
import { emit } from '../../../shared/events/event-bus';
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
}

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
    const amountCents = extra.money?.subtotalCents;
    const newRefundRead = extra.money?.refundedCents !== undefined && existing?.money?.refundedCents === undefined;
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
          ...(extra.money ? { money: extra.money } : {}),
          ...(extra.sourceCreatedAt ? { sourceCreatedAt: extra.sourceCreatedAt } : {}),
          ...(extra.customerId ? { customerId: extra.customerId } : {}),
          ...(extra.listingName ? { listingName: extra.listingName } : {}),
          ...(extra.userId ? { userId: extra.userId } : {}),
          ...(extra.terms ? { acceptedTerms: extra.terms } : {}),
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
      emit(EVENTS.WHEELBASE_REQUEST_RECEIVED, input.reservationId, {
        reservationId: input.reservationId,
        hubId: vehicle?.hubId,
        car: extra.listingName ?? (vehicle ? [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ') : `listing ${rentalId}`),
        from: input.from.toISOString().slice(0, 10),
        to: input.to.toISOString().slice(0, 10),
        renterName: input.renterName,
      });
    }
    if (vehicle && fresh && state === 'active' && (!existing || existing.state === 'pending')) await this.tellCity(vehicle, input);
    return { reservationId: input.reservationId, state, linked: !!vehicle };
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

  /** Trips that ended in [start, end) for a city: what its statement counts. */
  async completedTotals(hubId: string, start: Date, end: Date): Promise<{ trips: number; grossCents: number }> {
    const [row] = await WheelbaseReservationModel.aggregate<{ trips: number; gross: number }>([
      // Not every dealer marks a trip returned in Wheelbase, so any approved trip that has ended counts; requests never do.
      { $match: { hubId, state: { $in: ['active', 'completed'] }, 'period.end': { $gte: start, $lt: end } } },
      { $group: { _id: null, trips: { $sum: 1 }, gross: { $sum: { $ifNull: ['$amountCents', 0] } } } },
    ]).exec();
    return { trips: row?.trips ?? 0, grossCents: row?.gross ?? 0 };
  },
};

import { createHash } from 'node:crypto';
import { ConflictError, ExternalServiceError, NotFoundError, ValidationError } from '../../../core/errors/app-error';
import { logger } from '../../../infrastructure/logging/logger';
import { platformConfigService } from '../../platform-config/application/platform-config.service';
import { wheelbaseApi, wheelbaseApiConfigured, WheelbaseApiError, type WbBooking, type WbQuote } from '../infrastructure/wheelbase-api.client';
import { WheelbaseReservationModel, type WheelbaseReservationDoc } from '../infrastructure/wheelbase-reservation.model';
import { wheelbaseReservationService, extensionBlocker as blocker, extensionOpen as isOpen, OPEN_EXTENSION as OPEN } from './wheelbase-reservation.service';
import { wheelbaseBookingService, fromApi, guestError } from './wheelbase-booking.service';
import { tellHub } from './wheelbase-claim.service';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_EXTRA_DAYS = 30;
const dayOf = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const prettyDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

async function ownTrip(userId: string, id: string): Promise<WheelbaseReservationDoc> {
  const r = await WheelbaseReservationModel.findOne({ _id: id, userId }).lean<WheelbaseReservationDoc>();
  if (!r) throw new NotFoundError('Booking');
  return r;
}

/** The latest return the car's calendar allows after this trip, within the extension cap; null when the next day is taken. */
async function latestReturn(r: WheelbaseReservationDoc): Promise<string | null> {
  const current = dayOf(r.period.end);
  const from = addDays(current, 1);
  const to = addDays(current, MAX_EXTRA_DAYS);
  const { unavailable } = await wheelbaseApi.availability(r.rentalId, from, to);
  const taken = unavailable
    .map((u) => ({ start: u.start_date.slice(0, 10), end: u.end_date.slice(0, 10) }))
    .filter((u) => u.end >= from)
    .map((u) => (u.start < from ? from : u.start))
    .sort()[0];
  const latest = taken ? addDays(taken, -1) : to;
  return latest > current ? latest : null;
}

export const wheelbaseExtensionService = {
  /** What the guest may pick: the current return and the latest one the calendar allows. */
  async options(userId: string, id: string, now = new Date()) {
    const r = await ownTrip(userId, id);
    const reason = blocker(r, now);
    const current = dayOf(r.period.end);
    if (reason) return { canExtend: false, reason, currentEnd: current, latestEnd: null };
    let latest: string | null;
    try {
      latest = await latestReturn(r);
    } catch (err) {
      return guestError(err, 'The car’s calendar couldn’t be read. Please try again.');
    }
    return latest
      ? { canExtend: true, reason: null, currentEnd: current, latestEnd: latest }
      : { canExtend: false, reason: 'The car is booked right after your trip, so it can’t be extended. Contact us if you need it longer.', currentEnd: current, latestEnd: null };
  },

  /** Wheelbase's price for the extra days, before protection, which the guest chooses at checkout. */
  async quote(userId: string, id: string, end: string): Promise<WbQuote> {
    const r = await ownTrip(userId, id);
    const current = dayOf(r.period.end);
    if (!DAY.test(end) || end <= current) throw new ValidationError('Choose a new return date after your current one.');
    try {
      return await wheelbaseApi.quote({ listing_id: r.rentalId, start_date: current, end_date: end });
    } catch (err) {
      return guestError(err, 'The price couldn’t be worked out. Please try again.');
    }
  },

  /**
   * Extends a confirmed trip. Wheelbase can't change a confirmed booking's dates through the API, so the extra days are a
   * second booking under the same guest, paid and insured at Wheelbase checkout and confirmed instantly. When Wheelbase
   * refuses it, the ask goes to the city, which extends the trip in the Wheelbase dashboard.
   */
  async request(userId: string, id: string, input: { end: string; acceptedTermsVersion?: string }, ctx: { ip?: string } = {}, now = new Date()) {
    if (!wheelbaseApiConfigured()) throw new ConflictError('Booking on CrossCubes isn’t switched on yet.', 'WHEELBASE_API_OFF');
    const r = await ownTrip(userId, id);
    const reason = blocker(r, now);
    if (reason) throw new ConflictError(reason, 'NOT_EXTENDABLE');
    const { legal } = await platformConfigService.get();
    if (input.acceptedTermsVersion !== legal.termsVersion) throw new ConflictError('Please review and accept the current Terms & Conditions to continue.', 'TERMS_OUTDATED');
    const current = dayOf(r.period.end);
    if (!DAY.test(input.end) || input.end <= current) throw new ValidationError('Choose a new return date after your current one.');
    let latest: string | null;
    try {
      latest = await latestReturn(r);
    } catch (err) {
      return guestError(err, 'The car’s calendar couldn’t be read. Please try again.');
    }
    if (!latest) throw new ConflictError('The car is booked right after your trip, so it can’t be extended.', 'EXTENSION_UNAVAILABLE');
    if (input.end > latest) throw new ConflictError(`The car is booked after ${prettyDay(latest)}, so that is the latest return.`, 'EXTENSION_UNAVAILABLE');

    // Claimed first, so a double click or two tabs make one extension, not two.
    const end = new Date(`${input.end}T12:00:00Z`);
    const claimed = await WheelbaseReservationModel.findOneAndUpdate(
      { _id: id, userId, $or: [{ extension: { $exists: false } }, { extension: null }, { 'extension.status': { $nin: [...OPEN] } }] },
      { $set: { extension: { end, status: 'booked', via: 'booking', requestedAt: now } } },
      { new: true },
    ).lean<WheelbaseReservationDoc>();
    if (!claimed) throw new ConflictError('You have already asked to extend this trip.', 'NOT_EXTENDABLE');

    if (r.customerId) {
      let b: WbBooking | null = null;
      try {
        const key = createHash('sha256').update(['extend', id, input.end, now.toISOString()].join('|')).digest('hex');
        b = await wheelbaseApi.createBooking({ listing_id: r.rentalId, start_date: current, end_date: input.end, customer_id: r.customerId }, key);
      } catch (err) {
        if (!(err instanceof WheelbaseApiError) || err.status >= 500 || err.status === 401 || err.status === 403) {
          await WheelbaseReservationModel.updateOne({ _id: id }, { $set: { extension: r.extension ?? null } });
          logger.warn({ reservationId: id, err: (err as Error).message }, 'wheelbase extension booking failed');
          throw new ExternalServiceError('Your extension couldn’t be placed just now. Please try again.');
        }
        logger.info({ reservationId: id, err: err.upstreamMessage }, 'wheelbase refused the extension booking; the city extends it');
      }
      if (b) {
        const { input: row, extra } = fromApi({ ...b, listing: b.listing ?? { id: r.rentalId, name: r.listingName ?? '' } });
        const start = new Date(`${current}T12:00:00Z`);
        await wheelbaseReservationService.ingest(
          { ...row, from: start, to: end, rentalId: String(r.rentalId), renterName: r.renterName ?? row.renterName },
          { ...extra, userId, customerId: r.customerId, sourceCreatedAt: now, bookedPeriod: { start, end }, extendsId: id, terms: { version: legal.termsVersion, acceptedAt: now, ...(ctx.ip ? { ip: ctx.ip } : {}) } },
          now,
        );
        await WheelbaseReservationModel.updateOne({ _id: id }, { $set: { 'extension.bookingId': String(b.id) } });
        const saved = await WheelbaseReservationModel.findById(String(b.id)).lean<WheelbaseReservationDoc>();
        return { mode: 'booking' as const, reservationId: String(b.id), checkoutUrl: saved ? await wheelbaseBookingService.linkFor(saved) : null };
      }
    }

    await WheelbaseReservationModel.updateOne({ _id: id }, { $set: { 'extension.via': 'hub', 'extension.status': 'requested' } });
    await tellHub(
      r.hubId,
      'A guest wants to extend their trip',
      `Booking #${id}${r.renterName ? ` (${r.renterName})` : ''} asks to keep the car until ${prettyDay(input.end)}. Change the return date in the Wheelbase dashboard (the guest pays the difference there), or decline it on Trips.`,
      id,
      'hub.wheelbase_extension',
    );
    return { mode: 'hub' as const, reservationId: id, checkoutUrl: null };
  },

  /** The guest takes back an extension they haven't paid for yet. */
  async withdraw(userId: string, id: string, now = new Date()) {
    const r = await ownTrip(userId, id);
    const ext = r.extension;
    if (!ext || !isOpen(ext)) throw new ConflictError('There is no extension waiting on this trip.', 'NO_EXTENSION');
    if (ext.bookingId) {
      const extra = await WheelbaseReservationModel.findById(ext.bookingId).select('state').lean<Pick<WheelbaseReservationDoc, 'state'>>();
      if (extra?.state === 'active') throw new ConflictError('Your extension is already confirmed. Cancel it from its own booking.', 'EXTENSION_CONFIRMED');
      if (extra?.state === 'pending') await wheelbaseBookingService.act(ext.bookingId, 'cancel', 'Extension withdrawn by the guest on CrossCubes');
    } else {
      await tellHub(r.hubId, 'Extension withdrawn', `Booking #${id}: the guest no longer needs the extra days.`, id, 'hub.wheelbase_extension');
    }
    await WheelbaseReservationModel.updateOne({ _id: id }, { $set: { 'extension.status': 'cancelled', 'extension.decidedAt': now } });
  },

  /** The city answers an extension it has to make in Wheelbase: checks Wheelbase now shows the new return, or declines it. */
  async decide(hubId: string, id: string, action: 'done' | 'decline', note?: string, now = new Date()) {
    const r = await WheelbaseReservationModel.findOne({ _id: id, hubId }).lean<WheelbaseReservationDoc>();
    if (!r) throw new NotFoundError('Booking');
    if (r.extension?.status !== 'requested') throw new ConflictError('There is no extension waiting for an answer on this booking.', 'NO_EXTENSION');
    if (action === 'decline') {
      await WheelbaseReservationModel.updateOne({ _id: id, 'extension.status': 'requested' }, { $set: { 'extension.status': 'declined', 'extension.decidedAt': now, ...(note ? { 'extension.note': note } : {}) } });
      if (r.userId) await wheelbaseReservationService.tellGuest(r.userId, 'Your extension wasn’t possible', note ? `The city says: ${note}` : 'Please return the car on your original date, or contact us.', id);
      return { status: 'declined' as const };
    }
    let b: WbBooking;
    try {
      b = await wheelbaseApi.getBooking(Number(id));
    } catch (err) {
      return guestError(err, 'Wheelbase couldn’t be read just now. Please try again.');
    }
    const { input, extra, valid } = fromApi(b);
    if (valid) await wheelbaseReservationService.ingest(input, { ...extra, ...(r.userId ? { userId: r.userId } : {}) }, now);
    const after = await WheelbaseReservationModel.findById(id).select('extension period').lean<WheelbaseReservationDoc>();
    if (after?.extension?.status !== 'done') {
      throw new ConflictError(`Wheelbase still shows the return on ${prettyDay(dayOf(after?.period.end ?? r.period.end))}. Change it in the Wheelbase dashboard first, then try again.`, 'EXTENSION_NOT_IN_WHEELBASE');
    }
    return { status: 'done' as const };
  },
};

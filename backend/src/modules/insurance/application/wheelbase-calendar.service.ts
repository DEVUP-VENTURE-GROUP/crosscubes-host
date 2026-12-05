import { ConflictError, ExternalServiceError, NotFoundError, ValidationError } from '../../../core/errors/app-error';
import { VehicleModel } from '../../vehicles/infrastructure/vehicle.model';
import { wheelbaseApi, WheelbaseApiError } from '../infrastructure/wheelbase-api.client';
import { WheelbaseReservationModel } from '../infrastructure/wheelbase-reservation.model';
import { wheelbaseInsuranceService } from './wheelbase-insurance.service';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BLOCK_DAYS = 366;
const today = () => new Date().toISOString().slice(0, 10);

/** The city's own car, linked to Wheelbase; anything else reads as not found. */
export async function cityCar(hubId: string, vehicleId: string): Promise<{ _id: string; rentalId: number }> {
  const car = await VehicleModel.findOne({ _id: vehicleId, hubId, deletedAt: null, 'wheelbase.rentalId': { $exists: true } }).select('_id wheelbase.rentalId').lean<{ _id: string; wheelbase: { rentalId: number } }>();
  if (!car) throw new NotFoundError('Vehicle');
  return { _id: car._id, rentalId: car.wheelbase.rentalId };
}

/** Wheelbase refusing for lack of permission means the server is still on the older key. */
export function wheelbaseWriteError(err: unknown, action = 'Blocking dates'): never {
  if (err instanceof WheelbaseApiError && (err.status === 403 || /scope|permission/i.test(err.upstreamMessage))) {
    throw new ConflictError(`${action} needs the newer Wheelbase key (with Listings write) on the server.`, 'WHEELBASE_KEY_SCOPE');
  }
  if (err instanceof WheelbaseApiError) throw new ConflictError(err.upstreamMessage || 'Wheelbase refused the change.', 'WHEELBASE_REFUSED');
  throw err instanceof Error ? err : new ExternalServiceError('Wheelbase could not be reached.');
}

/** Holds that keep a car's dates off-market (maintenance, personal use), kept in Wheelbase and mirrored here. */
export const wheelbaseCalendarService = {
  async list(hubId: string, vehicleId: string) {
    const car = await cityCar(hubId, vehicleId);
    try {
      const rows = await wheelbaseApi.calendarBlocks(car.rentalId);
      return rows.map((b) => ({ id: b.id, from: (b.from ?? b.start_date ?? '').slice(0, 10), to: (b.to ?? b.end_date ?? '').slice(0, 10), reason: b.reason ?? '' }));
    } catch (err) {
      return wheelbaseWriteError(err);
    }
  },

  /**
   * Blocks dates on the city's car in Wheelbase. Wheelbase stops new bookings but never touches existing ones, so a
   * range that overlaps an approved trip or a waiting request is refused here instead.
   */
  async create(hubId: string, vehicleId: string, input: { from: string; to: string; reason: string }) {
    const car = await cityCar(hubId, vehicleId);
    if (!DAY.test(input.from) || !DAY.test(input.to) || input.to < input.from) throw new ValidationError('Choose a start and end date, end on or after start.');
    if (input.from < today()) throw new ValidationError('Blocks start today or later.');
    if ((Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 > MAX_BLOCK_DAYS) throw new ValidationError('A block can be at most a year long.');
    const clash = await WheelbaseReservationModel.findOne({
      vehicleId: car._id,
      state: { $in: ['active', 'pending'] },
      'period.start': { $lte: new Date(`${input.to}T23:59:59Z`) },
      'period.end': { $gte: new Date(`${input.from}T00:00:00Z`) },
    }).select('_id state').lean<{ _id: string; state: string }>();
    if (clash) throw new ConflictError(`Booking #${clash._id} is on those dates. Move, decline or cancel it first.`, 'BLOCK_OVERLAPS_BOOKING');
    try {
      await wheelbaseApi.createCalendarBlock(car.rentalId, input.from, input.to, input.reason);
    } catch (err) {
      wheelbaseWriteError(err);
    }
    await this.refresh(car);
    return this.list(hubId, vehicleId);
  },

  async remove(hubId: string, vehicleId: string, blockId: number) {
    const car = await cityCar(hubId, vehicleId);
    try {
      await wheelbaseApi.deleteCalendarBlock(car.rentalId, blockId);
    } catch (err) {
      wheelbaseWriteError(err);
    }
    await this.refresh(car);
    return this.list(hubId, vehicleId);
  },

  /** The car's taken days are re-read at once, so search and the car page stop offering blocked days straight away. */
  async refresh(car: { _id: string; rentalId: number }) {
    const from = today();
    const to = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
    await wheelbaseInsuranceService.refreshCarCalendar(car._id, car.rentalId, from, to).catch(() => undefined);
  },
};

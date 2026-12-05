const api = { calendarBlocks: jest.fn(), createCalendarBlock: jest.fn(), deleteCalendarBlock: jest.fn(), availability: jest.fn() };
jest.mock('../infrastructure/wheelbase-api.client', () => {
  const actual = jest.requireActual('../infrastructure/wheelbase-api.client');
  return { ...actual, wheelbaseApi: api, wheelbaseApiConfigured: () => true };
});

import { WheelbaseApiError } from '../infrastructure/wheelbase-api.client';
import { wheelbaseCalendarService } from './wheelbase-calendar.service';
import { CALENDAR_REF } from './wheelbase-insurance.service';
import { WheelbaseReservationModel } from '../infrastructure/wheelbase-reservation.model';
import { VehicleModel } from '../../vehicles/infrastructure/vehicle.model';
import { AvailabilityModel } from '../../availability/infrastructure/availability.model';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../../testing/mongo';

const ahead = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestDb();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  Object.values(api).forEach((f) => f.mockReset());
  api.calendarBlocks.mockResolvedValue([]);
  api.availability.mockResolvedValue({ unavailable: [] });
  await VehicleModel.collection.insertOne({
    _id: 'car-1' as never, hubId: 'hou', location: { type: 'Point', coordinates: [-95.36, 29.76] }, year: 2024, make: 'Buick', model: 'Envista', status: 'listed', deletedAt: null,
    wheelbase: { rentalId: 504956, name: 'Envista', linkedBy: 'import', insuranceState: 'approved', found: true },
  });
});

describe('calendar blocks from the hub', () => {
  it('blocks dates in Wheelbase and closes them on CrossCubes at once', async () => {
    const from = ahead(10), to = ahead(12);
    api.createCalendarBlock.mockResolvedValue({});
    api.calendarBlocks.mockResolvedValue([{ id: 77, from, to, reason: 'Maintenance' }]);
    api.availability.mockResolvedValue({ unavailable: [{ start_date: from, end_date: to }] });

    expect(await wheelbaseCalendarService.create('hou', 'car-1', { from, to, reason: 'Maintenance' })).toEqual([{ id: 77, from, to, reason: 'Maintenance' }]);
    expect(api.createCalendarBlock).toHaveBeenCalledWith(504956, from, to, 'Maintenance');
    expect((await AvailabilityModel.find({ vehicleId: 'car-1', bookingId: CALENDAR_REF }).lean()).map((d) => d.dayKey).sort()).toEqual([from, ahead(11), to]);
  });

  it('refuses dates that overlap a booking, past dates, and another city’s car', async () => {
    await WheelbaseReservationModel.create({ _id: '900', rentalId: 504956, vehicleId: 'car-1', status: 'imminent', state: 'active', period: { start: new Date(`${ahead(11)}T12:00:00Z`), end: new Date(`${ahead(13)}T12:00:00Z`) } });
    await expect(wheelbaseCalendarService.create('hou', 'car-1', { from: ahead(10), to: ahead(12), reason: 'Maintenance' })).rejects.toMatchObject({ code: 'BLOCK_OVERLAPS_BOOKING' });
    await expect(wheelbaseCalendarService.create('hou', 'car-1', { from: ahead(-2), to: ahead(1), reason: 'Maintenance' })).rejects.toThrow('today or later');
    await expect(wheelbaseCalendarService.create('dal', 'car-1', { from: ahead(20), to: ahead(21), reason: 'Maintenance' })).rejects.toThrow('not found');
    expect(api.createCalendarBlock).not.toHaveBeenCalled();
  });

  it('says plainly when the server still has the older key, and deletes a block by id', async () => {
    api.createCalendarBlock.mockRejectedValue(new WheelbaseApiError(403, 'missing scope listings:write'));
    await expect(wheelbaseCalendarService.create('hou', 'car-1', { from: ahead(30), to: ahead(31), reason: 'Personal use' })).rejects.toMatchObject({ code: 'WHEELBASE_KEY_SCOPE' });

    api.deleteCalendarBlock.mockResolvedValue({});
    await wheelbaseCalendarService.remove('hou', 'car-1', 77);
    expect(api.deleteCalendarBlock).toHaveBeenCalledWith(504956, 77);
  });
});

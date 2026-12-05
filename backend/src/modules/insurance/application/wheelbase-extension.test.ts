jest.mock('../../notifications/application/notification.service', () => ({ notificationService: { send: jest.fn(async () => undefined) } }));
const api = { availability: jest.fn(), quote: jest.fn(), createBooking: jest.fn(), checkoutLink: jest.fn(), getBooking: jest.fn(), transition: jest.fn(), payments: jest.fn() };
jest.mock('../infrastructure/wheelbase-api.client', () => {
  const actual = jest.requireActual('../infrastructure/wheelbase-api.client');
  return { ...actual, wheelbaseApi: api, wheelbaseApiConfigured: () => true };
});

import { notificationService } from '../../notifications/application/notification.service';
import { WheelbaseApiError, type WbBooking } from '../infrastructure/wheelbase-api.client';
import { wheelbaseExtensionService } from './wheelbase-extension.service';
import { wheelbaseBookingService } from './wheelbase-booking.service';
import { wheelbaseClaimService } from './wheelbase-claim.service';
import { WheelbaseReservationModel } from '../infrastructure/wheelbase-reservation.model';
import { VehicleModel } from '../../vehicles/infrastructure/vehicle.model';
import { HubModel } from '../../hubs/infrastructure/hub.model';
import { platformConfigService } from '../../platform-config/application/platform-config.service';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../../testing/mongo';

const send = notificationService.send as jest.Mock;
const TERMS = '2026-09-01';
const NOW = new Date('2026-12-11T15:00:00Z');
const money = (value: number) => ({ value, currency: 'USD', display: `$${(value / 100).toFixed(2)}` });
const wb = (over: Partial<WbBooking> & Record<string, unknown> = {}): WbBooking =>
  ({
    id: 17000002, status: 'negotiating', listing: { id: 504956, name: '2024 Buick Envista' }, renter: { id: 9, first_name: 'Ana', last_name: 'Perez' },
    start_date: '2026-12-12', end_date: '2026-12-14',
    totals: { subtotal: money(9000), tax_total: money(900), discount: money(0), security_deposit: money(0), total: money(9900) },
    payment: { total: money(9900), total_paid: money(0), balance: money(9900) },
    created_at: '2026-12-11T15:00:00Z', updated_at: '2026-12-11T15:00:00Z', ...over,
  }) as WbBooking;

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestDb();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  Object.values(api).forEach((f) => f.mockReset());
  send.mockClear();
  jest.restoreAllMocks();
  const real = await platformConfigService.get();
  jest.spyOn(platformConfigService, 'get').mockResolvedValue({ ...real, legal: { ...real.legal, termsVersion: TERMS } });
  api.availability.mockResolvedValue({ unavailable: [{ start_date: '2026-12-20', end_date: '2026-12-22' }] });
  api.checkoutLink.mockResolvedValue({ type: 'booking', url: 'https://checkout.wheelbasepro.com/link/ext', expires_at: '2026-12-13T00:00:00Z' });
  api.payments.mockResolvedValue({ payments: [], payouts: [] });
  await HubModel.collection.insertOne({ _id: 'hou', code: 'HOU', name: 'Houston', status: 'live', operatorUserId: 'op-hou', economics: {} } as never);
  await VehicleModel.collection.insertOne({
    _id: 'car-1' as never, hubId: 'hou', location: { type: 'Point', coordinates: [-95.36, 29.76] }, year: 2024, make: 'Buick', model: 'Envista', status: 'listed', deletedAt: null,
    wheelbase: { rentalId: 504956, name: 'Envista', linkedBy: 'import', insuranceState: 'approved', found: true },
  });
  await WheelbaseReservationModel.create({
    _id: '17000001', rentalId: 504956, vehicleId: 'car-1', hubId: 'hou', status: 'handed_off', state: 'active', userId: 'u1', customerId: 777, renterName: 'Ana Perez',
    period: { start: new Date('2026-12-10T12:00:00Z'), end: new Date('2026-12-12T12:00:00Z') }, acceptedTerms: { version: TERMS, acceptedAt: NOW },
  });
});

describe('extending a confirmed trip', () => {
  it('offers days up to the next booking, and none when the next day is taken', async () => {
    expect(await wheelbaseExtensionService.options('u1', '17000001', NOW)).toEqual({ canExtend: true, reason: null, currentEnd: '2026-12-12', latestEnd: '2026-12-19' });
    api.availability.mockResolvedValue({ unavailable: [{ start_date: '2026-12-13', end_date: '2026-12-15' }] });
    expect(await wheelbaseExtensionService.options('u1', '17000001', NOW)).toMatchObject({ canExtend: false, latestEnd: null });
    expect(await wheelbaseExtensionService.options('u1', '17000001', new Date('2026-12-13T09:00:00Z'))).toMatchObject({ canExtend: false, reason: 'This trip has ended.' });
    await expect(wheelbaseExtensionService.options('someone-else', '17000001', NOW)).rejects.toThrow('not found');
  });

  it('books the extra days in Wheelbase under the same guest, then confirms the trip extended once paid', async () => {
    api.createBooking.mockResolvedValue(wb());
    const out = await wheelbaseExtensionService.request('u1', '17000001', { end: '2026-12-14', acceptedTermsVersion: TERMS }, {}, NOW);
    expect(out).toEqual({ mode: 'booking', reservationId: '17000002', checkoutUrl: 'https://checkout.wheelbasepro.com/link/ext' });
    expect(api.createBooking).toHaveBeenCalledWith({ listing_id: 504956, start_date: '2026-12-12', end_date: '2026-12-14', customer_id: 777 }, expect.any(String));
    expect(await WheelbaseReservationModel.findById('17000002').lean()).toMatchObject({ extendsId: '17000001', userId: 'u1', state: 'pending' });
    expect((await WheelbaseReservationModel.findById('17000001').lean())!.extension).toMatchObject({ status: 'booked', via: 'booking', bookingId: '17000002' });

    await expect(wheelbaseExtensionService.request('u1', '17000001', { end: '2026-12-15', acceptedTermsVersion: TERMS }, {}, NOW)).rejects.toThrow('already asked');

    // Checkout done: instant booking approves it, and the trip shows as extended.
    api.getBooking.mockResolvedValue(wb({ status: 'approved', updated_at: '2026-12-11T16:00:00Z' }));
    api.transition.mockResolvedValue(wb({ status: 'approved' }));
    await WheelbaseReservationModel.updateOne({ _id: '17000002' }, { $set: { status: 'negotiating' } });
    expect(await wheelbaseBookingService.instantApprove(NOW)).toBe(1);
    expect((await WheelbaseReservationModel.findById('17000001').lean())!.extension).toMatchObject({ status: 'done' });
  });

  it('refuses a return past the next booking, a past date, and outdated terms', async () => {
    await expect(wheelbaseExtensionService.request('u1', '17000001', { end: '2026-12-21', acceptedTermsVersion: TERMS }, {}, NOW)).rejects.toThrow('latest return');
    await expect(wheelbaseExtensionService.request('u1', '17000001', { end: '2026-12-12', acceptedTermsVersion: TERMS }, {}, NOW)).rejects.toThrow('after your current one');
    await expect(wheelbaseExtensionService.request('u1', '17000001', { end: '2026-12-14', acceptedTermsVersion: 'old' }, {}, NOW)).rejects.toMatchObject({ code: 'TERMS_OUTDATED' });
    expect(api.createBooking).not.toHaveBeenCalled();
  });

  it('asks the city when Wheelbase refuses the extra booking; the city confirms once Wheelbase shows the new return', async () => {
    api.createBooking.mockRejectedValue(new WheelbaseApiError(422, 'Dates overlap an existing booking'));
    expect(await wheelbaseExtensionService.request('u1', '17000001', { end: '2026-12-14', acceptedTermsVersion: TERMS }, {}, NOW)).toMatchObject({ mode: 'hub', checkoutUrl: null });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ userId: 'op-hou', templateKey: 'hub.wheelbase_extension' }));

    api.getBooking.mockResolvedValue(wb({ id: 17000001, status: 'handed_off', start_date: '2026-12-10', end_date: '2026-12-12', updated_at: '2026-12-11T16:00:00Z' }));
    await expect(wheelbaseExtensionService.decide('hou', '17000001', 'done', undefined, NOW)).rejects.toMatchObject({ code: 'EXTENSION_NOT_IN_WHEELBASE' });
    await expect(wheelbaseExtensionService.decide('dal', '17000001', 'done', undefined, NOW)).rejects.toThrow('not found');

    api.getBooking.mockResolvedValue(wb({ id: 17000001, status: 'handed_off', start_date: '2026-12-10', end_date: '2026-12-14', updated_at: '2026-12-11T17:00:00Z' }));
    expect(await wheelbaseExtensionService.decide('hou', '17000001', 'done', undefined, NOW)).toEqual({ status: 'done' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', title: 'Your trip is extended' }));
  });

  it('lets the city decline with a note, and the guest withdraw an unpaid extension', async () => {
    api.createBooking.mockRejectedValue(new WheelbaseApiError(422, 'Not available'));
    await wheelbaseExtensionService.request('u1', '17000001', { end: '2026-12-14', acceptedTermsVersion: TERMS }, {}, NOW);
    await wheelbaseExtensionService.decide('hou', '17000001', 'decline', 'Car is due for service', NOW);
    expect((await WheelbaseReservationModel.findById('17000001').lean())!.extension).toMatchObject({ status: 'declined', note: 'Car is due for service' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', body: 'The city says: Car is due for service' }));

    api.createBooking.mockReset().mockResolvedValue(wb());
    await wheelbaseExtensionService.request('u1', '17000001', { end: '2026-12-14', acceptedTermsVersion: TERMS }, {}, NOW);
    api.transition.mockResolvedValue(wb({ status: 'declined' }));
    api.getBooking.mockResolvedValue(wb({ status: 'declined', updated_at: '2026-12-11T18:00:00Z' }));
    await wheelbaseExtensionService.withdraw('u1', '17000001', NOW);
    expect(api.transition).toHaveBeenCalledWith(17000002, 'decline', expect.objectContaining({ reason: 'Extension withdrawn by the guest on CrossCubes' }));
    expect((await WheelbaseReservationModel.findById('17000001').lean())!.extension).toMatchObject({ status: 'cancelled' });
  });

  it('puts the damage claim deadline 48 hours after the extended return', async () => {
    await WheelbaseReservationModel.updateOne({ _id: '17000001' }, { $set: { state: 'completed', extension: { end: new Date('2026-12-14T12:00:00Z'), status: 'done', via: 'hub', requestedAt: NOW } } });
    const c = await wheelbaseClaimService.report('hou', '17000001', 'op-hou', 'Dent', NOW);
    expect(c.deadline).toEqual(new Date('2026-12-16T12:00:00Z'));
  });
});

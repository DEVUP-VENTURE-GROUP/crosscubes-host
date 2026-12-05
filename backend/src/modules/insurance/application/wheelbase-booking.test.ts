jest.mock('../../notifications/application/notification.service', () => ({ notificationService: { send: jest.fn(async () => undefined) } }));
const api = {
  listBookings: jest.fn(),
  getBooking: jest.fn(),
  availability: jest.fn(),
  insuranceOptions: jest.fn(),
  addons: jest.fn(),
  quote: jest.fn(),
  upsertCustomer: jest.fn(),
  createBooking: jest.fn(),
  checkoutLink: jest.fn(),
  transition: jest.fn(),
  listing: jest.fn(),
  locations: jest.fn(),
  documents: jest.fn(),
  payments: jest.fn(),
  updateDates: jest.fn(),
  drivers: jest.fn(),
  securityDeposits: jest.fn(),
  bookingReport: jest.fn(),
};
let configured = true;
jest.mock('../infrastructure/wheelbase-api.client', () => {
  const actual = jest.requireActual('../infrastructure/wheelbase-api.client');
  return { ...actual, wheelbaseApi: api, wheelbaseApiConfigured: () => configured };
});
const emitted: { name: string; payload: unknown }[] = [];
jest.mock('../../../shared/events/event-bus', () => ({ emit: (name: string, _id: string, payload: unknown) => emitted.push({ name, payload }) }));

import { WheelbaseApiError, type WbBooking } from '../infrastructure/wheelbase-api.client';
import { wheelbaseBookingService, pickupHours, refundedCents, revenueCents, moneyEntries } from './wheelbase-booking.service';
import { wheelbaseReservationService } from './wheelbase-reservation.service';
import { WheelbaseSyncStateModel } from '../infrastructure/wheelbase-sync-state.model';
import { WheelbaseReservationModel } from '../infrastructure/wheelbase-reservation.model';
import { AvailabilityModel } from '../../availability/infrastructure/availability.model';
import { VehicleModel } from '../../vehicles/infrastructure/vehicle.model';
import { HubModel } from '../../hubs/infrastructure/hub.model';
import { UserModel } from '../../users/infrastructure/user.model';
import { EVENTS } from '../../../core/events/event-names';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../../testing/mongo';
import { platformConfigService } from '../../platform-config/application/platform-config.service';
import { hubService } from '../../hubs/application/hub.service';
import { userService } from '../../users/application/user.service';
import { eligibilityService } from '../../bookings/application/eligibility.service';
import { riskService } from '../../risk/application/risk.service';
import { documentComplianceService } from '../../documents/application/document-compliance.service';
import { vehicleLifecycleService } from '../../vehicles/application/vehicle-lifecycle.service';

let bookingCfg: Record<string, unknown> = {};
let risk: 'allow' | 'deny' = 'allow';

const NOW = new Date('2026-12-01T15:00:00Z');
const TERMS = '2026-09-01';
const money = (value: number) => ({ value, currency: 'USD', display: `$${(value / 100).toFixed(2)}` });
const booking = (over: Partial<WbBooking> & Record<string, unknown> = {}): WbBooking =>
  ({
    id: 17000001,
    status: 'negotiating',
    listing: { id: 504956, name: '2024 Buick Envista' },
    renter: { id: 9, first_name: 'Ana', last_name: 'Perez' },
    start_date: '2026-12-10',
    end_date: '2026-12-12',
    totals: { subtotal: money(20000), tax_total: money(2000), discount: money(0), security_deposit: money(25000), total: money(22000) },
    payment: { total: money(22000), total_paid: money(0), balance: money(22000) },
    created_at: '2026-12-01T14:00:00Z',
    updated_at: '2026-12-01T14:00:00Z',
    ...over,
  }) as WbBooking;

let guestId: string;

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestDb();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  configured = true;
  emitted.length = 0;
  Object.values(api).forEach((f) => f.mockReset());
  // Unless a test says otherwise, single-booking and payment reads fail, as a slow Wheelbase would; the read must survive that.
  api.getBooking.mockRejectedValue(new WheelbaseApiError(503, 'not answered'));
  api.payments.mockResolvedValue({ payments: [], payouts: [] });
  api.drivers.mockRejectedValue(new WheelbaseApiError(503, 'not answered'));
  jest.restoreAllMocks();
  bookingCfg = {};
  risk = 'allow';
  const real = await platformConfigService.get();
  jest.spyOn(platformConfigService, 'get').mockImplementation(async () => ({
    ...real,
    booking: { ...real.booking, guestBookingsEnabled: true, minLeadMinutes: 60, maxOpenPendingPerGuest: 3, ...bookingCfg },
    legal: { ...real.legal, termsVersion: TERMS },
  }));
  jest.spyOn(hubService, 'isLive').mockResolvedValue(true);
  jest.spyOn(userService, 'profileStatus').mockResolvedValue({ complete: true } as never);
  jest.spyOn(eligibilityService, 'evaluate').mockResolvedValue({ canRequest: true, eligible: true, blockers: [] } as never);
  jest.spyOn(riskService, 'evaluate').mockImplementation(async () => ({ action: risk, score: risk === 'deny' ? 99 : 0 }) as never);
  jest.spyOn(documentComplianceService, 'hasExpiredMandatoryDoc').mockResolvedValue(false);
  jest.spyOn(vehicleLifecycleService, 'isOperableForBooking').mockResolvedValue(true);
  await HubModel.collection.insertOne({ _id: 'hou', code: 'HOU', name: 'Houston', status: 'live', operatorUserId: 'op-hou', economics: {} } as never);
  await VehicleModel.collection.insertOne({
    _id: 'car-1' as never, hubId: 'hou', location: { type: 'Point', coordinates: [-95.36, 29.76], city: 'Houston', state: 'TX' }, year: 2024, make: 'Buick', model: 'Envista',
    status: 'listed', verificationStatus: 'verified', deletedAt: null, photos: [{ url: 'https://img.example/1.jpg', isCover: true }],
    wheelbase: { rentalId: 504956, name: 'Envista', linkedBy: 'import', insuranceState: 'approved', found: true },
  });
  const u = await UserModel.create({ email: 'ana@example.com', firstName: 'Ana', lastName: 'Perez', phone: '+15555550100', emailVerified: true, roles: ['guest'], status: 'active' });
  guestId = String(u._id);
  api.upsertCustomer.mockResolvedValue({ id: 777, managed_by: 'dealer', email: 'ana@example.com' });
  api.createBooking.mockResolvedValue(booking());
  api.checkoutLink.mockResolvedValue({ type: 'booking', url: 'https://checkout.wheelbasepro.com/link/abc', expires_at: '2026-12-04T00:00:00Z' });
});

// Booking checks pickup against the real clock, so these dates always lie ahead.
const ahead = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const S = ahead(20);
const E = ahead(22);
const trip = { vehicleId: 'car-1', start: S, end: E, acceptedTermsVersion: TERMS };

describe('reading bookings from the Wheelbase API', () => {
  it('records requests without holding dates, holds approved trips, and drops withdrawn ones', async () => {
    api.listBookings.mockResolvedValue([
      booking({ id: 1, status: 'negotiating' }),
      booking({ id: 2, status: 'imminent', start_date: '2026-12-20', end_date: '2026-12-21' }),
      booking({ id: 3, status: 'renter_withdrew' }),
    ]);
    expect(await wheelbaseBookingService.syncBookings(NOW)).toEqual({ bookings: 3, changed: 3, full: true });

    expect(await WheelbaseReservationModel.findById('1').lean()).toMatchObject({ state: 'pending', vehicleId: 'car-1', renterName: 'Ana Perez', source: 'api', money: { subtotalCents: 20000, totalCents: 22000, balanceCents: 22000 } });
    expect(await WheelbaseReservationModel.findById('2').lean()).toMatchObject({ state: 'active', amountCents: 20000 });
    expect(await WheelbaseReservationModel.findById('3').lean()).toMatchObject({ state: 'cancelled' });
    expect((await AvailabilityModel.find({ vehicleId: 'car-1' }).lean()).map((d) => d.dayKey).sort()).toEqual(['2026-12-20', '2026-12-21']);
  });

  it('alerts staff only once the guest has submitted checkout, not while it is a draft, and refuses to approve a draft', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 5, status: 'draft' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    expect(emitted.filter((e) => e.name === EVENTS.WHEELBASE_REQUEST_RECEIVED)).toHaveLength(0);
    await expect(wheelbaseBookingService.act('5', 'approve')).rejects.toThrow('hasn’t finished checkout');

    api.listBookings.mockResolvedValue([booking({ id: 5, status: 'negotiating', updated_at: '2026-12-01T14:30:00Z' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    expect(emitted.filter((e) => e.name === EVENTS.WHEELBASE_REQUEST_RECEIVED)).toHaveLength(1);
  });

  it('alerts staff once for a fresh request, never for old ones met on the first read', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 1 }), booking({ id: 2, created_at: '2026-10-01T00:00:00Z' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    await wheelbaseBookingService.syncBookings(NOW);
    const alerts = emitted.filter((e) => e.name === EVENTS.WHEELBASE_REQUEST_RECEIVED);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].payload).toMatchObject({ reservationId: '1', from: '2026-12-10', to: '2026-12-12', renterName: 'Ana Perez' });
  });

  it('frees the dates when an approved trip is later cancelled', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 2, status: 'imminent' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    expect(await AvailabilityModel.countDocuments({ vehicleId: 'car-1' })).toBe(3);
    api.listBookings.mockResolvedValue([booking({ id: 2, status: 'cancelled_renter', updated_at: '2026-12-01T15:00:00Z' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    expect(await AvailabilityModel.countDocuments({ vehicleId: 'car-1' })).toBe(0);
  });

  it('does nothing while the API is not set up', async () => {
    configured = false;
    expect(await wheelbaseBookingService.syncBookings(NOW)).toBeNull();
    expect(api.listBookings).not.toHaveBeenCalled();
  });
});

describe('reading at scale', () => {
  it('reads every booking once a day and only recent ones in between, skipping unchanged rows', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 1 })]);
    expect(await wheelbaseBookingService.syncBookings(NOW)).toMatchObject({ full: true, changed: 1 });
    expect(api.listBookings).toHaveBeenLastCalledWith({ maxPages: 200 });

    const later = new Date(NOW.getTime() + 10 * 60_000);
    expect(await wheelbaseBookingService.syncBookings(later)).toMatchObject({ full: false, changed: 0 });
    expect(api.listBookings).toHaveBeenLastCalledWith({ startFrom: '2026-10-02' });
    expect(await WheelbaseSyncStateModel.findById('wheelbase').lean()).toMatchObject({ lastBookingsFullAt: NOW });
  });

  it('asks for payments only for changed bookings that have money on them, and keeps the refund', async () => {
    api.listBookings.mockResolvedValue([
      booking({ id: 1, status: 'imminent', payment: { total: money(22000), total_paid: money(22000), balance: money(0) } }),
      booking({ id: 2, status: 'negotiating' }),
    ]);
    api.payments.mockResolvedValue({ payments: [{ id: 9, scheduled: false, type: 'booking_charge', status: 'completed', amount: money(22000), refunded: money(0) }], payouts: [] });
    await wheelbaseBookingService.syncBookings(NOW);
    expect(api.payments).toHaveBeenCalledTimes(1);
    expect(api.payments).toHaveBeenCalledWith(1);

    api.listBookings.mockResolvedValue([booking({ id: 1, status: 'cancelled_renter', updated_at: '2026-12-02T10:00:00Z', payment: { total: money(22000), total_paid: money(22000), balance: money(0) } })]);
    api.payments.mockResolvedValue({
      payments: [{ id: 9, scheduled: false, type: 'booking_charge', status: 'completed', amount: money(22000), refunded: money(15000) }],
      payouts: [{ id: 1, status: 'completed', amount: money(4000) }, { id: 2, status: 'scheduled', amount: money(999) }],
    });
    await wheelbaseBookingService.syncBookings(NOW);
    expect(await WheelbaseReservationModel.findById('1').lean()).toMatchObject({ state: 'cancelled', money: { paidCents: 22000, refundedCents: 15000, payoutCents: 4000 } });
  });

  it('reads refunds once for a paid booking stored before refunds were tracked', async () => {
    const paid = booking({ id: 7, status: 'imminent', payment: { total: money(22000), total_paid: money(22000), balance: money(0) } });
    await WheelbaseReservationModel.create({ _id: '7', rentalId: 504956, status: 'imminent', state: 'active', period: { start: new Date('2026-12-10T12:00:00Z'), end: new Date('2026-12-12T12:00:00Z') }, sourceUpdatedAt: new Date(paid.updated_at!), money: { subtotalCents: 20000, taxCents: 2000, depositCents: 0, totalCents: 22000, paidCents: 22000 } });
    api.listBookings.mockResolvedValue([paid]);
    api.getBooking.mockResolvedValue({ ...paid, line_items: [{ type: 'rental', name: 'Rental', quantity: 1, amount: money(20000), tax_amount: money(0), required: false }] });
    api.payments.mockResolvedValue({ payments: [{ id: 1, scheduled: false, type: 'booking_charge', status: 'completed', amount: money(22000), refunded: money(5000) }], payouts: [] });
    await wheelbaseBookingService.syncBookings(NOW);
    expect(await WheelbaseReservationModel.findById('7').lean()).toMatchObject({ money: { refundedCents: 5000 } });
    await wheelbaseBookingService.syncBookings(new Date(NOW.getTime() + 60_000));
    expect(api.payments).toHaveBeenCalledTimes(1);
  });

  it('adds up refunds from charges, or else from settled refund entries', () => {
    expect(refundedCents([{ id: 1, scheduled: false, type: 'booking_charge', status: 'completed', amount: money(100), refunded: money(40) }])).toBe(40);
    expect(refundedCents([
      { id: 2, scheduled: false, type: 'refund', status: 'completed', amount: money(30) },
      { id: 3, scheduled: true, type: 'refund', status: 'scheduled', amount: money(99) },
    ])).toBe(30);
    expect(refundedCents([])).toBe(0);
  });
});

describe('what the car earned', () => {
  const line = (type: string, value: number) => ({ type, name: type, quantity: 1, amount: money(value), tax_amount: money(0), required: false });

  it('counts rental, delivery and extras less discount, never protection, e-signature or Wheelbase’s fee', () => {
    expect(revenueCents({ line_items: [line('rental', 90000), line('service', 56064), line('service', 100)], totals: { subtotal: money(146164), tax_total: money(0), discount: money(0), security_deposit: money(0), total: money(146164) } })).toBe(90000);
    expect(revenueCents({ line_items: [line('rental', 15000), line('delivery', 3000), line('service_fee', 2250)], totals: { subtotal: money(0), tax_total: money(0), discount: money(2000), security_deposit: money(0), total: money(0) } })).toBe(16000);
    expect(revenueCents({ totals: undefined })).toBeUndefined();
  });

  it('reads a booked trip in full for its earnings, and keeps them when a later list read has no line items', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 1, status: 'imminent' })]);
    api.getBooking.mockResolvedValue({ ...booking({ id: 1, status: 'imminent' }), line_items: [line('rental', 15000), line('service', 5000)] });
    await wheelbaseBookingService.syncBookings(NOW);
    expect(await WheelbaseReservationModel.findById('1').lean()).toMatchObject({ amountCents: 15000, money: { subtotalCents: 20000, revenueCents: 15000 } });

    api.listBookings.mockResolvedValue([booking({ id: 1, status: 'returned', updated_at: '2026-12-05T10:00:00Z' })]);
    api.getBooking.mockRejectedValue(new WheelbaseApiError(503, 'down'));
    await wheelbaseBookingService.syncBookings(NOW);
    expect(await WheelbaseReservationModel.findById('1').lean()).toMatchObject({ state: 'completed', amountCents: 15000, money: { revenueCents: 15000 } });
  });
});

describe('same-day returns and dates changed in checkout', () => {
  const report = (id: number, start: string, end: string, st: string, et: string, extra: Record<string, unknown> = {}) => ({
    id, dates: { start_date: start, end_date: end, start_time: { value: st }, end_time: { value: et } }, usage: { mileage_out: 1000, mileage_in: 1180, mileage_used: 180 }, ...extra,
  });

  it('moves a 0-hour CrossCubes request (return at or before pickup time) to the next day, once', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    api.listBookings.mockResolvedValue([booking({ status: 'draft', start_date: S, end_date: S, updated_at: '2026-12-01T17:43:00Z' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    const next = new Date(Date.parse(`${S}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    api.updateDates.mockResolvedValue(booking({ status: 'draft', start_date: S, end_date: next, updated_at: '2026-12-01T17:44:00Z' }));
    api.bookingReport.mockResolvedValue([report(17000001, S, S, '12:00', '12:00')]);

    await wheelbaseBookingService.syncBookingDetails(NOW);
    expect(api.updateDates).toHaveBeenCalledWith(17000001, { start_date: S, end_date: next });
    expect((await WheelbaseReservationModel.findById('17000001').lean())!.period.end.toISOString().slice(0, 10)).toBe(next);
    await wheelbaseBookingService.syncBookingDetails(NOW);
    expect(api.updateDates).toHaveBeenCalledTimes(1);
  });

  it('leaves a same-day rental with real hours alone, and lets the hub approve it', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    api.listBookings.mockResolvedValue([booking({ status: 'negotiating', start_date: S, end_date: S, updated_at: '2026-12-01T17:43:00Z' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    api.bookingReport.mockResolvedValue([report(17000001, S, S, '07:00', '19:00')]);
    await wheelbaseBookingService.syncBookingDetails(NOW);
    expect(api.updateDates).not.toHaveBeenCalled();
    expect(await WheelbaseReservationModel.findById('17000001').lean()).toMatchObject({ times: { start: '07:00', end: '19:00' }, mileage: { used: 180 } });
    api.transition.mockResolvedValue(booking({ status: 'approved' }));
    api.getBooking.mockResolvedValue(booking({ status: 'approved', start_date: S, end_date: S, updated_at: '2026-12-01T18:00:00Z' }));
    await expect(wheelbaseBookingService.act('17000001', 'approve')).resolves.toMatchObject({ state: 'active' });
  });

  it('never approves a 0-hour trip: tries the fix, and refuses if Wheelbase will not take it', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    api.listBookings.mockResolvedValue([booking({ status: 'negotiating', start_date: S, end_date: S, updated_at: '2026-12-01T17:43:00Z' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    api.updateDates.mockRejectedValue(new WheelbaseApiError(400, 'Dates are not available'));
    api.bookingReport.mockResolvedValue([report(17000001, S, S, '12:00', '11:00')]);
    await wheelbaseBookingService.syncBookingDetails(NOW);
    await expect(wheelbaseBookingService.act('17000001', 'approve')).rejects.toMatchObject({ code: 'SAME_DAY_TRIP' });
    expect(api.transition).not.toHaveBeenCalled();
  });

  it('never changes a 0-hour trip not booked on CrossCubes, but still refuses to approve it', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 55, status: 'negotiating', start_date: '2026-12-10', end_date: '2026-12-10' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    api.bookingReport.mockResolvedValue([report(55, '2026-12-10', '2026-12-10', '12:00', '12:00')]);
    await wheelbaseBookingService.syncBookingDetails(NOW);
    expect(api.updateDates).not.toHaveBeenCalled();
    await expect(wheelbaseBookingService.act('55', 'approve')).rejects.toMatchObject({ code: 'SAME_DAY_TRIP' });
  });

  it('shows a booking made on Wheelbase directly to the CrossCubes guest with the same confirmed email, never an unconfirmed one', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 61, status: 'imminent' }), booking({ id: 62, status: 'imminent' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    await UserModel.create({ email: 'unverified@example.com', firstName: 'U', lastName: 'V', emailVerified: false, roles: ['guest'], status: 'active' });
    api.bookingReport.mockResolvedValue([
      report(61, '2026-12-10', '2026-12-12', '10:00', '10:00', { renter: { email: 'ANA@example.com' } }),
      report(62, '2026-12-10', '2026-12-12', '10:00', '10:00', { renter: { email: 'unverified@example.com' } }),
    ]);
    await wheelbaseBookingService.syncBookingDetails(NOW);
    expect(await WheelbaseReservationModel.findById('61').lean()).toMatchObject({ userId: guestId });
    expect((await WheelbaseReservationModel.findById('62').lean())!.userId).toBeUndefined();
    expect((await wheelbaseBookingService.mine(guestId)).map((t) => t.id)).toContain('61');
  });

  it('tells the guest when the dates in Wheelbase differ from what they picked', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    const later = new Date(Date.parse(`${E}T12:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10);
    api.listBookings.mockResolvedValue([booking({ status: 'draft', start_date: S, end_date: later, updated_at: '2026-12-01T18:00:00Z' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    const [t] = await wheelbaseBookingService.mine(guestId);
    expect(t).toMatchObject({ datesChanged: true, zeroHour: false, bookedStart: S, bookedEnd: E, end: later });
  });
});

describe('driver licence checks', () => {
  const driver = (status: string, isRenter = true) => ({ id: 1, first_name: 'Ana', last_name: 'Perez', is_renter: isRenter, verified: status === 'driver_verified', verification_status: status, age_verified: true });

  it('shows the city and the guest who may drive, and marks the trip cleared only when everyone is verified', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    api.drivers.mockResolvedValue([driver('driver_verified'), driver('waiting_on_renter', false)]);
    const list = await wheelbaseBookingService.drivers({ hubId: 'hou' }, '17000001');
    expect(list).toEqual([
      expect.objectContaining({ isRenter: true, cleared: true, label: 'Licence verified' }),
      expect.objectContaining({ isRenter: false, cleared: false, label: 'Waiting for the driver to finish verification' }),
    ]);
    expect(await WheelbaseReservationModel.findById('17000001').lean()).toMatchObject({ driverCheck: { cleared: false } });

    api.drivers.mockResolvedValue([driver('driver_verified')]);
    await wheelbaseBookingService.drivers({ userId: guestId }, '17000001');
    expect((await wheelbaseBookingService.mine(guestId))[0]).toMatchObject({ licenceCleared: true });

    await expect(wheelbaseBookingService.drivers({ hubId: 'dal' }, '17000001')).rejects.toThrow('not found');
    await expect(wheelbaseBookingService.drivers({ userId: 'someone-else' }, '17000001')).rejects.toThrow('not found');
  });

  it('reads drivers when a submitted request is refreshed, never for an unfinished checkout', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 1, status: 'draft' }), booking({ id: 2, status: 'negotiating' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    api.getBooking.mockImplementation(async (id: number) => booking({ id, status: id === 1 ? 'draft' : 'negotiating', updated_at: '2026-12-01T14:55:00Z' }));
    api.drivers.mockResolvedValue([driver('driver_verified')]);
    await wheelbaseBookingService.refreshOpen({ hubId: 'hou' }, NOW);
    expect(api.drivers).toHaveBeenCalledTimes(1);
    expect(api.drivers).toHaveBeenCalledWith(2);
  });
});

describe('security deposits', () => {
  const dep = (id: number, over: Record<string, unknown> = {}) => ({
    booking: { id, status: 'Completed' }, amount: money(25000), claimed_amount: money(0), status: 'held',
    outstanding: true, overdue: false, days_since_trip_end: 2, days_held: 4, max_hold_days: 14, over_max_hold: false, ...over,
  });

  it('copies each booking’s deposit from Wheelbase’s report and counts held, overdue and claimed for HQ', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 1, status: 'returned' }), booking({ id: 2, status: 'returned' }), booking({ id: 3, status: 'imminent' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    api.securityDeposits.mockResolvedValue([
      dep(1),
      dep(2, { status: 'held', overdue: true, days_since_trip_end: 20 }),
      dep(3, { status: 'claimed', outstanding: false, claimed_amount: money(15000) }),
      dep(999),
    ]);
    expect(await wheelbaseBookingService.syncDeposits(NOW)).toBe(4);
    expect(await WheelbaseReservationModel.findById('2').lean()).toMatchObject({ deposit: { status: 'held', amountCents: 25000, outstanding: true, overdue: true } });
    expect(await WheelbaseReservationModel.countDocuments({ _id: '999' })).toBe(0);
    expect((await wheelbaseReservationService.analytics({}, NOW)).deposits).toEqual({ held: 2, heldCents: 50000, overdue: 1, claimedCents: 15000 });
  });

  it('does nothing, quietly, with a key that has no Reports permission', async () => {
    api.securityDeposits.mockRejectedValue(new WheelbaseApiError(403, 'missing scope'));
    expect(await wheelbaseBookingService.syncDeposits(NOW)).toBeNull();
  });
});

describe('guest changes dates before approval', () => {
  it('moves the guest’s own request to new dates in Wheelbase, and refuses a confirmed trip or someone else’s', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    const s2 = ahead(30), e2 = ahead(33);
    api.quote.mockResolvedValue({ dates: { start_date: s2, end_date: e2, duration_nights: 3 }, trip_details: { minimum_days: 1 } });
    api.updateDates.mockResolvedValue(booking({ status: 'negotiating', start_date: s2, end_date: e2, updated_at: '2026-12-02T09:00:00Z' }));
    const t = await wheelbaseBookingService.changeDates(guestId, '17000001', { start: s2, end: e2 });
    expect(api.updateDates).toHaveBeenCalledWith(17000001, { start_date: s2, end_date: e2 });
    expect(t).toMatchObject({ start: s2, end: e2, datesChanged: false });

    await expect(wheelbaseBookingService.changeDates('someone-else', '17000001', { start: s2, end: e2 })).rejects.toThrow('not found');
    await WheelbaseReservationModel.updateOne({ _id: '17000001' }, { $set: { state: 'active', status: 'imminent' } });
    await expect(wheelbaseBookingService.changeDates(guestId, '17000001', { start: s2, end: e2 })).rejects.toMatchObject({ code: 'NOT_PENDING' });
  });
});

describe('HQ analytics', () => {
  it('counts states, booked value, paid, refunded, share on CrossCubes, cities and requests per day, drafts apart', async () => {
    const paid = (total: number, refunded = 0) => ({ total: money(total), total_paid: money(total), balance: money(0), ...(refunded ? {} : {}) });
    api.listBookings.mockResolvedValue([
      booking({ id: 1, status: 'imminent', payment: paid(22000) }),
      booking({ id: 2, status: 'returned', payment: paid(22000) }),
      booking({ id: 3, status: 'negotiating' }),
      booking({ id: 4, status: 'draft' }),
      booking({ id: 5, status: 'cancelled_renter', payment: paid(22000) }),
    ]);
    api.payments.mockImplementation(async (id: number) => ({ payments: id === 5 ? [{ id: 1, scheduled: false, type: 'booking_charge', status: 'completed', amount: money(22000), refunded: money(22000) }] : [], payouts: [] }));
    await wheelbaseBookingService.syncBookings(NOW);
    await WheelbaseReservationModel.updateOne({ _id: '1' }, { $set: { userId: 'guest-1' } });

    const a = await wheelbaseReservationService.analytics({}, NOW);
    expect(a.byState).toEqual({ active: 1, completed: 1, pending: 1, checkout_open: 1, cancelled: 1 });
    expect(a.totals).toEqual({ requests: 4, booked: 2, grossCents: 44000, paidCents: 66000, payoutCents: 0, refundedCents: 22000, scheduledCents: 0, onCrossCubes: 1 });
    expect((await wheelbaseReservationService.analytics({ source: 'crosscubes' }, NOW)).totals).toMatchObject({ requests: 1, booked: 1, grossCents: 22000 });
    expect((await wheelbaseReservationService.analytics({ period: 'month' }, new Date('2027-01-15T00:00:00Z'))).totals).toMatchObject({ requests: 0, booked: 0 });
    expect(a.byHub).toEqual([{ hubId: 'hou', name: 'Houston', bookings: 4, booked: 2, grossCents: 44000, waiting: 1 }]);
    expect(a.perDay).toHaveLength(14);
    expect(a.perDay.at(-1)).toEqual({ day: '2026-12-01', count: 4 });
  });
});

describe('live refresh when a guest or hub opens their list', () => {
  it('re-reads open bookings from Wheelbase, at most once a minute, and leaves closed ones alone', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 1, status: 'draft' }), booking({ id: 2, status: 'cancelled_renter' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    await WheelbaseReservationModel.updateMany({}, { $set: { userId: guestId } });

    api.getBooking.mockResolvedValue(booking({ id: 1, status: 'negotiating', updated_at: '2026-12-01T14:50:00Z' }));
    expect(await wheelbaseBookingService.refreshOpen({ userId: guestId }, NOW)).toBe(1);
    expect(api.getBooking).toHaveBeenCalledWith(1);
    expect(await WheelbaseReservationModel.findById('1').lean()).toMatchObject({ status: 'negotiating', userId: guestId });

    expect(await wheelbaseBookingService.refreshOpen({ userId: guestId }, new Date(NOW.getTime() + 30_000))).toBe(0);
    expect(await wheelbaseBookingService.refreshOpen({ userId: guestId }, new Date(NOW.getTime() + 90_000))).toBe(1);
  });

  it('keeps showing the stored booking when Wheelbase is down', async () => {
    api.listBookings.mockResolvedValue([booking({ id: 1, status: 'imminent' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    api.getBooking.mockRejectedValue(new WheelbaseApiError(503, 'down'));
    expect(await wheelbaseBookingService.refreshOpen({ hubId: 'hou' }, NOW)).toBe(1);
    expect(await WheelbaseReservationModel.findById('1').lean()).toMatchObject({ state: 'active' });
  });
});

describe('booking on CrossCubes', () => {
  it('places the request under the guest’s own Wheelbase customer and returns the Wheelbase checkout', async () => {
    const r = await wheelbaseBookingService.book(guestId, { ...trip, insuranceOptionId: 'bun_1' }, { ip: '203.0.113.9' });
    expect(r).toEqual({ reservationId: '17000001', checkoutUrl: 'https://checkout.wheelbasepro.com/link/abc' });
    expect(api.upsertCustomer).toHaveBeenCalledWith({ first_name: 'Ana', last_name: 'Perez', email: 'ana@example.com', phone: '+15555550100' });
    expect(api.createBooking).toHaveBeenCalledWith(
      { listing_id: 504956, start_date: S, end_date: E, customer_id: 777, insurance_option_id: 'bun_1' },
      expect.stringMatching(/^[0-9a-f]{64}$/),
    );
    expect(api.checkoutLink).toHaveBeenCalledWith(17000001, 'booking');
    expect(await WheelbaseReservationModel.findById('17000001').lean()).toMatchObject({ userId: guestId, customerId: 777, state: 'pending', vehicleId: 'car-1', acceptedTerms: { version: TERMS, ip: '203.0.113.9' } });

    const mine = await wheelbaseBookingService.mine(guestId);
    expect(mine).toEqual([expect.objectContaining({ id: '17000001', car: '2024 Buick Envista', photoUrl: 'https://img.example/1.jpg', start: S, end: E, canPay: true })]);
  });

  it('asking twice for the same trip gives the same booking, not a second one', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    const again = await wheelbaseBookingService.book(guestId, trip);
    expect(again.reservationId).toBe('17000001');
    expect(api.createBooking).toHaveBeenCalledTimes(1);
  });

  it('asking again after a declined request makes a new booking with a new key', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    await WheelbaseReservationModel.updateOne({ _id: '17000001' }, { $set: { state: 'cancelled', status: 'owner_declined' } });
    api.createBooking.mockResolvedValue(booking({ id: 17000002 }));
    expect((await wheelbaseBookingService.book(guestId, trip)).reservationId).toBe('17000002');
    const [first, second] = api.createBooking.mock.calls.map((c) => c[1]);
    expect(first).not.toBe(second);
  });

  it('keeps the guest’s link to the booking when the account read later refreshes it', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    api.listBookings.mockResolvedValue([booking({ status: 'imminent', updated_at: '2026-12-02T10:00:00Z' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    expect(await WheelbaseReservationModel.findById('17000001').lean()).toMatchObject({ userId: guestId, customerId: 777, state: 'active' });
  });

  it('keeps every CrossCubes booking rule: the switch, current Terms, notice, open requests and the risk check', async () => {
    bookingCfg = { guestBookingsEnabled: false, guestBookingsPausedMessage: 'Back soon' };
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toThrow('Back soon');
    bookingCfg = {};
    await expect(wheelbaseBookingService.book(guestId, { ...trip, acceptedTermsVersion: 'old' })).rejects.toThrow('Terms');
    bookingCfg = { minLeadMinutes: 60 * 24 * 30 };
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toThrow('before pickup');
    bookingCfg = { maxOpenPendingPerGuest: 1 };
    await WheelbaseReservationModel.create({ _id: '1', rentalId: 1, status: 'negotiating', state: 'pending', period: { start: new Date(), end: new Date() }, userId: guestId });
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toThrow('too many booking requests');
    bookingCfg = {};
    risk = 'deny';
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toThrow('could not complete');
    expect(api.createBooking).not.toHaveBeenCalled();
  });

  it('refuses a fleet account booking its own car, and a city that is not live', async () => {
    jest.spyOn(hubService, 'isLive').mockResolvedValueOnce(false);
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toThrow('not taking bookings in this area');
    jest.spyOn(eligibilityService, 'evaluate').mockResolvedValueOnce({ canRequest: false, blockers: [] } as never);
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toThrow('cannot book');
    expect(api.createBooking).not.toHaveBeenCalled();
  });

  it('refuses a trip shorter than the car’s minimum stay for those dates', async () => {
    api.quote.mockResolvedValue({ dates: { start_date: S, end_date: E, duration_nights: 2 }, trip_details: { minimum_days: 3 } });
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toMatchObject({ code: 'MINIMUM_STAY' });
    expect(api.createBooking).not.toHaveBeenCalled();
    api.quote.mockResolvedValue({ dates: { start_date: S, end_date: E, duration_nights: 2 }, trip_details: { minimum_days: 2 } });
    await expect(wheelbaseBookingService.book(guestId, trip)).resolves.toMatchObject({ reservationId: '17000001' });
  });

  it('asks for a confirmed email in place, using the shared eligibility rule', async () => {
    jest.spyOn(eligibilityService, 'evaluate').mockResolvedValueOnce({ canRequest: true, eligible: false, blockers: ['email_unverified'] } as never);
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toMatchObject({ code: 'EMAIL_UNVERIFIED' });
    expect(api.createBooking).not.toHaveBeenCalled();
  });

  it('takes a missing name and mobile from the booking box, saves them to the account, and books', async () => {
    await UserModel.updateOne({ _id: guestId }, { $unset: { lastName: 1, phone: 1 } });
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toMatchObject({ code: 'NAME_REQUIRED' });
    await wheelbaseBookingService.book(guestId, { ...trip, guest: { lastName: ' Perez ', phone: '+1 555 555 0199' } });
    expect(await UserModel.findById(guestId).lean()).toMatchObject({ firstName: 'Ana', lastName: 'Perez', phone: '+1 555 555 0199' });
    expect(api.upsertCustomer).toHaveBeenCalledWith(expect.objectContaining({ first_name: 'Ana', last_name: 'Perez', phone: '+1 555 555 0199' }));
  });

  it('refuses a car that is not insured, and past or backwards dates', async () => {
    await expect(wheelbaseBookingService.book(guestId, { ...trip, start: '2026-01-01', end: '2026-01-03' })).rejects.toThrow('past');
    await expect(wheelbaseBookingService.book(guestId, { ...trip, end: ahead(19) })).rejects.toThrow('Return must be after pickup');
    await VehicleModel.updateOne({ _id: 'car-1' }, { $set: { 'wheelbase.insuranceState': 'pending' } });
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toThrow('isn’t available');
  });

  it('passes on Wheelbase’s own reason when it refuses the dates', async () => {
    api.createBooking.mockRejectedValue(new WheelbaseApiError(400, 'Dates are not available'));
    await expect(wheelbaseBookingService.book(guestId, trip)).rejects.toThrow('Dates are not available');
    expect(await WheelbaseReservationModel.countDocuments()).toBe(0);
  });

  it('still records the booking when Wheelbase will not open a checkout link', async () => {
    api.checkoutLink.mockRejectedValue(new WheelbaseApiError(400, 'marketplace customer'));
    expect(await wheelbaseBookingService.book(guestId, trip)).toEqual({ reservationId: '17000001', checkoutUrl: null });
  });

  it('only the guest who booked can get a payment link', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    await expect(wheelbaseBookingService.payLink('someone-else', '17000001')).rejects.toThrow('not found');
    expect(await wheelbaseBookingService.payLink(guestId, '17000001')).toEqual({ checkoutUrl: 'https://checkout.wheelbasepro.com/link/abc' });
  });
});

describe('what Wheelbase offers on a car', () => {
  it('brings protection, extras, delivery, prices, pickup place and taken days into one answer', async () => {
    api.insuranceOptions.mockResolvedValue([
      { id: 'b2', name: 'Auto Basic', tier: 2, is_default: false, description: '', disclaimer: '', price_per_day: money(4382), deductible: money(250000), features: [] },
      { id: 'b0', name: 'Roamly Rental Shield', tier: 0, is_default: false, description: '', disclaimer: '', price_per_day: money(1050), deductible: money(0), features: [] },
    ]);
    api.addons.mockResolvedValue([]);
    api.listing.mockResolvedValue({
      id: 504956, instant_book: null, rating: null, reviews_count: null, security_deposit: null,
      prices: { day: money(8000), week: money(56000), month: money(224000) },
      location: { id: 12000, name: 'Main Location', city: 'Irving', state: 'TX' },
      delivery: { available: true, unit: 'mile', included: 0, included_period: 'trip', tiers: [{ up_to: 5, per_unit: money(0), minimum_fee: money(0) }] },
    });
    api.availability.mockResolvedValue({ unavailable: [{ start_date: '2026-12-20', end_date: '2026-12-22' }] });
    api.locations.mockRejectedValue(new WheelbaseApiError(503, 'down'));

    const o = await wheelbaseBookingService.options('car-1');
    expect(o.insurance.map((i) => i.name)).toEqual(['Roamly Rental Shield', 'Auto Basic']);
    expect(o).toMatchObject({
      delivery: { unit: 'mile', tiers: [{ upTo: 5 }] },
      prices: { week: { display: '$560.00' } },
      securityDeposit: null,
      instantBook: false,
      pickup: { name: 'Main Location', city: 'Irving', hours: null },
      unavailable: [{ start: '2026-12-20', end: '2026-12-22' }],
    });
  });

  it('sends a delivery address to Wheelbase so it prices the fee, and books with it', async () => {
    const delivery = { address: { line_1: '1 Main St', city: 'Dallas', state: 'TX', zip: '75201' } };
    api.quote.mockResolvedValue({});
    await wheelbaseBookingService.quote({ ...trip, delivery });
    expect(api.quote).toHaveBeenCalledWith(expect.objectContaining({ delivery: { address: { ...delivery.address, country: 'US' } } }));
    await wheelbaseBookingService.book(guestId, { ...trip, delivery });
    expect(api.createBooking.mock.calls[0][0]).toMatchObject({ delivery: { address: { zip: '75201', country: 'US' } } });
  });
});

describe('pickup hours', () => {
  it('turns Wheelbase’s time objects into text and leaves out days with no hours', () => {
    expect(pickupHours({
      monday: { closed: false, open: { value: '07:00', display: '7:00 AM' }, close: { value: '19:00', display: '7:00 PM' } },
      tuesday: { closed: false, open: null, close: null },
      sunday: { closed: true, open: null, close: null },
    })).toEqual({ monday: { closed: false, open: '7:00 AM', close: '7:00 PM' }, sunday: { closed: true, open: null, close: null } });
    expect(pickupHours({ monday: { closed: false, open: null, close: null } })).toBeNull();
    expect(pickupHours(undefined)).toBeNull();
  });
});

describe('the guest’s own booking', () => {
  it('shows only their own papers, and lets only them cancel', async () => {
    await wheelbaseBookingService.book(guestId, trip);
    api.documents.mockResolvedValue({ generated: [{ type: 'receipt', url: 'https://x/r.pdf' }, { type: 'claims_form', url: 'https://x/c.pdf' }, { type: 'esign_receipt', url: 'https://x/e.pdf' }, { type: 'contract', url: 'javascript:alert(1)' }] });
    expect(await wheelbaseBookingService.documents({ userId: guestId }, '17000001')).toEqual([
      { type: 'receipt', label: 'Receipt', url: 'https://x/r.pdf' },
      { type: 'claims_form', label: 'Damage claim form', url: 'https://x/c.pdf' },
    ]);
    await expect(wheelbaseBookingService.documents({ userId: 'someone-else' }, '17000001')).rejects.toThrow('not found');
    expect(await wheelbaseBookingService.documents({ hubId: 'hou' }, '17000001')).toHaveLength(2);
    await expect(wheelbaseBookingService.documents({ hubId: 'dal' }, '17000001')).rejects.toThrow('not found');

    await expect(wheelbaseBookingService.cancelMine('someone-else', '17000001')).rejects.toThrow('not found');
    api.transition.mockResolvedValue(booking({ status: 'renter_withdrew' }));
    api.getBooking.mockResolvedValue(booking({ status: 'renter_withdrew', updated_at: '2026-12-01T18:00:00Z' }));
    expect(await wheelbaseBookingService.cancelMine(guestId, '17000001')).toMatchObject({ state: 'cancelled' });
    // A request is ended by declining it; Wheelbase cancels only confirmed trips.
    expect(api.transition).toHaveBeenCalledWith(17000001, 'decline', { reason: 'Withdrawn by the guest on CrossCubes', notify: true });
  });
});

describe('staff answering a request', () => {
  it('approves a waiting request in Wheelbase and refreshes it here', async () => {
    api.listBookings.mockResolvedValue([booking()]);
    await wheelbaseBookingService.syncBookings(NOW);
    api.transition.mockResolvedValue(booking({ status: 'approved' }));
    api.getBooking.mockResolvedValue(booking({ status: 'approved', updated_at: '2026-12-01T16:00:00Z' }));

    expect(await wheelbaseBookingService.act('17000001', 'approve')).toEqual({ reservationId: '17000001', status: 'approved', state: 'active' });
    expect(api.transition).toHaveBeenCalledWith(17000001, 'approve', { notify: true });
    expect(await WheelbaseReservationModel.findById('17000001').lean()).toMatchObject({ state: 'active' });
  });

  it('cancels a confirmed trip with cancel, as Wheelbase requires', async () => {
    api.listBookings.mockResolvedValue([booking({ status: 'imminent' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    api.transition.mockResolvedValue(booking({ status: 'cancelled_owner' }));
    api.getBooking.mockResolvedValue(booking({ status: 'cancelled_owner', updated_at: '2026-12-01T16:00:00Z' }));
    await wheelbaseBookingService.act('17000001', 'cancel');
    expect(api.transition).toHaveBeenCalledWith(17000001, 'cancel', { notify: true });
  });

  it('lets a city answer only its own bookings', async () => {
    api.listBookings.mockResolvedValue([booking()]);
    await wheelbaseBookingService.syncBookings(NOW);
    await expect(wheelbaseBookingService.act('17000001', 'approve', undefined, { hubId: 'dal' })).rejects.toThrow('not found');
    expect(api.transition).not.toHaveBeenCalled();
    api.transition.mockResolvedValue(booking({ status: 'approved' }));
    api.getBooking.mockResolvedValue(booking({ status: 'approved', updated_at: '2026-12-01T16:00:00Z' }));
    expect(await wheelbaseBookingService.act('17000001', 'approve', undefined, { hubId: 'hou' })).toMatchObject({ state: 'active' });
  });

  it('will not approve a trip that is already approved', async () => {
    api.listBookings.mockResolvedValue([booking({ status: 'imminent' })]);
    await wheelbaseBookingService.syncBookings(NOW);
    await expect(wheelbaseBookingService.act('17000001', 'approve')).rejects.toThrow('Only a request waiting');
    expect(api.transition).not.toHaveBeenCalled();
  });
});

describe('instant booking for guests who book on CrossCubes', () => {
  const seedOurs = () =>
    WheelbaseReservationModel.create({
      _id: '17000001', rentalId: 504956, vehicleId: 'car-1', hubId: 'hou', status: 'draft', state: 'pending', userId: guestId,
      period: { start: new Date('2026-12-10T12:00:00Z'), end: new Date('2026-12-12T12:00:00Z') }, acceptedTerms: { version: TERMS, acceptedAt: NOW },
    });
  const requests = () => emitted.filter((e) => e.name === EVENTS.WHEELBASE_REQUEST_RECEIVED);

  it('approves the booking once checkout is done, without asking the city, and only once', async () => {
    await seedOurs();
    api.listBookings.mockResolvedValue([booking()]);
    await wheelbaseBookingService.syncBookings(NOW);
    expect(requests()).toHaveLength(0);

    api.transition.mockResolvedValue(booking({ status: 'approved' }));
    api.getBooking.mockResolvedValue(booking({ status: 'approved', updated_at: '2026-12-01T16:00:00Z' }));
    expect(await wheelbaseBookingService.instantApprove(NOW)).toBe(1);
    expect(api.transition).toHaveBeenCalledWith(17000001, 'approve', { notify: true });
    expect(await WheelbaseReservationModel.findById('17000001').lean()).toMatchObject({ state: 'active', instantTriedAt: NOW });
    expect(await wheelbaseBookingService.instantApprove(NOW)).toBe(0);
    expect(api.transition).toHaveBeenCalledTimes(1);
  });

  it('leaves an unfinished checkout alone', async () => {
    await seedOurs();
    expect(await wheelbaseBookingService.instantApprove(NOW)).toBe(0);
    expect(api.transition).not.toHaveBeenCalled();
    expect((await WheelbaseReservationModel.findById('17000001').lean())!.instantTriedAt).toBeUndefined();
  });

  it('hands the booking to the city when Wheelbase refuses, and does not try again', async () => {
    await seedOurs();
    api.listBookings.mockResolvedValue([booking()]);
    await wheelbaseBookingService.syncBookings(NOW);
    api.transition.mockRejectedValue(new WheelbaseApiError(422, 'Dates are no longer available'));
    expect(await wheelbaseBookingService.instantApprove(NOW)).toBe(0);
    expect(requests()).toHaveLength(1);
    expect(requests()[0].payload).toMatchObject({ reservationId: '17000001', hubId: 'hou', from: '2026-12-10' });
    await wheelbaseBookingService.instantApprove(NOW);
    expect(api.transition).toHaveBeenCalledTimes(1);
  });

  it('never approves bookings made directly in Wheelbase, and asks the city when instant booking is off', async () => {
    api.listBookings.mockResolvedValue([booking()]);
    await wheelbaseBookingService.syncBookings(NOW);
    expect(requests()).toHaveLength(1);
    expect(await wheelbaseBookingService.instantApprove(NOW)).toBe(0);
    expect(api.transition).not.toHaveBeenCalled();

    await clearTestDb();
    emitted.length = 0;
    const real = await platformConfigService.get();
    jest.spyOn(platformConfigService, 'get').mockResolvedValue({ ...real, insurance: { ...real.insurance, instantBook: false } });
    await VehicleModel.collection.insertOne({ _id: 'car-1' as never, hubId: 'hou', location: { type: 'Point', coordinates: [-95.36, 29.76] }, year: 2024, make: 'Buick', model: 'Envista', status: 'listed', deletedAt: null, wheelbase: { rentalId: 504956, name: 'Envista', linkedBy: 'import', insuranceState: 'approved', found: true } });
    await seedOurs();
    await wheelbaseBookingService.syncBookings(NOW);
    expect(requests()).toHaveLength(1);
    expect(await wheelbaseBookingService.instantApprove(NOW)).toBe(0);
  });
});

describe('guests who finish checkout on Wheelbase and never come back', () => {
  const seed = (acceptedAt = NOW) =>
    WheelbaseReservationModel.create({
      _id: '17000001', rentalId: 504956, vehicleId: 'car-1', hubId: 'hou', status: 'draft', state: 'pending', userId: guestId,
      period: { start: new Date('2026-12-10T12:00:00Z'), end: new Date('2026-12-12T12:00:00Z') }, acceptedTerms: { version: TERMS, acceptedAt },
    });

  it('re-reads open checkouts every minute and confirms the paid ones', async () => {
    await seed();
    api.getBooking.mockResolvedValue(booking({ status: 'negotiating', updated_at: '2026-12-01T15:30:00Z' }));
    api.transition.mockResolvedValue(booking({ status: 'approved' }));
    expect(await wheelbaseBookingService.watchCheckouts(NOW)).toBe(1);
    expect(api.transition).toHaveBeenCalledWith(17000001, 'approve', { notify: true });

    api.getBooking.mockClear();
    expect(await wheelbaseBookingService.watchCheckouts(new Date(NOW.getTime() + 20_000))).toBe(0);
    expect(api.getBooking).not.toHaveBeenCalled();
  });

  it('leaves old abandoned checkouts to the regular read', async () => {
    await seed(new Date(NOW.getTime() - 5 * 86_400_000));
    expect(await wheelbaseBookingService.watchCheckouts(NOW)).toBe(0);
  });

  it('answers the waiting page from Wheelbase, at most every few seconds, and only for the guest’s own booking', async () => {
    await seed();
    api.getBooking.mockResolvedValue(booking({ status: 'negotiating', updated_at: '2026-12-01T15:30:00Z' }));
    api.transition.mockResolvedValue(booking({ status: 'approved' }));
    const first = await wheelbaseBookingService.live(guestId, '17000001', NOW);
    expect(first).toMatchObject({ id: '17000001', checkoutOpen: false });
    expect(api.getBooking).toHaveBeenCalledTimes(2);

    api.getBooking.mockClear();
    await wheelbaseBookingService.live(guestId, '17000001', new Date(NOW.getTime() + 2_000));
    expect(api.getBooking).not.toHaveBeenCalled();
    await expect(wheelbaseBookingService.live('someone-else', '17000001', NOW)).rejects.toThrow('not found');
  });
});

describe('the money record on a booking', () => {
  const pay = (over: Record<string, unknown>) => ({ id: 1, scheduled: false, type: 'booking_charge', status: 'completed', amount: money(22055), refunded: money(0), ...over }) as never;

  it('never counts a released deposit as a refund', () => {
    const payments = [
      pay({ id: 1 }),
      pay({ id: 2, type: 'security_deposit_charge', status: 'released', amount: money(25000), refunded: money(25000) }),
      pay({ id: 3, type: 'security_deposit_refund', status: 'released', amount: money(25000), refunded: undefined, charged_at: '2026-05-04' }),
    ];
    expect(refundedCents(payments)).toBe(0);
    expect(refundedCents([...payments, pay({ id: 4, amount: money(5000), refunded: money(5000) })])).toBe(5000);
  });

  it('lists every charge, scheduled charge, deposit, refund and payout in words, newest first', () => {
    const rows = moneyEntries(
      [
        pay({ id: 10, type: 'reservation_charge', amount: money(217), charged_at: '2026-12-03', method: { kind: 'card', brand: 'mastercard', last_four: '2093' } }),
        pay({ id: 11, scheduled: true, type: 'remainder_charge', status: 'scheduled', amount: money(1242), due_date: '2026-12-28', charged_at: null, created_at: '2026-12-03T15:34:19Z' }),
        pay({ id: 12, scheduled: true, type: 'security_deposit_charge', status: 'scheduled', amount: money(100), due_date: '2026-12-28', created_at: '2026-12-03T15:34:19Z' }),
      ],
      [
        { id: 20, status: 'completed', amount: money(0), created_at: '2026-12-03T15:34:23Z' },
        { id: 21, status: 'completed', amount: money(11349), expected_deposit_date: '2026-12-06', deposited_at: '2026-12-06' },
      ],
    );
    expect(rows.map((r) => [r.id, r.kind, r.label, r.amountCents])).toEqual([
      [21, 'payout', 'Payout to the dealer', 11349],
      [11, 'charge', 'Remaining balance', 1242],
      [12, 'deposit_hold', 'Security deposit', 100],
      [10, 'charge', 'Reservation payment', 217],
    ]);
    expect(rows.find((r) => r.id === 11)).toMatchObject({ scheduled: true, dueAt: new Date('2026-12-28T12:00:00Z') });
    expect(rows.find((r) => r.id === 10)).toMatchObject({ card: 'Mastercard ending 2093' });
  });
});

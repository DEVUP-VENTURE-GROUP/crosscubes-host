const api = { pricingRules: jest.fn(), createPricingRule: jest.fn(), deletePricingRule: jest.fn() };
jest.mock('../infrastructure/wheelbase-api.client', () => {
  const actual = jest.requireActual('../infrastructure/wheelbase-api.client');
  return { ...actual, wheelbaseApi: api, wheelbaseApiConfigured: () => true };
});

import { WheelbaseApiError } from '../infrastructure/wheelbase-api.client';
import { wheelbasePricingService, toWheelbaseRule } from './wheelbase-pricing.service';
import { VehicleModel } from '../../vehicles/infrastructure/vehicle.model';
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
  api.pricingRules.mockResolvedValue([]);
  await VehicleModel.collection.insertOne({
    _id: 'car-1' as never, hubId: 'hou', location: { type: 'Point', coordinates: [-95.36, 29.76] }, year: 2024, make: 'Buick', model: 'Envista', status: 'listed', deletedAt: null,
    wheelbase: { rentalId: 504956, name: 'Envista', linkedBy: 'import', insuranceState: 'approved', found: true },
  });
});

describe('price and minimum-stay rules from the hub', () => {
  it('sends a dated weekend price and a minimum stay to Wheelbase, and reads them back', async () => {
    const from = ahead(5), to = ahead(40);
    api.createPricingRule.mockResolvedValue({});
    api.pricingRules.mockResolvedValue([
      { id: 'r1', kind: 'price', dates: { from, to }, days_of_week: ['fri', 'sat'], price: { mode: 'set', amount: { value: 8900 } }, active: true, description: 'Weekend' },
      { id: 'r2', kind: 'min_stay', min_nights: 3, active: true },
    ]);

    const rows = await wheelbasePricingService.create('hou', 'car-1', { kind: 'price', from, to, days: ['fri', 'sat'], mode: 'set', amountCents: 8900, label: 'Weekend' });
    expect(api.createPricingRule).toHaveBeenCalledWith({ listing_id: 504956, kind: 'price', dates: { from, to }, days_of_week: ['fri', 'sat'], price: { mode: 'set', amount: 8900 }, description: 'Weekend' });
    expect(rows).toEqual([
      { id: 'r1', kind: 'price', from, to, days: ['fri', 'sat'], mode: 'set', amountCents: 8900, percent: null, minNights: null, active: true, label: 'Weekend' },
      { id: 'r2', kind: 'min_stay', from: null, to: null, days: [], mode: null, amountCents: null, percent: null, minNights: 3, active: true, label: '' },
    ]);

    await wheelbasePricingService.create('hou', 'car-1', { kind: 'min_stay', minNights: 3, days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] });
    expect(api.createPricingRule).toHaveBeenLastCalledWith({ listing_id: 504956, kind: 'min_stay', min_nights: 3 });
  });

  it('refuses rules that make no sense before they reach shoppers', () => {
    expect(() => toWheelbaseRule(1, { kind: 'price', mode: 'set', amountCents: 50 })).toThrow('between $1 and $10,000');
    expect(() => toWheelbaseRule(1, { kind: 'price', mode: 'percent', percent: 0 })).toThrow('not zero');
    expect(() => toWheelbaseRule(1, { kind: 'price', mode: 'percent', percent: -95 })).toThrow('90% off');
    expect(() => toWheelbaseRule(1, { kind: 'price' })).toThrow('daily price or a percentage');
    expect(() => toWheelbaseRule(1, { kind: 'min_stay', minNights: 0 })).toThrow('1 to 30');
    expect(() => toWheelbaseRule(1, { kind: 'min_stay', minNights: 2, from: ahead(3) })).toThrow('both dates');
    expect(() => toWheelbaseRule(1, { kind: 'min_stay', minNights: 2, from: ahead(9), to: ahead(3) })).toThrow('both dates');
    expect(() => toWheelbaseRule(1, { kind: 'min_stay', minNights: 2, from: ahead(-9), to: ahead(-3) })).toThrow('already passed');
    expect(toWheelbaseRule(1, { kind: 'price', mode: 'percent', percent: -15 })).toEqual({ listing_id: 1, kind: 'price', price: { mode: 'percent', percent: -15 } });
  });

  it('keeps each city to its own cars and rules, and names the old key plainly', async () => {
    await expect(wheelbasePricingService.create('dal', 'car-1', { kind: 'min_stay', minNights: 2 })).rejects.toThrow('not found');
    api.pricingRules.mockResolvedValue([{ id: 'r1', kind: 'min_stay', min_nights: 2 }]);
    await expect(wheelbasePricingService.remove('hou', 'car-1', 'other-rule')).rejects.toThrow('not on this car');
    expect(api.deletePricingRule).not.toHaveBeenCalled();
    api.deletePricingRule.mockResolvedValue({});
    await wheelbasePricingService.remove('hou', 'car-1', 'r1');
    expect(api.deletePricingRule).toHaveBeenCalledWith('r1');

    api.createPricingRule.mockRejectedValue(new WheelbaseApiError(403, 'missing scope listings:write'));
    await expect(wheelbasePricingService.create('hou', 'car-1', { kind: 'min_stay', minNights: 2 })).rejects.toMatchObject({ code: 'WHEELBASE_KEY_SCOPE' });
  });
});

const api = { vehiclesReport: jest.fn() };
jest.mock('../infrastructure/wheelbase-api.client', () => {
  const actual = jest.requireActual('../infrastructure/wheelbase-api.client');
  return { ...actual, wheelbaseApi: api, wheelbaseApiConfigured: () => true };
});

import { wheelbaseInsuranceService } from './wheelbase-insurance.service';
import { WheelbaseSyncStateModel } from '../infrastructure/wheelbase-sync-state.model';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../../testing/mongo';

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestDb();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  api.vehiclesReport.mockReset();
});

describe('the Wheelbase fleet read', () => {
  it('counts every car and lists the unpublished ones, at most once an hour', async () => {
    api.vehiclesReport.mockResolvedValue([
      { id: 1, name: 'Ford Bronco', status: 'published', location: { id: 9, name: 'Main Location' } },
      { id: 2, name: 'Kia Seltos', status: 'unpublished', days_unpublished: 40, location: { id: 9, name: 'Main Location' } },
      { id: 3, name: 'Old van', status: 'archived' },
    ]);
    const now = new Date('2026-12-05T10:00:00Z');
    await wheelbaseInsuranceService.syncFleet(now);
    const state = await WheelbaseSyncStateModel.findById('wheelbase').lean();
    expect(state!.fleet).toEqual({ at: now, total: 2, published: 1, unpublished: [{ id: 2, name: 'Kia Seltos', location: 'Main Location', days: 40 }] });

    await wheelbaseInsuranceService.syncFleet(new Date('2026-12-05T10:30:00Z'));
    expect(api.vehiclesReport).toHaveBeenCalledTimes(1);
    await wheelbaseInsuranceService.syncFleet(new Date('2026-12-05T11:01:00Z'));
    expect(api.vehiclesReport).toHaveBeenCalledTimes(2);
  });
});

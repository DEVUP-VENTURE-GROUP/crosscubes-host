jest.mock('../../notifications/application/notification.service', () => ({ notificationService: { send: jest.fn(async () => undefined) } }));

import { notificationService } from '../../notifications/application/notification.service';
import { wheelbaseClaimService } from './wheelbase-claim.service';
import { wheelbaseReservationService } from './wheelbase-reservation.service';
import { WheelbaseReservationModel } from '../infrastructure/wheelbase-reservation.model';
import { HubModel } from '../../hubs/infrastructure/hub.model';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../../testing/mongo';

const send = notificationService.send as jest.Mock;
const tripEnd = new Date('2026-12-10T12:00:00Z');

beforeAll(connectTestDb);
afterAll(async () => {
  await clearTestDb();
  await disconnectTestDb();
});
beforeEach(async () => {
  await clearTestDb();
  send.mockClear();
  await HubModel.collection.insertOne({ _id: 'hou', code: 'HOU', name: 'Houston', status: 'live', operatorUserId: 'op-hou', economics: {} } as never);
  await WheelbaseReservationModel.create({ _id: '500', rentalId: 1, hubId: 'hou', status: 'returned', state: 'completed', period: { start: new Date('2026-12-08T12:00:00Z'), end: tripEnd } });
  await WheelbaseReservationModel.create({ _id: '501', rentalId: 1, hubId: 'hou', status: 'negotiating', state: 'pending', period: { start: tripEnd, end: tripEnd } });
});

describe('damage claims on Wheelbase trips', () => {
  it('records damage with a deadline 48 hours after the trip ended, and tells the city', async () => {
    const c = await wheelbaseClaimService.report('hou', '500', 'op-hou', 'Scratch on rear bumper', new Date('2026-12-10T15:00:00Z'));
    expect(c).toMatchObject({ status: 'reported', deadline: new Date('2026-12-12T12:00:00Z') });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ userId: 'op-hou', templateKey: 'hub.wheelbase_claim' }));
  });

  it('only on a trip that went ahead, only by its own city, and one open claim at a time', async () => {
    await expect(wheelbaseClaimService.report('hou', '501', 'op-hou', 'Dent on door')).rejects.toThrow('trip that went ahead');
    await expect(wheelbaseClaimService.report('dal', '500', 'op-dal', 'Dent on door')).rejects.toThrow('not found');
    await wheelbaseClaimService.report('hou', '500', 'op-hou', 'Dent on door');
    await expect(wheelbaseClaimService.report('hou', '500', 'op-hou', 'Another dent')).rejects.toThrow('already has an open claim');
  });

  it('needs the Wheelbase claim number to mark it filed, and keeps a history', async () => {
    await wheelbaseClaimService.report('hou', '500', 'op-hou', 'Cracked mirror');
    await expect(wheelbaseClaimService.update('hou', '500', 'op-hou', { status: 'filed' })).rejects.toThrow('claim number');
    await wheelbaseClaimService.update('hou', '500', 'op-hou', { status: 'filed', wheelbaseClaimNumber: 'WB-77812' });
    await wheelbaseClaimService.update('hou', '500', 'op-hou', { status: 'appraised', note: 'Estimate $640' });
    const row = await WheelbaseReservationModel.findById('500').lean();
    expect(row!.claim).toMatchObject({ status: 'appraised', wheelbaseClaimNumber: 'WB-77812' });
    expect(row!.claim!.history.map((h) => h.status)).toEqual(['reported', 'filed', 'appraised']);
    await expect(wheelbaseClaimService.update('dal', '500', 'op-dal', { status: 'closed' })).rejects.toThrow('not found');
  });

  it('reminds the city once with a day to go if it is still not filed, and HQ sees open and unfiled claims', async () => {
    await wheelbaseClaimService.report('hou', '500', 'op-hou', 'Wheel rim damage', new Date('2026-12-10T13:00:00Z'));
    send.mockClear();
    expect(await wheelbaseClaimService.remindDue(new Date('2026-12-10T20:00:00Z'))).toBe(0);
    expect(await wheelbaseClaimService.remindDue(new Date('2026-12-11T13:00:00Z'))).toBe(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ title: 'Claim due within 24 hours' }));
    expect(await wheelbaseClaimService.remindDue(new Date('2026-12-11T20:00:00Z'))).toBe(0);
    expect((await wheelbaseReservationService.analytics({}, new Date('2026-12-11T20:00:00Z'))).claims).toEqual({ open: 1, notFiled: 1 });
  });
});

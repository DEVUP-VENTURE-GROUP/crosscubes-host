import { Schema, model } from 'mongoose';
import type { WheelbaseSyncResult } from '../application/wheelbase-insurance.service';

export interface WheelbaseSyncStateDoc {
  _id: 'wheelbase';
  lastRunAt?: Date;
  lastOkAt?: Date;
  /** Why the last read failed, for staff; cleared by the next good read. */
  lastError?: 'not_set_up' | 'unreachable';
  lastResult?: WheelbaseSyncResult;
  /** Set once per outage so staff get one alert, not one every run. */
  staleAlertedAt?: Date;
  /** Last read of every booking; reads in between cover only recent and upcoming trips. */
  lastBookingsFullAt?: Date;
  /** First read of the booking report over all time; later reads cover recent trips only. */
  lastDetailsFullAt?: Date;
  /** The dealer's whole fleet from the vehicles report, read at most hourly; unpublished cars can't be sold here. */
  fleet?: { at: Date; total: number; published: number; unpublished: { id: number; name: string; location?: string; days?: number }[] };
}

const schema = new Schema<WheelbaseSyncStateDoc>(
  {
    _id: { type: String, default: 'wheelbase' },
    lastRunAt: Date,
    lastOkAt: Date,
    lastError: { type: String, enum: ['not_set_up', 'unreachable'] },
    lastResult: {
      listings: Number, updated: Number, autoLinked: Number, unmatched: Number, missing: Number, lapsed: Number, imported: Number,
      skipped: [{ _id: false, rentalId: Number, name: String, reason: String }],
      calendars: Number, calendarErrors: Number,
    },
    staleAlertedAt: Date,
    lastBookingsFullAt: Date,
    lastDetailsFullAt: Date,
    fleet: {
      at: Date,
      total: Number,
      published: Number,
      unpublished: [{ _id: false, id: Number, name: String, location: String, days: Number }],
    },
  },
  { collection: 'wheelbase_sync_state', versionKey: false },
);

export const WheelbaseSyncStateModel = model<WheelbaseSyncStateDoc>('WheelbaseSyncState', schema);

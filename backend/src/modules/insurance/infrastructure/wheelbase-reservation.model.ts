import { Schema, model } from 'mongoose';
import { hubScoped } from '../../../shared/tenancy/hub-scoped.plugin';

/** pending: a request not yet approved and paid; it holds no dates and counts toward no statement. */
export type WheelbaseReservationState = 'pending' | 'active' | 'completed' | 'cancelled';

export const CLAIM_STATUSES = ['reported', 'filed', 'with_guest_insurer', 'appraised', 'repaired', 'closed'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
export const EXTENSION_STATUSES = ['booked', 'requested', 'done', 'declined', 'cancelled'] as const;
export type ExtensionStatus = (typeof EXTENSION_STATUSES)[number];

/** A guest's ask for more days on a confirmed trip: a second Wheelbase booking, or a change the hub makes in Wheelbase. */
export interface TripExtension {
  end: Date;
  status: ExtensionStatus;
  via: 'booking' | 'hub';
  requestedAt: Date;
  bookingId?: string;
  note?: string;
  decidedAt?: Date;
}

export interface WheelbaseMoney {
  subtotalCents: number;
  taxCents: number;
  depositCents: number;
  totalCents: number;
  paidCents?: number;
  balanceCents?: number;
  /** Money Wheelbase has returned to the guest so far. */
  refundedCents?: number;
  /** What Wheelbase has paid out to the dealer's bank for this booking. */
  payoutCents?: number;
  /** What the car earned: rental, delivery, mileage and extras less discount; never protection, e-signature or Wheelbase's fee. */
  revenueCents?: number;
  /** Charges Wheelbase will take later (remaining balance, extras); not deposits. */
  scheduledCents?: number;
  nextChargeAt?: Date;
  /** Deposit money Wheelbase has given back to the guest. */
  depositReleasedCents?: number;
}

export const MONEY_KINDS = ['charge', 'refund', 'deposit_hold', 'deposit_release', 'payout', 'other'] as const;
export type MoneyKind = (typeof MONEY_KINDS)[number];

/** One movement of money on a booking, as Wheelbase records it: done, scheduled, released or failed. */
export interface MoneyEntry {
  id: number;
  kind: MoneyKind;
  type: string;
  label: string;
  status: string;
  scheduled: boolean;
  amountCents: number;
  refundedCents?: number;
  dueAt?: Date;
  at?: Date;
  expectedAt?: Date;
  card?: string;
}

export interface WheelbaseReservationDoc {
  /** The Wheelbase reservation id. */
  _id: string;
  rentalId: number;
  /** Unset while the Wheelbase listing is not linked to a CrossCubes car. */
  vehicleId?: string;
  hubId?: string;
  /** Wheelbase's own status word, kept as sent. */
  status: string;
  state: WheelbaseReservationState;
  period: { start: Date; end: Date };
  /** What the car earned on the trip (money.revenueCents, else the pre-tax subtotal); what city and partner statements count. */
  amountCents?: number;
  currency: string;
  renterName?: string;
  sourceUpdatedAt?: Date;
  /** When the request was made in Wheelbase. */
  sourceCreatedAt?: Date;
  /** Where the row came from; older rows came through the retired Zapier feed. */
  source?: 'zapier' | 'api';
  /** Pickup and return times (HH:MM) from Wheelbase's booking report; a same-day trip is fine when these differ. */
  times?: { start: string; end: string };
  /** Odometer at pickup and return, and miles used, from Wheelbase's booking report. */
  mileage?: { out: number; in: number; used: number };
  /** The dates the guest picked on CrossCubes; Wheelbase's checkout lets them be edited afterwards. */
  bookedPeriod?: { start: Date; end: Date };
  /** When CrossCubes tried to approve this booking itself; tried once, then the hub answers. */
  instantTriedAt?: Date;
  /** Set on the extra-days booking: the trip it extends. */
  extendsId?: string;
  extension?: TripExtension;
  /** Set once CrossCubes has tried moving a same-day return to the next day, so it is never retried in a loop. */
  sameDayFixAt?: Date;
  /**
   * A damage claim on the trip, tracked here because Wheelbase's API cannot file or read claims. The claim itself is
   * filed in the Wheelbase dashboard; this keeps the 48-hour deadline, the Wheelbase claim number and the status.
   */
  claim?: {
    status: ClaimStatus;
    description: string;
    reportedAt: Date;
    reportedBy: string;
    deadline: Date;
    wheelbaseClaimNumber?: string;
    remindedAt?: Date;
    history: { status: ClaimStatus; at: Date; by: string; note?: string }[];
  };
  /** The trip's security deposit as Wheelbase reports it: held, released or claimed, and whether release is overdue. */
  deposit?: { status: string; amountCents: number; claimedCents: number; outstanding: boolean; overdue: boolean; daysHeld: number; readAt: Date };
  /** Whether every driver on the trip has passed Wheelbase's licence check, as last read. */
  driverCheck?: { cleared: boolean; checkedAt: Date };
  /** Last time this one booking was re-read from Wheelbase on demand. */
  checkedAt?: Date;
  /** The CrossCubes Terms the guest accepted when booking here. */
  acceptedTerms?: { version: string; acceptedAt: Date; ip?: string };
  /** The CrossCubes guest, when the booking was made on CrossCubes. */
  userId?: string;
  /** The Wheelbase customer record the booking is under. */
  customerId?: number;
  listingName?: string;
  money?: WheelbaseMoney;
  /** Every charge, refund, deposit and payout on the booking, newest first, from the last payments read. */
  moneyEntries?: MoneyEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<WheelbaseReservationDoc>(
  {
    _id: { type: String, required: true },
    rentalId: { type: Number, required: true },
    vehicleId: { type: String, index: true },
    status: { type: String, required: true },
    state: { type: String, required: true, enum: ['pending', 'active', 'completed', 'cancelled'] },
    period: { start: { type: Date, required: true }, end: { type: Date, required: true } },
    amountCents: Number,
    currency: { type: String, default: 'USD' },
    renterName: String,
    sourceUpdatedAt: Date,
    sourceCreatedAt: Date,
    source: { type: String, enum: ['zapier', 'api'] },
    userId: { type: String, index: true },
    customerId: Number,
    listingName: String,
    acceptedTerms: { version: String, acceptedAt: Date, ip: String },
    checkedAt: Date,
    driverCheck: { cleared: Boolean, checkedAt: Date },
    claim: {
      status: { type: String, enum: CLAIM_STATUSES },
      description: String,
      reportedAt: Date,
      reportedBy: String,
      deadline: Date,
      wheelbaseClaimNumber: String,
      remindedAt: Date,
      history: [{ _id: false, status: { type: String, enum: CLAIM_STATUSES }, at: Date, by: String, note: String }],
    },
    deposit: { status: String, amountCents: Number, claimedCents: Number, outstanding: Boolean, overdue: Boolean, daysHeld: Number, readAt: Date },
    bookedPeriod: { start: Date, end: Date },
    instantTriedAt: Date,
    extendsId: { type: String, index: { sparse: true } },
    extension: {
      type: new Schema(
        { end: Date, status: { type: String, enum: EXTENSION_STATUSES }, via: { type: String, enum: ['booking', 'hub'] }, requestedAt: Date, bookingId: String, note: String, decidedAt: Date },
        { _id: false },
      ),
      default: undefined,
    },
    times: { start: String, end: String },
    mileage: { out: Number, in: Number, used: Number },
    sameDayFixAt: Date,
    money: {
      subtotalCents: Number,
      taxCents: Number,
      depositCents: Number,
      totalCents: Number,
      paidCents: Number,
      balanceCents: Number,
      refundedCents: Number,
      revenueCents: Number,
      payoutCents: Number,
      scheduledCents: Number,
      nextChargeAt: Date,
      depositReleasedCents: Number,
    },
    moneyEntries: {
      type: [
        new Schema(
          { id: Number, kind: { type: String, enum: MONEY_KINDS }, type: String, label: String, status: String, scheduled: Boolean, amountCents: Number, refundedCents: Number, dueAt: Date, at: Date, expectedAt: Date, card: String },
          { _id: false },
        ),
      ],
      default: undefined,
    },
  },
  { timestamps: true, _id: false, collection: 'wheelbase_reservations' },
);

schema.plugin(hubScoped);
schema.index({ hubId: 1, state: 1, 'period.end': 1 });
schema.index({ rentalId: 1 });

export const WheelbaseReservationModel = model<WheelbaseReservationDoc>('WheelbaseReservation', schema);

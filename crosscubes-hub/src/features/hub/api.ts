import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';
import type { DeliverySpot, DocumentKind, HubPayout, HubStatus } from '@/features/hubs/types';
import type { InsuranceStatus } from '@/features/insurance/labels';
import type { MoneyEntryView } from '@/features/insurance/money-timeline';

export interface MyHub {
  code: string;
  name: string;
  city: string;
  state: string;
  status: HubStatus;
  launchedAt?: string;
  holderShareBps: number;
  licenceExpiresAt?: string;
  documents: { id: string; kind: DocumentKind; label: string; expiresAt?: string }[];
  launchBlockers: string[];
  deliverySpots: DeliverySpot[];
}

export const useMyHub = () => useQuery({ queryKey: ['my-hub'], queryFn: () => api.get<MyHub>('/ioc/hub') });
export const useMyHubPayouts = () => useQuery({ queryKey: ['my-hub-payouts'], queryFn: () => api.get<HubPayout[]>('/ioc/hub/payouts') });

export interface MyHubInsurance {
  requireApproved: boolean;
  checkedAt: string | null;
  cars: { id: string; name: string; plate?: string; status: string; photoUrl?: string; insurance: InsuranceStatus; bookable: boolean; planLabel?: string; minRenterAge?: number }[];
}

export interface MyHubWheelbaseBooking {
  _id: string;
  rentalId: number;
  vehicleId?: string;
  status: string;
  state: 'pending' | 'active' | 'completed' | 'cancelled';
  period: { start: string; end: string };
  amountCents?: number;
  currency: string;
  renterName?: string;
  listingName?: string;
  userId?: string;
  bookedPeriod?: { start: string; end: string };
  driverCheck?: { cleared: boolean; checkedAt: string };
  times?: { start: string; end: string };
  mileage?: { out: number; in: number; used: number };
  deposit?: { status: string; amountCents: number; claimedCents: number; outstanding: boolean; overdue: boolean };
  claim?: { status?: ClaimStatus; description?: string; deadline?: string; wheelbaseClaimNumber?: string; history?: { status: ClaimStatus; at: string; note?: string }[] };
  money?: { subtotalCents: number; taxCents: number; depositCents: number; totalCents: number; paidCents?: number; balanceCents?: number; refundedCents?: number };
  moneyEntries?: MoneyEntryView[];
  extendsId?: string;
  extension?: { end: string; status: 'booked' | 'requested' | 'done' | 'declined' | 'cancelled'; via: 'booking' | 'hub'; note?: string; bookingId?: string };
}

/** The city answers a guest's extension it makes in Wheelbase: confirm it is done there, or decline. */
export const useExtensionDecision = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; action: 'done' | 'decline'; note?: string }) =>
      api.post<{ status: string }>(`/ioc/hub/wheelbase-bookings/${encodeURIComponent(v.id)}/extension/${v.action}`, v.note ? { note: v.note } : {}),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['my-hub-wheelbase-bookings'] }),
  });
};

export type WheelbaseAction = 'approve' | 'decline' | 'cancel';

export type ClaimStatus = 'reported' | 'filed' | 'with_guest_insurer' | 'appraised' | 'repaired' | 'closed';
export const CLAIM_LABEL: Record<ClaimStatus, string> = {
  reported: 'Reported, not filed yet',
  filed: 'Filed in Wheelbase',
  with_guest_insurer: 'With the guest’s insurer',
  appraised: 'Appraised',
  repaired: 'Repaired',
  closed: 'Closed',
};

/** Record damage on a trip, or move its claim along; the claim itself is filed in the Wheelbase dashboard. */
export const useWheelbaseClaim = () => {
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: ['my-hub-wheelbase-bookings'] });
  return {
    report: useMutation({ mutationFn: (v: { id: string; description: string }) => api.post(`/ioc/hub/wheelbase-bookings/${encodeURIComponent(v.id)}/claim`, { description: v.description }), onSettled: done }),
    update: useMutation({
      mutationFn: (v: { id: string; status?: ClaimStatus; wheelbaseClaimNumber?: string; note?: string }) =>
        api.patch(`/ioc/hub/wheelbase-bookings/${encodeURIComponent(v.id)}/claim`, { status: v.status, wheelbaseClaimNumber: v.wheelbaseClaimNumber, note: v.note }),
      onSettled: done,
    }),
  };
};

export interface TripDriver { name: string; isRenter: boolean; cleared: boolean; status: string; label: string; ageVerified: boolean }

/** Who may drive on a booking and whether Wheelbase has cleared their licence, read when the hub opens the booking. */
export const useWheelbaseBookingDrivers = (id: string | null) =>
  useQuery({
    queryKey: ['hub-wb-drivers', id],
    queryFn: () => api.get<TripDriver[]>(`/ioc/hub/wheelbase-bookings/${encodeURIComponent(id!)}/drivers`),
    enabled: !!id,
    staleTime: 30_000,
  });

export interface CarBlock { id: number; from: string; to: string; reason: string }

/** Calendar blocks on one of the city's cars, kept in Wheelbase; adding or removing one re-reads the car's calendar. */
export const useCarBlocks = (vehicleId: string | null) => {
  const qc = useQueryClient();
  const key = ['hub-car-blocks', vehicleId];
  const set = (rows: CarBlock[]) => qc.setQueryData(key, rows);
  return {
    list: useQuery({ queryKey: key, queryFn: () => api.get<CarBlock[]>(`/ioc/hub/cars/${encodeURIComponent(vehicleId!)}/blocks`), enabled: !!vehicleId }),
    add: useMutation({ mutationFn: (v: { from: string; to: string; reason: string }) => api.post<CarBlock[]>(`/ioc/hub/cars/${encodeURIComponent(vehicleId!)}/blocks`, v), onSuccess: set }),
    remove: useMutation({ mutationFn: (id: number) => api.delete<CarBlock[]>(`/ioc/hub/cars/${encodeURIComponent(vehicleId!)}/blocks/${id}`), onSuccess: set }),
  };
};

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export interface PriceRule {
  id: string;
  kind: 'price' | 'min_stay';
  from: string | null;
  to: string | null;
  days: string[];
  mode: 'set' | 'amount' | 'percent' | null;
  amountCents: number | null;
  percent: number | null;
  minNights: number | null;
  active: boolean;
  label: string;
}
export interface PriceRuleInput {
  kind: 'price' | 'min_stay';
  from?: string;
  to?: string;
  days?: Weekday[];
  mode?: 'set' | 'percent';
  amountCents?: number;
  percent?: number;
  minNights?: number;
  label?: string;
}

/** Price and minimum-stay rules on one of the city's cars, kept in Wheelbase and used by every quote. */
export const usePriceRules = (vehicleId: string | null) => {
  const qc = useQueryClient();
  const key = ['hub-price-rules', vehicleId];
  const set = (rows: PriceRule[]) => qc.setQueryData(key, rows);
  const base = () => `/ioc/hub/cars/${encodeURIComponent(vehicleId!)}/price-rules`;
  return {
    list: useQuery({ queryKey: key, queryFn: () => api.get<PriceRule[]>(base()), enabled: !!vehicleId }),
    add: useMutation({ mutationFn: (v: PriceRuleInput) => api.post<PriceRule[]>(base(), v), onSuccess: set }),
    remove: useMutation({ mutationFn: (id: string) => api.delete<PriceRule[]>(`${base()}/${encodeURIComponent(id)}`), onSuccess: set }),
  };
};

/** A booking's papers from Wheelbase, read when the hub opens them. */
export const useWheelbaseBookingDocuments = (id: string | null) =>
  useQuery({
    queryKey: ['hub-wb-docs', id],
    queryFn: () => api.get<{ type: string; label: string; url: string }[]>(`/ioc/hub/wheelbase-bookings/${encodeURIComponent(id!)}/documents`),
    enabled: !!id,
    staleTime: 60_000,
  });

/** Approve, decline or cancel one of the city's Wheelbase bookings; Wheelbase emails the guest. */
export const useWheelbaseBookingAction = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; action: WheelbaseAction; reason?: string }) =>
      api.post<{ status: string; state: string }>(`/ioc/hub/wheelbase-bookings/${encodeURIComponent(v.id)}/${v.action}`, v.reason ? { reason: v.reason } : {}),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['my-hub-wheelbase-bookings'] }),
  });
};

export const useMyHubWheelbaseBookings = () =>
  useQuery({ queryKey: ['my-hub-wheelbase-bookings'], queryFn: () => api.get<MyHubWheelbaseBooking[]>('/ioc/hub/wheelbase-bookings') });

export const useMyHubInsurance = () => useQuery({ queryKey: ['my-hub-insurance'], queryFn: () => api.get<MyHubInsurance>('/ioc/hub/insurance') });

/** The licence holder's own money: their monthly statements, split into owed and paid. */
export function holderTotals(payouts: HubPayout[] = []) {
  return {
    owed: payouts.filter((p) => p.status === 'pending').reduce((s, p) => s + p.amountCents, 0),
    paid: payouts.filter((p) => p.status === 'paid').reduce((s, p) => s + p.amountCents, 0),
    trips: payouts.reduce((s, p) => s + p.trips, 0),
  };
}

import { api } from '@/lib/api/client';
import type { MoneyEntryView } from '@/features/insurance/money-timeline';

/** Wheelbase's own money shape: cents, currency and its formatted text. */
export interface WbMoney {
  value: number;
  currency: string;
  display: string;
}

export interface WbInsuranceOption {
  id: string;
  name: string;
  isDefault: boolean;
  description: string;
  disclaimer: string;
  pricePerDay: WbMoney;
  deductible: WbMoney;
  features: { category: string; items: { name: string; type: string }[] }[];
}

export interface WbAddon {
  id: number;
  name: string;
  description: string;
  price: WbMoney;
  daily: boolean;
  percent: number;
  maxQuantity: number;
}

export interface WbDeliveryAddress {
  line_1: string;
  line_2?: string;
  city: string;
  state: string;
  zip: string;
}

/** Everything Wheelbase offers on one car, for the car page and its booking box. */
export interface WbCarOptions {
  insurance: WbInsuranceOption[];
  addons: WbAddon[];
  delivery: { unit: string; included: number; includedPeriod: string; tiers: { upTo: number | null; perUnit: WbMoney; minimumFee: WbMoney }[] } | null;
  prices: { day: WbMoney | null; week: WbMoney | null; month: WbMoney | null };
  securityDeposit: WbMoney | null;
  instantBook: boolean;
  rating: number | null;
  reviewsCount: number;
  pickup: { name: string; city: string; state: string; hours: Record<string, { closed: boolean; open: string | null; close: string | null }> | null } | null;
  unavailable: { start: string; end: string }[];
}

export interface WbQuote {
  dates: { start_date: string; end_date: string; duration_nights: number };
  line_items: { type: string; name: string; quantity: number; amount: WbMoney; tax_amount?: WbMoney; required: boolean }[];
  taxes: { name: string; amount: WbMoney }[];
  totals: { subtotal: WbMoney; tax_total: WbMoney; discount: WbMoney; security_deposit: WbMoney; total: WbMoney };
  payment?: { reserve?: { amount: WbMoney; due_date: string | null } | null; final_balance?: { amount: WbMoney; due_date: string | null } | null };
  discount?: { code: string; amount: WbMoney; message: string };
  trip_details?: { mileage_included?: number | null; minimum_days?: number | null; check_in_time?: { display: string } | null; check_out_time?: { display: string } | null };
}

export interface WbTrip {
  id: string;
  vehicleId: string | null;
  car: string;
  photoUrl: string | null;
  start: string;
  end: string;
  status: string;
  state: 'pending' | 'active' | 'completed' | 'cancelled';
  /** Wheelbase opened checkout but the guest has not submitted it yet. */
  checkoutOpen: boolean;
  /** Return at or before pickup on the same day: a 0-hour trip. */
  zeroHour: boolean;
  times: { start: string; end: string } | null;
  mileage: { out: number; in: number; used: number } | null;
  deposit?: { status: string; amountCents: number; claimedCents: number; outstanding: boolean } | null;
  /** Whether everyone on the trip has passed Wheelbase's licence check, as last read; null before the first read. */
  licenceCleared: boolean | null;
  /** The dates in Wheelbase differ from what the guest picked on CrossCubes. */
  datesChanged: boolean;
  bookedStart: string | null;
  bookedEnd: string | null;
  currency: string;
  money: { subtotalCents: number; taxCents: number; depositCents: number; totalCents: number; paidCents?: number; balanceCents?: number; refundedCents?: number } | null;
  canPay: boolean;
  /** Set on an extra-days booking: the trip it extends. */
  extendsId: string | null;
  extension: { end: string; status: 'booked' | 'requested' | 'done' | 'declined' | 'cancelled'; via: 'booking' | 'hub'; note: string | null; bookingId: string | null } | null;
  canExtend: boolean;
  /** Charges, scheduled charges, refunds and deposit, newest first. */
  moneyEntries: MoneyEntryView[];
}

/** The car's own lines and their tax; Wheelbase prices its default plan into a quote, and protection is chosen at checkout. */
export function priceBeforeProtection(q: WbQuote): number {
  const carLines = q.line_items.filter((l) => l.type !== 'service' && l.amount.value > 0);
  return carLines.reduce((sum, l) => sum + l.amount.value + (l.tax_amount?.value ?? 0), 0) - q.totals.discount.value;
}

/** Opens a tab during the click itself, so browsers allow it; Wheelbase's checkout loads there once its link arrives. */
export function openCheckoutTab(): Window | null {
  const tab = window.open('', '_blank');
  if (!tab) return null;
  tab.opener = null;
  tab.document.title = 'Opening Wheelbase checkout…';
  tab.document.body.innerHTML = '<p style="font-family:system-ui,sans-serif;padding:24px">Opening Wheelbase checkout…</p>';
  return tab;
}

let checkoutTab: Window | null = null;

/**
 * Wheelbase can't send guests back to us, so checkout runs in its own tab while this one waits on My bookings. The
 * page moves without a reload (navigate), so it keeps hold of the tab and can close it once the trip is booked.
 */
export function goToCheckout(tab: Window | null, url: string, reservationId: string, navigate: (path: string) => void): void {
  if (tab && !tab.closed) {
    tab.location.href = url;
    checkoutTab = tab;
    navigate(`/bookings?waiting=${encodeURIComponent(reservationId)}`);
  } else {
    window.location.assign(url);
  }
}

/** Closes the Wheelbase checkout tab this page opened, which brings the guest back here. */
export function closeCheckoutTab(): void {
  try {
    if (checkoutTab && !checkoutTab.closed) checkoutTab.close();
  } catch {
    // A tab the browser no longer lets us reach is left for the guest to close.
  }
  checkoutTab = null;
  window.focus();
}

export interface ExtendOptions { canExtend: boolean; reason: string | null; currentEnd: string; latestEnd: string | null }

export interface TripChoice {
  vehicleId: string;
  start: string;
  end: string;
  insuranceOptionId?: string;
  addons?: { id: number; quantity: number }[];
  discountCode?: string;
  acceptedTermsVersion?: string;
  delivery?: { address: WbDeliveryAddress; comment?: string };
  guest?: { firstName?: string; lastName?: string; phone?: string };
}

export const wheelbaseApi = {
  options: (vehicleId: string) => api.get<WbCarOptions>(`/wheelbase/vehicles/${encodeURIComponent(vehicleId)}/options`, undefined, false),
  quote: (body: TripChoice) => api.post<WbQuote>('/wheelbase/quote', body, { auth: false }),
  book: (body: TripChoice) => api.post<{ reservationId: string; checkoutUrl: string | null }>('/wheelbase/bookings', body),
  mine: () => api.get<WbTrip[]>('/wheelbase/bookings/mine'),
  documents: (id: string) => api.get<{ type: string; label: string; url: string }[]>(`/wheelbase/bookings/${encodeURIComponent(id)}/documents`),
  changeDates: (id: string, start: string, end: string) => api.post<WbTrip | null>(`/wheelbase/bookings/${encodeURIComponent(id)}/dates`, { start, end }),
  cancel: (id: string, reason?: string) => api.post<{ state: string }>(`/wheelbase/bookings/${encodeURIComponent(id)}/cancel`, reason ? { reason } : {}),
  extendOptions: (id: string) => api.get<ExtendOptions>(`/wheelbase/bookings/${encodeURIComponent(id)}/extend`),
  extendQuote: (id: string, end: string) => api.get<WbQuote>(`/wheelbase/bookings/${encodeURIComponent(id)}/extend/quote`, { end }),
  extend: (id: string, end: string, acceptedTermsVersion: string) => api.post<{ mode: 'booking' | 'hub'; reservationId: string; checkoutUrl: string | null }>(`/wheelbase/bookings/${encodeURIComponent(id)}/extend`, { end, acceptedTermsVersion }),
  withdrawExtension: (id: string) => api.delete<{ withdrawn: true }>(`/wheelbase/bookings/${encodeURIComponent(id)}/extend`),
  live: (id: string) => api.get<WbTrip>(`/wheelbase/bookings/${encodeURIComponent(id)}/live`),
  payLink: (id: string) => api.post<{ checkoutUrl: string }>(`/wheelbase/bookings/${encodeURIComponent(id)}/pay-link`),
};

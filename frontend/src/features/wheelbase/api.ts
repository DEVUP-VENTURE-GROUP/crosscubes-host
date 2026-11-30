import { api } from '@/lib/api/client';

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

export interface WbQuote {
  dates: { start_date: string; end_date: string; duration_nights: number };
  line_items: { type: string; name: string; quantity: number; amount: WbMoney; required: boolean }[];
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
  currency: string;
  money: { subtotalCents: number; taxCents: number; depositCents: number; totalCents: number; paidCents?: number; balanceCents?: number } | null;
  canPay: boolean;
}

export interface TripChoice {
  vehicleId: string;
  start: string;
  end: string;
  insuranceOptionId?: string;
  addons?: { id: number; quantity: number }[];
  discountCode?: string;
}

export const wheelbaseApi = {
  options: (vehicleId: string) => api.get<{ insurance: WbInsuranceOption[]; addons: WbAddon[] }>(`/wheelbase/vehicles/${encodeURIComponent(vehicleId)}/options`, undefined, false),
  quote: (body: TripChoice) => api.post<WbQuote>('/wheelbase/quote', body, { auth: false }),
  book: (body: TripChoice) => api.post<{ reservationId: string; checkoutUrl: string | null }>('/wheelbase/bookings', body),
  mine: () => api.get<WbTrip[]>('/wheelbase/bookings/mine'),
  payLink: (id: string) => api.post<{ checkoutUrl: string }>(`/wheelbase/bookings/${encodeURIComponent(id)}/pay-link`),
};

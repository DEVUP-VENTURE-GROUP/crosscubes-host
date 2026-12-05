import { ValidationError } from '../../../core/errors/app-error';
import { wheelbaseApi, type WbPricingRule, type WbPricingRuleInput } from '../infrastructure/wheelbase-api.client';
import { cityCar, wheelbaseWriteError } from './wheelbase-calendar.service';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
type Weekday = (typeof WEEKDAYS)[number];
const MAX_RULE_DAYS = 730;
const today = () => new Date().toISOString().slice(0, 10);

export interface PricingRuleInput {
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

export interface PricingRuleView {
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

const centsOf = (v: unknown): number | null => (typeof v === 'number' ? v : typeof (v as { value?: unknown })?.value === 'number' ? (v as { value: number }).value : null);

export function ruleView(r: WbPricingRule): PricingRuleView {
  return {
    id: String(r.id),
    kind: r.kind,
    from: r.dates?.from?.slice(0, 10) ?? null,
    to: r.dates?.to?.slice(0, 10) ?? null,
    days: r.days_of_week ?? [],
    mode: r.price?.mode ?? null,
    amountCents: centsOf(r.price?.amount),
    percent: typeof r.price?.percent === 'number' ? r.price.percent : null,
    minNights: r.min_nights ?? null,
    active: r.active !== false,
    label: r.description ?? '',
  };
}

/** Checks a hub's rule before it reaches Wheelbase, where it is live for shoppers the moment it is made. */
export function toWheelbaseRule(listingId: number, input: PricingRuleInput): WbPricingRuleInput {
  const out: WbPricingRuleInput = { listing_id: listingId, kind: input.kind };
  if (input.from || input.to) {
    if (!input.from || !input.to || !DAY.test(input.from) || !DAY.test(input.to) || input.to < input.from) throw new ValidationError('Choose both dates, the end on or after the start, or leave both empty for every date.');
    if (input.to < today()) throw new ValidationError('Those dates have already passed.');
    if ((Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 > MAX_RULE_DAYS) throw new ValidationError('A rule can cover at most two years.');
    out.dates = { from: input.from, to: input.to };
  }
  if (input.days?.length) {
    const days = [...new Set(input.days)];
    if (days.some((d) => !WEEKDAYS.includes(d))) throw new ValidationError('Unknown day of the week.');
    if (days.length < WEEKDAYS.length) out.days_of_week = days;
  }
  if (input.kind === 'min_stay') {
    if (!Number.isInteger(input.minNights) || input.minNights! < 1 || input.minNights! > 30) throw new ValidationError('A minimum stay is 1 to 30 days.');
    out.min_nights = input.minNights;
  } else if (input.mode === 'set') {
    if (!Number.isInteger(input.amountCents) || input.amountCents! < 100 || input.amountCents! > 1_000_000) throw new ValidationError('A daily price is between $1 and $10,000.');
    out.price = { mode: 'set', amount: input.amountCents };
  } else if (input.mode === 'percent') {
    if (!Number.isInteger(input.percent) || input.percent === 0 || input.percent! < -90 || input.percent! > 200) throw new ValidationError('A change is between 90% off and 200% more, and not zero.');
    out.price = { mode: 'percent', percent: input.percent };
  } else {
    throw new ValidationError('Choose a daily price or a percentage change.');
  }
  const label = input.label?.trim();
  if (label) out.description = label.slice(0, 120);
  return out;
}

/** Price and minimum-stay rules on the city's cars, kept in Wheelbase so every quote and checkout uses them. */
export const wheelbasePricingService = {
  async list(hubId: string, vehicleId: string): Promise<PricingRuleView[]> {
    const car = await cityCar(hubId, vehicleId);
    try {
      return (await wheelbaseApi.pricingRules(car.rentalId)).map(ruleView);
    } catch (err) {
      return wheelbaseWriteError(err, 'Price rules');
    }
  },

  async create(hubId: string, vehicleId: string, input: PricingRuleInput): Promise<PricingRuleView[]> {
    const car = await cityCar(hubId, vehicleId);
    const rule = toWheelbaseRule(car.rentalId, input);
    try {
      await wheelbaseApi.createPricingRule(rule);
    } catch (err) {
      wheelbaseWriteError(err, 'Changing prices');
    }
    return this.list(hubId, vehicleId);
  },

  async remove(hubId: string, vehicleId: string, ruleId: string): Promise<PricingRuleView[]> {
    const car = await cityCar(hubId, vehicleId);
    // A rule id only reaches Wheelbase when it belongs to this city's car, so one city never deletes another's.
    const own = await wheelbaseApi.pricingRules(car.rentalId).catch((err) => wheelbaseWriteError(err, 'Price rules'));
    if (!own.some((r) => String(r.id) === ruleId)) throw new ValidationError('That rule is not on this car.');
    try {
      await wheelbaseApi.deletePricingRule(ruleId);
    } catch (err) {
      wheelbaseWriteError(err, 'Changing prices');
    }
    return this.list(hubId, vehicleId);
  },
};

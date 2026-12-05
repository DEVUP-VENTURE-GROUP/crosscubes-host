import { cn } from '@/lib/utils/cn';

export interface MoneyEntryView {
  id: number;
  kind: 'charge' | 'refund' | 'deposit_hold' | 'deposit_release' | 'payout' | 'other';
  type: string;
  label: string;
  status: string;
  scheduled: boolean;
  amountCents: number;
  refundedCents?: number;
  dueAt?: string;
  at?: string;
  expectedAt?: string;
  card?: string;
}

const usd = (cents: number, currency = 'USD') => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
const day = (d?: string) => (d ? new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');
const failed = (s: string) => /fail|declin|error|void/i.test(s);
const done = (s: string) => /complete|succeed|settled|paid|deposited|released/i.test(s);

/** What happened to one entry, or what will, in plain words. */
export function moneyStatus(e: MoneyEntryView, currency = 'USD'): { text: string; tone: 'muted' | 'success' | 'warning' | 'destructive' } {
  if (failed(e.status)) return { text: `Failed${e.at ? ` ${day(e.at)}` : ''}`, tone: 'destructive' };
  switch (e.kind) {
    case 'deposit_hold':
      if (e.scheduled) return { text: `Will be held ${day(e.dueAt)}`.trim(), tone: 'warning' };
      return e.refundedCents ? { text: `Held, then ${usd(e.refundedCents, currency)} released`, tone: 'success' } : { text: `Held${e.at ? ` ${day(e.at)}` : ''}`, tone: 'muted' };
    case 'deposit_release':
      return { text: `Released to the card${e.at ? ` ${day(e.at)}` : ''}`, tone: 'success' };
    case 'refund':
      return done(e.status) && !e.scheduled ? { text: `Refunded${e.at ? ` ${day(e.at)}` : ''}`, tone: 'success' } : { text: 'Refund on its way', tone: 'warning' };
    case 'payout':
      return e.at ? { text: `Paid to the bank ${day(e.at)}`, tone: 'success' } : { text: e.expectedAt ? `Expected in the bank ${day(e.expectedAt)}` : 'Being paid out', tone: 'warning' };
    default:
      if (e.scheduled) return { text: `Will be charged ${day(e.dueAt)}`.trim(), tone: 'warning' };
      return { text: `Charged${e.at ? ` ${day(e.at)}` : ''}${e.refundedCents ? ` · ${usd(e.refundedCents, currency)} refunded` : ''}`, tone: e.refundedCents ? 'success' : 'muted' };
  }
}

const TONE = { muted: 'text-muted-foreground', success: 'text-success', warning: 'text-warning', destructive: 'text-destructive' };
const giveBack = (k: MoneyEntryView['kind']) => k === 'refund' || k === 'deposit_release';

/** Every charge, scheduled charge, deposit, refund and payout on a booking, newest first. */
export function MoneyTimeline({ entries, currency = 'USD', className }: { entries: MoneyEntryView[]; currency?: string; className?: string }) {
  if (!entries.length) return <p className={cn('text-sm text-muted-foreground', className)}>No payments recorded yet. They appear here once Wheelbase takes the first payment.</p>;
  return (
    <ul className={cn('divide-y divide-border rounded-md border border-border text-sm', className)}>
      {entries.map((e) => {
        const s = moneyStatus(e, currency);
        return (
          <li key={`${e.kind}-${e.id}`} className="flex items-start justify-between gap-3 px-3 py-2">
            <span className="min-w-0">
              <span className="block font-medium">{e.label}</span>
              <span className={cn('block text-xs', TONE[s.tone])}>{s.text}{e.card ? <span className="text-muted-foreground"> · {e.card}</span> : null}</span>
            </span>
            <span className={cn('shrink-0 tabular-nums font-medium', giveBack(e.kind) && 'text-success', e.scheduled && 'text-muted-foreground')}>
              {giveBack(e.kind) ? '↩ ' : ''}{usd(e.amountCents, currency)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** One line for lists: what is still to be charged, refunded and released. */
export function moneySummary(entries: MoneyEntryView[] | undefined, currency = 'USD'): string {
  if (!entries?.length) return '';
  const later = entries.filter((e) => e.scheduled && e.kind === 'charge');
  const refunded = entries.filter((e) => e.kind === 'charge').reduce((s, e) => s + (e.refundedCents ?? 0), 0) + entries.filter((e) => e.kind === 'refund' && done(e.status)).reduce((s, e) => s + e.amountCents, 0);
  const released = entries.filter((e) => e.kind === 'deposit_release').reduce((s, e) => s + e.amountCents, 0);
  const next = later.map((e) => e.dueAt).filter(Boolean).sort()[0];
  return [
    later.length ? `${usd(later.reduce((s, e) => s + e.amountCents, 0), currency)} still to be charged${next ? ` on ${day(next)}` : ''}` : '',
    refunded ? `${usd(refunded, currency)} refunded` : '',
    released ? `${usd(released, currency)} deposit released` : '',
  ].filter(Boolean).join(' · ');
}

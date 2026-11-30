'use client';

import Link from 'next/link';
import { ShieldCheck, Car, FileText, IdCard, Wallet, AlertTriangle } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { PageHeader } from '@/components/ui/page-header';

/** How protection, checks, deposits, cancellations and claims work now that every trip is booked and insured through Wheelbase. */
export default function InsurancePage() {
  return (
    <div className="mx-auto max-w-4xl space-y-8 px-4 py-6 sm:px-6">
      <PageHeader
        title="Protection & cover"
        description="Every CrossCubes trip is booked and insured through Wheelbase, our booking and insurance partner."
      />

      <section className="space-y-3">
        <h2 className="display text-lg font-semibold sm:text-xl">Choose your protection when you book</h2>
        <p className="text-sm text-muted-foreground">
          Each car’s plans and their daily prices are on its page, live from Wheelbase. You pick one before you book, and you can see what it covers and its deductible first.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Item
            icon={ShieldCheck}
            title="Auto Basic, Essential and Premier"
            body="State minimum liability plus damage to the car (accidents, vandalism, fire, theft). The higher the plan, the lower your deductible."
          />
          <Item
            icon={Car}
            title="Roamly Rental Shield"
            body="Damage to the car with no deductible, for travellers whose home is more than 100 miles from pickup. It does not include liability, so you need your own liability insurance."
          />
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="display text-lg font-semibold sm:text-xl">How your booking is protected</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <Item icon={IdCard} title="Your licence is checked" body="Wheelbase confirms your driver’s licence at checkout, before the trip is confirmed." />
          <Item icon={Wallet} title="Deposit held, then returned" body="A refundable security deposit is shown with your price and handled by Wheelbase." />
          <Item icon={FileText} title="Everything in writing" body="Your receipt, rental agreement and insurance certificate are in My bookings once your trip is confirmed." />
          <Item icon={AlertTriangle} title="Damage is handled by the insurer" body="If something happens, use the damage claim form for your trip in My bookings. Wheelbase’s insurance takes it from there." />
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="display text-lg font-semibold sm:text-xl">If you need to cancel</h2>
        <Card>
          <CardContent className="space-y-2 py-4 text-sm">
            <p>Cancel from My bookings at any time. A request that hasn’t been approved, or a checkout you didn’t finish, costs nothing.</p>
            <p className="text-muted-foreground">
              For a confirmed trip, the refund follows the car’s cancellation policy, which Wheelbase shows at checkout before you pay. Wheelbase returns the money to your card and the amount appears in My bookings.
            </p>
          </CardContent>
        </Card>
      </section>

      <Card className="bg-muted/40">
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-5">
          <div className="flex items-center gap-3">
            <ShieldCheck className="h-6 w-6 shrink-0 text-primary" />
            <p className="text-sm">
              <span className="font-semibold">Something already gone wrong?</span> Open your trip in My bookings and use its damage claim form.
            </p>
          </div>
          <Link href="/bookings" className="inline-flex h-10 items-center rounded-lg border border-border bg-card px-4 text-sm font-medium transition-colors hover:bg-muted">
            Go to My bookings
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}

function Item({ icon: Icon, title, body }: { icon: typeof Car; title: string; body: string }) {
  return (
    <Card>
      <CardContent className="py-5">
        <p className="flex items-center gap-2 font-semibold">
          <Icon className="h-5 w-5 shrink-0 text-primary" /> {title}
        </p>
        <p className="mt-1.5 text-sm text-muted-foreground">{body}</p>
      </CardContent>
    </Card>
  );
}

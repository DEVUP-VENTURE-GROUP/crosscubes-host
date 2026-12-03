'use client';

import { Card, CardContent } from '@/components/ui/card';

const PICKUP = [
  'Open the booking here and check every driver shows “Licence verified”. Don’t hand over the keys otherwise.',
  'Do the pickup in the Wheelbase app on the booking: fill in and sign the departure form with the guest.',
  'Take photos with the phone camera, no more than 24 hours before pickup: all four sides, the dashboard with the odometer, the fuel level and the interior. No screenshots or edited photos; the insurer checks each photo’s date and time.',
  'Note any existing damage on the departure form before the guest drives away.',
];
const RETURN = [
  'Do the return in the Wheelbase app: fill in and sign the return form.',
  'Photograph the same angles again, plus the odometer and fuel, at the time of return.',
  'Record any new damage and file the claim in Wheelbase from the booking within 48 hours of the trip ending. The deposit is held automatically when a claim is filed.',
  'Mileage over the allowance and fuel are charged by Wheelbase from the return form, so enter them there.',
];

/** What the city does at pickup and return so Wheelbase's insurance, mileage and fuel charges hold up. */
export function HandoverChecklist() {
  return (
    <Card>
      <CardContent className="py-4">
        <details>
          <summary className="cursor-pointer text-sm font-semibold">Pickup &amp; return checklist (required for insurance)</summary>
          <div className="mt-3 grid gap-4 text-sm sm:grid-cols-2">
            {([['At pickup', PICKUP], ['At return', RETURN]] as const).map(([title, steps]) => (
              <div key={title}>
                <p className="mb-1.5 font-medium">{title}</p>
                <ol className="list-decimal space-y-1 ps-5 text-muted-foreground">
                  {steps.map((s) => <li key={s}>{s}</li>)}
                </ol>
              </div>
            ))}
          </div>
        </details>
      </CardContent>
    </Card>
  );
}

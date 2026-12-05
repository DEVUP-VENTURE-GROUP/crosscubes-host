'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { Tabs } from '@/components/ui/rows';
import { HostCalendar } from '~/features/host/components/host-calendar';
import { HubWheelbaseBookings } from '~/features/hub/wheelbase-bookings';
import { useMyHubInsurance } from '~/features/hub/api';
import { HandoverChecklist } from '~/features/hub/handover-checklist';
import { CarBlocks } from '~/features/hub/car-blocks';
import { PriceRules } from '~/features/hub/price-rules';

type Tab = 'bookings' | 'calendar' | 'prices';

/** The city's trips: every Wheelbase booking and request, answered here, and the cars' calendar. */
export default function HostTripsPage() {
  const [tab, setTab] = useState<Tab>('bookings');
  const router = useRouter();
  const insurance = useMyHubInsurance();
  // Older emails link here with ?booking= for a trip from the retired checkout; open it where its details live.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('booking');
    if (id && /^[\w-]{6,64}$/.test(id) && !/^\d+$/.test(id)) router.replace(`/ops/trips/${id}`);
  }, [router]);

  return (
    <div className="space-y-6">
      <PageHeader eyebrow="Operations" title="Trips" description="Guests book on CrossCubes; Wheelbase takes payment and insures every trip. Answer requests here before they expire." />

      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { key: 'bookings', label: 'Bookings' },
          { key: 'calendar', label: 'Calendar' },
          { key: 'prices', label: 'Prices' },
        ]}
      />

      {tab === 'prices' ? (
        <PriceRules />
      ) : tab === 'calendar' ? (
        <>
          <CarBlocks />
          <HostCalendar />
        </>
      ) : (
        <>
          <HandoverChecklist />
          <HubWheelbaseBookings carName={(id) => insurance.data?.cars.find((c) => c.id === id)?.name} />
        </>
      )}
    </div>
  );
}

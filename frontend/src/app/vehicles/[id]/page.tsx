'use client';

import { useEffect } from 'react';
import { useParams } from 'next/navigation';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/states';
import { useVehicle } from '@/features/vehicles/hooks';
import { useRecentlyViewed } from '@/features/vehicles/recently-viewed';
import { SimilarCars } from '@/features/vehicles/components/similar-cars';
import { useSearchBar } from '@/features/search/search-store';
import { WheelbaseCarPage } from '@/features/wheelbase/wheelbase-car-page';

/** A car's page. Every trip is priced and booked through Wheelbase, which carries the insurance. */
export default function VehicleDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data: v, isLoading, isError } = useVehicle(id);
  const { track } = useRecentlyViewed();
  const searched = useSearchBar();

  useEffect(() => {
    if (v?._id) track(v._id);
  }, [v?._id, track]);

  if (isLoading) return <Skeleton className="h-[70vh] w-full" />;
  if (isError || !v) return <ErrorState message="Vehicle not found." />;

  const wb = v.wheelbaseBooking;
  const bookable = v.bookable !== false && !!wb?.rentalId && !!wb.ready;

  return (
    <div className="space-y-10 pb-20">
      <WheelbaseCarPage v={v} bookable={bookable} from={searched.fromDate} to={searched.untilDate} />
      <SimilarCars vehicleId={id} />
    </div>
  );
}

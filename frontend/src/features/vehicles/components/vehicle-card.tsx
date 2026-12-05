import Link from 'next/link';
import { Zap, Award } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import { WishlistButton } from '@/features/favorites/wishlist-button';
import { CompareButton } from './compare-button';
import type { Vehicle } from '../types';
import { VehicleRating, FleetBadge } from './vehicle-rating';
import { formatMoney } from '@/lib/utils/format';

/** compactOnPhone: three cards to a phone row, so below the sm breakpoint only photo, name, year and price show. */
export function VehicleCard({ vehicle, className, compactOnPhone = false }: { vehicle: Vehicle; className?: string; compactOnPhone?: boolean }) {
  const c = compactOnPhone;
  const cover = vehicle.photos?.find((p) => p.isCover)?.url ?? vehicle.photos?.[0]?.url;
  const d = vehicle.listing.delivery;
  const hasDelivery = d && (d.airport || d.home || d.hotel || d.business);

  return (
    <Link href={`/vehicles/${vehicle._id}`} className={cn("group block", className)}>
      <article className="relative flex h-full flex-col overflow-hidden rounded-lg border border-border/70 bg-card transition-colors hover:border-primary/40">
        {/* Image Wrapper */}
        <div className="photo-scrim relative aspect-[5/4] w-full overflow-hidden bg-muted">
          {cover ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={cover}
              alt={`${vehicle.make} ${vehicle.model}`}
              loading="lazy"
              decoding="async"
              className="h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-105"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-primary/80 via-primary to-primary/40 relative overflow-hidden">
              <div className="absolute inset-0 bg-[linear-gradient(to_right,#ffffff1a_1px,transparent_1px),linear-gradient(to_bottom,#ffffff1a_1px,transparent_1px)] bg-[size:24px_24px] pointer-events-none"></div>
              <span className="relative z-10 text-7xl font-black text-white/90 mix-blend-overlay tracking-tighter drop-shadow-md">
                {vehicle.make.slice(0, 1)}
                {vehicle.model.slice(0, 1)}
              </span>
            </div>
          )}

          <div className={cn("absolute end-2 top-2 z-20", c && "max-sm:end-1 max-sm:top-1")}>
            <WishlistButton vehicleId={vehicle._id} className={cn("h-8 w-8 [&_svg]:h-4 [&_svg]:w-4", c && "max-sm:h-6 max-sm:w-6 max-sm:[&_svg]:h-3 max-sm:[&_svg]:w-3")} />
          </div>
        </div>

        <div className={cn("relative z-20 flex flex-1 flex-col gap-2 p-3 sm:p-4", c && "max-sm:gap-0.5 max-sm:p-2")}>
          <div className="flex items-start justify-between gap-2">
            <h3 className={cn("display min-w-0 truncate text-base font-bold leading-snug text-foreground transition-colors group-hover:text-primary", c && "max-sm:text-xs")}>
              {vehicle.make} {vehicle.model}
            </h3>
            <VehicleRating vehicle={vehicle} className={cn("mt-0.5 shrink-0 text-xs leading-none", c && "max-sm:hidden")} />
          </div>
          <p className={cn("truncate text-label text-muted-foreground", c && "max-sm:text-[10px]")}>
            {c && <span className="sm:hidden">{vehicle.year}</span>}
            <span className={cn(c && "max-sm:hidden")}>{[vehicle.year, vehicle.location.city, vehicle.seats && `${vehicle.seats} seats`, vehicle.transmission && vehicle.transmission.charAt(0).toUpperCase() + vehicle.transmission.slice(1)].filter(Boolean).join(' · ')}</span>
          </p>
          {(vehicle.fleetOwned || vehicle.hostIsSuperhost || vehicle.listing.instantBook || hasDelivery || vehicle.fuelType === 'ev') && (
            <div className={cn("flex flex-wrap gap-1.5", c && "max-sm:hidden")}>
              {vehicle.fleetOwned && <FleetBadge className="px-2 py-0.5" />}
              {vehicle.hostIsSuperhost && (
                <span className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 py-0.5 text-xs font-semibold text-warning">
                  <Award className="h-3.5 w-3.5" /> Superhost
                </span>
              )}
              {vehicle.listing.instantBook && (
                <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-semibold text-foreground">
                  <Zap className="h-3.5 w-3.5 fill-current text-primary" /> Instant
                </span>
              )}
              {vehicle.fuelType === 'ev' && (
                <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-semibold text-foreground">
                  <Zap className="h-3.5 w-3.5 text-primary" /> Electric
                </span>
              )}
              {hasDelivery && (
                <span className="inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-semibold text-foreground">Delivery</span>
              )}
            </div>
          )}
          <div className={cn("mt-auto flex items-center gap-2 border-t border-border/60 pt-3", c && "max-sm:gap-0 max-sm:border-0 max-sm:pt-0.5")}>
            <div className="flex min-w-0 flex-1 items-baseline gap-1">
              <span className={cn("numeric text-xl font-bold text-foreground", c && "max-sm:text-sm")}>{formatMoney({ amount: vehicle.pricing.dailyPrice, currency: vehicle.pricing.currency })}</span>
              <span className={cn("text-label text-muted-foreground", c && "max-sm:text-[10px]")}>/ day</span>
            </div>
            <CompareButton vehicleId={vehicle._id} className={cn(c && "max-sm:hidden")} />
          </div>
        </div>
      </article>
    </Link>
  );
}

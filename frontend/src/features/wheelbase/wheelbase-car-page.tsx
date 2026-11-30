'use client';

import { useState } from 'react';
import { Users, Fuel, Gauge, MapPin, Check, Grid2x2 } from 'lucide-react';
import { FUEL_LABEL } from '@/lib/utils/format';
import { PhotoLightbox } from '@/features/vehicles/components/photo-lightbox';
import { ShareButton } from '@/features/vehicles/components/share-button';
import { WishlistButton } from '@/features/favorites/wishlist-button';
import type { Vehicle } from '@/features/vehicles/types';
import { WheelbaseBookPanel } from './wheelbase-book-panel';

const featureLabel = (f: string) => f.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/** A Wheelbase car shown and booked on CrossCubes's own page, priced and checked out through the Partner API. */
export function WheelbaseCarPage({ v, bookable, from, to }: { v: Vehicle; bookable: boolean; from?: string; to?: string }) {
  const [lightbox, setLightbox] = useState<number | null>(null);
  const photos = v.photos ?? [];
  const name = `${v.year} ${v.make} ${v.model}`;

  return (
    <div className="space-y-6 sm:space-y-10">
      {lightbox !== null && <PhotoLightbox photos={photos} index={lightbox} onIndexChange={setLightbox} onClose={() => setLightbox(null)} alt={name} />}

      <div className="-mx-4 sm:mx-0">
        <div className="relative overflow-hidden sm:rounded-lg">
          <div className="flex h-[35vh] snap-x snap-mandatory overflow-x-auto hide-scrollbar sm:grid sm:h-[55vh] sm:grid-cols-4 sm:grid-rows-2 sm:gap-2 sm:overflow-visible">
            {photos.length === 0 && (
              <div className="brand-gradient flex h-full w-full items-center justify-center text-7xl font-black text-white/80 sm:col-span-4 sm:row-span-2">
                {v.make.slice(0, 1)}{v.model.slice(0, 1)}
              </div>
            )}
            {photos.map((p, i) => (
              <button
                key={p.url}
                type="button"
                onClick={() => setLightbox(i)}
                aria-label={i === 0 ? 'Open photos' : `Open photo ${i + 1}`}
                className={
                  i === 0
                    ? 'relative h-full w-[100vw] shrink-0 snap-center sm:col-span-2 sm:row-span-2 sm:w-auto'
                    : i < 5
                      ? 'relative h-full w-[100vw] shrink-0 snap-center sm:w-auto'
                      : 'relative h-full w-[100vw] shrink-0 snap-center sm:hidden'
                }
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={p.url} alt={i === 0 ? name : ''} loading={i === 0 ? 'eager' : 'lazy'} decoding="async" className="h-full w-full object-cover" />
              </button>
            ))}
          </div>
          {photos.length > 5 && (
            <button type="button" onClick={() => setLightbox(0)} className="absolute bottom-4 end-4 hidden items-center gap-2 rounded-full bg-background/95 px-4 py-2.5 text-sm font-semibold shadow-float sm:inline-flex">
              <Grid2x2 className="h-4 w-4" />
              Show all {photos.length} photos
            </button>
          )}
          <div className="absolute end-4 top-4 flex items-center gap-2">
            <div className="overflow-hidden rounded-full bg-background/90"><ShareButton title={name} /></div>
            <div className="overflow-hidden rounded-full bg-background/90"><WishlistButton vehicleId={v._id} /></div>
          </div>
        </div>
      </div>

      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-16">
        <div className="min-w-0 space-y-8">
          <div>
            <h1 className="display text-3xl leading-tight sm:text-4xl">{v.make} {v.model} {v.year}</h1>
            <p className="mt-2 capitalize text-muted-foreground">{[v.bodyType, v.transmission].filter(Boolean).join(' · ')}</p>
          </div>

          <div className="flex flex-wrap gap-2.5">
            {v.seats ? <Pill icon={<Users className="h-4 w-4" />} label={`${v.seats} seats`} /> : null}
            <Pill icon={<Fuel className="h-4 w-4" />} label={FUEL_LABEL[v.fuelType]} />
            {v.transmission ? <Pill icon={<Gauge className="h-4 w-4" />} label={v.transmission} /> : null}
          </div>

          <section className="border-t border-border pt-8">
            <h2 className="mb-3 text-2xl font-bold tracking-tight">Pickup & return</h2>
            <p className="flex items-start gap-2 text-[17px]"><MapPin className="mt-1 h-4 w-4 shrink-0" />{v.location.address || v.location.city}</p>
            <p className="mt-1 text-sm text-muted-foreground">The exact spot is in your trip details once you’ve booked.</p>
          </section>

          {v.listing.description && (
            <section className="border-t border-border pt-8">
              <h2 className="mb-3 text-2xl font-bold tracking-tight">About this car</h2>
              <p className="whitespace-pre-line text-[15px] leading-relaxed text-muted-foreground">{v.listing.description}</p>
            </section>
          )}

          {v.features.length > 0 && (
            <section className="border-t border-border pt-8">
              <h2 className="mb-3 text-2xl font-bold tracking-tight">Features</h2>
              <ul className="grid gap-2 sm:grid-cols-2">
                {v.features.map((f) => (
                  <li key={f} className="flex items-center gap-2 text-[15px]"><Check className="h-4 w-4 shrink-0" />{featureLabel(f)}</li>
                ))}
              </ul>
            </section>
          )}
        </div>

        <aside className="lg:sticky lg:top-24 lg:self-start" aria-label="Book this car">
          {bookable ? (
            <WheelbaseBookPanel vehicleId={v._id} advanceNoticeHours={v.listing.advanceNoticeHours ?? 0} initialStart={from} initialEnd={to} />
          ) : (
            <div role="status" className="rounded-lg border border-border bg-card p-5">
              <p className="font-semibold">This car isn’t available to book right now.</p>
              <p className="mt-1 text-sm text-muted-foreground">Please choose another car below.</p>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function Pill({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <div className="flex items-center gap-2 rounded-xl bg-muted/50 px-4 py-2.5 text-[15px] font-medium capitalize">
      {icon}
      {label}
    </div>
  );
}

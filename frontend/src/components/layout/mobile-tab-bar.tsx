'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Heart, Search, CarFront, User, LifeBuoy } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import { Logo } from '@/components/layout/logo';
import { useAuthStore } from '@/features/auth/store';
import { useMyBookings } from '@/features/bookings/hooks';
import { useFavoriteIds } from '@/features/favorites/hooks';
import { useQuery } from '@tanstack/react-query';
import { wheelbaseApi } from '@/features/wheelbase/api';

/**
 * The GUEST phone navigation bar (host mode has its own - HostMobileTabBar).
 *
 * Six equal tabs - no lifted centre, nothing oversized. Product call: the core
 * loop of a rental marketplace is browse → search → save → trip → talk →
 * manage, so those are the six, and Home is the CrossCubes mark itself so the brand
 * is present without a logo row stealing space. Everything else lives in the
 * account drawer, which hides these six on mobile so nothing shows twice.
 *
 * The live trip is not given its own giant button; instead the Trips tab quietly
 * pulses while a car is out, which is enough of a signal and keeps every tab the
 * same weight.
 */

const LIVE = new Set(['in_progress']);
const UPCOMING = new Set(['confirmed', 'paid', 'pending_approval', 'pending_verification']);

export function MobileTabBar() {
  const pathname = usePathname() ?? '';
  const user = useAuthStore((s) => s.user);

  const bookings = useMyBookings('guest');
  const favourites = useFavoriteIds();
  // Same query as My bookings, so the Wheelbase trips are read once.
  const wbTrips = useQuery({ queryKey: ['wb-trips'], queryFn: wheelbaseApi.mine, enabled: !!user, staleTime: 30_000 });
  const today = new Date().toISOString().slice(0, 10);
  const wbOpen = user ? (wbTrips.data ?? []).filter((t) => !t.checkoutOpen && (t.state === 'active' || t.state === 'pending') && t.end >= today) : [];

  const list = user ? (bookings.data ?? []) : [];
  const hasLive = list.some((b) => LIVE.has(b.status)) || wbOpen.some((t) => t.state === 'active' && t.start <= today);
  const upcoming = list.filter((b) => UPCOMING.has(b.status)).length + wbOpen.length;
  const saved = user ? (favourites.data?.length ?? 0) : 0;

  /*
   * Chrome for browsing - hidden where the screen is already a full-height
   * workspace it would only cover, OR where the page renders its own fixed
   * bottom action bar.
   *
   * /vehicles/[id] and /bookings/[id]/rebook both do the latter: a price/
   * booking bar pinned to the same inset-x-0 bottom-0 as this nav. Two fixed
   * bars at the same edge fight for the same strip of screen - the gap this
   * nav's own spacer reserves opens up above whichever bar actually painted
   * on top, which is what read as a broken/empty band under the page content.
   */
  const hidden =
    pathname.startsWith('/host/listings/new') ||
    pathname.startsWith('/trips/') ||
    pathname.startsWith('/messages') ||
    pathname.startsWith('/vehicles/') ||
    /^\/bookings\/[^/]+\/rebook$/.test(pathname);
  if (hidden) return null;

  const isOn = (href: string) =>
    href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`);

  return (
    <>
      {/* Reserves the fixed bar's height so the last row of every page stays
          reachable rather than sitting under the bar. */}
      <div aria-hidden className="h-[calc(4rem+env(safe-area-inset-bottom))] lg:hidden" />

      <nav
        aria-label="Primary"
        className="fixed inset-x-0 bottom-0 z-50 lg:hidden"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
      >
        <div className="glass flex h-16 items-stretch border-t border-border/60">
          <Tab href="/" label="Home" on={isOn('/')} icon={<Logo className="h-[1.4rem] w-[1.4rem]" />} flat />
          <Tab href="/search" label="Search" on={isOn('/search')} icon={<Search />} />
          <Tab href="/wishlist" label="Saved" on={isOn('/wishlist')} icon={<Heart />} count={saved} />
          <Tab href="/bookings" label="Trips" on={isOn('/bookings')} icon={<CarFront />} count={upcoming} live={hasLive} />
          <Tab href="/support" label="Help" on={isOn('/support')} icon={<LifeBuoy />} />
          <Tab
            href={user ? '/account' : '/login'}
            label={user ? 'Account' : 'Sign in'}
            on={isOn('/account')}
            icon={<User />}
          />
        </div>
      </nav>
    </>
  );
}

function Tab({
  href,
  icon,
  label,
  on,
  count,
  live,
  flat,
}: {
  href: string;
  icon: React.ReactNode;
  label: string;
  on: boolean;
  count?: number;
  /** A car is out - pulse this tab. */
  live?: boolean;
  /** Home uses the logo, which carries its own colour - don't tint it active. */
  flat?: boolean;
}) {
  return (
    <Link
      href={href}
      aria-current={on ? 'page' : undefined}
      className={cn(
        'relative flex flex-1 flex-col items-center justify-center gap-1 transition-colors',
        on && !flat ? 'text-primary' : 'text-muted-foreground',
      )}
    >
      <span className="relative">
        <span className="[&>svg]:h-[1.4rem] [&>svg]:w-[1.4rem]">{icon}</span>

        {/* A live trip: a small pulsing dot, no takeover. */}
        {live && (
          <span className="absolute -end-1 -top-0.5 flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-70" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-primary ring-2 ring-background" />
          </span>
        )}

        {/* A count badge (suppressed while the live dot is showing, so they
            don't stack on the same corner). */}
        {!live && !!count && count > 0 && (
          <span className="numeric absolute -end-2 -top-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground ring-2 ring-background">
            {count > 9 ? '9+' : count}
          </span>
        )}
      </span>

      <span className="text-[10px] font-semibold tracking-tight">{label}</span>
      {on && <span className="absolute inset-x-5 top-0 h-0.5 rounded-full bg-primary" />}
    </Link>
  );
}

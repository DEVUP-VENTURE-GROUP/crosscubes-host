'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { useLenis } from 'lenis/react';
import { trackPageview } from '@/features/analytics/track';

// Entrance animation plays once per mount (no pathname key - that was forcing
// a full remount on every nav). Scroll-to-top is forced explicitly since the
// fixed navbar/sticky panels were leaving routes rendering mid-scroll. Every
// route funnels through here, so it's also the one place a pageview beacon
// covers the whole site without adding a hook to every page.
export function PageTransition({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const mounted = useRef(false);
  const lenis = useLenis();
  const lenisRef = useRef(lenis);
  lenisRef.current = lenis;

  useEffect(() => {
    trackPageview(pathname);
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    // Lenis keeps its own scroll target and would glide back to it, so the jump goes through Lenis as well as the window.
    const toTop = () => {
      lenisRef.current?.scrollTo(0, { immediate: true, force: true });
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
    };
    toTop();
    // Again once the new page has painted, in case a loading skeleton swapped for taller content mid-scroll.
    const frame = requestAnimationFrame(() => requestAnimationFrame(toTop));
    return () => cancelAnimationFrame(frame);
  }, [pathname]);

  return <div className="animate-page-in">{children}</div>;
}

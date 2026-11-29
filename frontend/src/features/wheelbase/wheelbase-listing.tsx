'use client';

import { createElement, useEffect, useState } from 'react';
import { Skeleton } from '@/components/ui/skeleton';

const WIDGET_SRC = 'https://d2toxav8qvoos4.cloudfront.net/latest/wheelbase-widget.js';
const LOAD_TIMEOUT_MS = 20_000;

let loading: Promise<void> | null = null;

function loadWidget(): Promise<void> {
  if (customElements.get('listing-details')) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.type = 'module';
    script.src = WIDGET_SRC;
    script.onerror = () => {
      loading = null;
      script.remove();
      reject(new Error('Wheelbase widget failed to load'));
    };
    document.head.appendChild(script);
    customElements.whenDefined('listing-details').then(() => resolve(), reject);
  });
  return Promise.race([
    loading,
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error('Wheelbase widget timed out')), LOAD_TIMEOUT_MS)),
  ]);
}

// The widget takes hex colours, so the site's HSL tokens are resolved through the browser.
function tokenHex(token: string): string | undefined {
  const probe = document.createElement('span');
  probe.style.color = `hsl(var(${token}))`;
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const rgb = getComputedStyle(probe).color.match(/\d+/g);
  probe.remove();
  if (!rgb || rgb.length < 3) return undefined;
  return `#${rgb.slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`;
}

type Theme = Record<'primary-color' | 'text-color' | 'text-secondary-color' | 'surface-color' | 'card-color' | 'border-color', string | undefined>;

// Wheelbase's info notice (the returning-guest box) keeps a fixed light background, so its text is pinned dark there.
const FIX_ID = 'cc-wb-fix';
const FIX_CSS = '[role="alert"].bf-GzaDT, [role="alert"].bf-GzaDT * { color: #1f2937 !important; }';

function fixShadowStyles() {
  const roots = [
    ...Array.from(document.querySelectorAll('listing-details')).map((el) => el.shadowRoot),
    ...Array.from(document.querySelectorAll('[data-wb-widget-portal]')).map((el) => el.shadowRoot),
  ];
  for (const root of roots) {
    if (!root || root.getElementById(FIX_ID)) continue;
    const style = document.createElement('style');
    style.id = FIX_ID;
    style.textContent = FIX_CSS;
    root.appendChild(style);
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// The widget opens with whatever dates are in the page address, so dates the guest searched with go there first.
function carryDates(from?: string, to?: string) {
  if (!from || !to || !DAY.test(from) || !DAY.test(to) || to <= from) return;
  const today = new Date().toLocaleDateString('en-CA');
  if (from < today) return;
  const url = new URL(window.location.href);
  if (url.searchParams.has('wb_from') || url.searchParams.has('wb_state')) return;
  url.searchParams.set('wb_from', from);
  url.searchParams.set('wb_to', to);
  window.history.replaceState(window.history.state, '', url);
}

interface Props {
  dealerId: string;
  rentalId: number;
  showDetails?: boolean;
  from?: string;
  to?: string;
}

export function WheelbaseListing({ dealerId, rentalId, showDetails = false, from, to }: Props) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [theme, setTheme] = useState<Theme | null>(null);

  useEffect(() => {
    let live = true;
    carryDates(from, to);
    setTheme({
      'primary-color': tokenHex('--primary'),
      'text-color': tokenHex('--foreground'),
      'text-secondary-color': tokenHex('--muted-foreground'),
      'surface-color': tokenHex('--background'),
      'card-color': tokenHex('--card'),
      'border-color': tokenHex('--border'),
    });
    loadWidget().then(
      () => live && setState('ready'),
      () => live && setState('failed'),
    );
    return () => {
      live = false;
    };
  }, [from, to]);

  useEffect(() => {
    if (state !== 'ready') return;
    fixShadowStyles();
    const watch = new MutationObserver(fixShadowStyles);
    watch.observe(document.body, { childList: true });
    return () => watch.disconnect();
  }, [state]);

  if (state === 'failed') {
    return (
      <div role="alert" className="rounded-lg border border-border bg-card p-5 text-sm">
        <p className="font-semibold">The booking form didn’t load.</p>
        <p className="mt-1 text-muted-foreground">Please refresh the page. If it still doesn’t appear, contact us and we’ll book the car for you.</p>
      </div>
    );
  }

  return (
    <div aria-busy={state === 'loading'}>
      {state === 'loading' && (
        <div className="space-y-3" aria-label="Loading the booking form">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      )}
      {state === 'ready' && theme && (
        createElement('listing-details', {
          'dealer-id': dealerId,
          'rental-id': String(rentalId),
          locale: 'en-us',
          'show-reviews': 'true',
          'show-discount-code': 'true',
          ...(showDetails ? {} : { 'hide-description': 'true', 'hide-features': 'true' }),
          ...theme,
        })
      )}
    </div>
  );
}

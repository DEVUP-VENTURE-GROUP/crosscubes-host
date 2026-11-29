'use client';

import { IMAGE_ACCEPT, DOC_ACCEPT } from '@/lib/upload-formats';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  DollarSign, MapPin, SlidersHorizontal, Camera, FileText, ShieldCheck, CalendarX, Star,
  Upload, Trash2, AlertTriangle, Check, Power, TrendingUp, Pencil,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { usePlatformConfig, leadMinutes, describeLead, describeCancellation } from '@/features/platform/config';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/states';
import { SectionLabel, RowGroup, Row } from '@/components/ui/rows';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import { Textarea } from '@/components/ui/textarea';
import { formatMoney, FUEL_LABEL, kmToMiles, perKmToPerMile } from '@/lib/utils/format';
import { cn } from '@/lib/utils/cn';
import { useVehicle } from '@/features/vehicles/hooks';
import { vehicleApi } from '@/features/vehicles/api';
import { api } from '@/lib/api/client';
import { hostApi } from '~/features/host/api';
import { uploadVehiclePhotos } from '~/features/host/upload-photos';
import { LocationSearch } from '@/features/maps/components/location-search';
import { PickupEditor } from '~/features/vehicles/components/pickup-editor';
import { FeaturePicker } from '~/features/vehicles/components/feature-picker';
import { ColorPicker } from '~/features/vehicles/components/color-picker';
import { DeliveryLocationsEditor } from '~/features/vehicles/components/delivery-locations-editor';
import { VehicleHistory } from '~/features/vehicles/components/vehicle-history';
import type { DeliveryLocation } from '@/features/vehicles/types';
import { detailsForm, detailsPatch, fmtRange, groupRanges, listingStatusText, tripPrefsForm, tripPrefsPatch, type DetailsForm, type TripPrefsForm } from '~/features/vehicles/listing-form';
import { safeMessage } from '@/lib/utils/safe-message';

type Panel = null | 'pricing' | 'photos' | 'availability' | 'details' | 'safety' | 'location' | 'trip';
const PANELS: Panel[] = ['pricing', 'photos', 'availability', 'details', 'safety', 'location', 'trip'];

export default function ManageListingPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const notify = useToast();
  const { data: v, isLoading, isError } = useVehicle(id);
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['vehicle', id] });
    qc.invalidateQueries({ queryKey: ['my-vehicles'] });
  };

  // The photo minimum is the server's rule; never a number typed twice.
  const reqs = useQuery({ queryKey: ['listing-requirements'], queryFn: () => vehicleApi.requirements() });
  const minPhotos = reqs.data?.minPhotos ?? 4;

  const [panel, setPanel] = useState<Panel>(null);
  const toggle = (p: Panel) => setPanel((cur) => (cur === p ? null : p));

  // A link such as ?open=safety (e.g. from a "missing items" reminder) opens that section and brings it into view.
  useEffect(() => {
    const open = new URLSearchParams(window.location.search).get('open') as Panel;
    if (!open || !PANELS.includes(open)) return;
    setPanel(open);
    const t = setTimeout(() => document.getElementById(`panel-${open}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 300);
    return () => clearTimeout(t);
  }, []);

  const [editingPlate, setEditingPlate] = useState(false);
  const [plateDraft, setPlateDraft] = useState('');

  const submit = useMutation({ mutationFn: () => vehicleApi.submit(id), onSuccess: invalidate });

  const [vin, setVin] = useState('');
  const verifyVin = useMutation({ mutationFn: () => vehicleApi.verifyVin(id, vin), onSuccess: invalidate });

  const [block, setBlock] = useState({ start: '', end: '' });
  const availability = useQuery({
    queryKey: ['vehicle-availability', id],
    queryFn: () =>
      vehicleApi.getCalendar(
        id,
        new Date().toISOString(),
        new Date(Date.now() + 90 * 86_400_000).toISOString(),
      ),
    enabled: panel === 'availability',
  });
  const invalidateAvail = () => {
    invalidate();
    qc.invalidateQueries({ queryKey: ['vehicle-availability', id] });
  };
  const setAvail = useMutation({
    mutationFn: ({ action, start, end }: { action: 'block' | 'unblock'; start: string; end: string }) =>
      vehicleApi.setAvailability(id, new Date(start).toISOString(), new Date(end).toISOString(), action),
    onSuccess: (_r, { action }) => {
      invalidateAvail();
      notify({ tone: 'success', title: action === 'block' ? 'Dates blocked' : 'Dates reopened' });
    },
  });
  const blockedRanges = groupRanges(
    (availability.data ?? []).filter((d) => d.state === 'blocked').map((d) => d.dayKey).sort(),
  );

  // Generic field editor - every listing attribute goes through PUT /vehicles/:id.
  const update = useMutation({
    mutationFn: (patch: Record<string, unknown>) => vehicleApi.update(id, patch),
    onSuccess: () => { invalidate(); notify({ tone: 'success', title: 'Listing updated' }); },
  });

  const removePhoto = useMutation({
    mutationFn: (key: string) => vehicleApi.removePhoto(id, key),
    onSuccess: invalidate,
  });
  const setCover = useMutation({
    mutationFn: (key: string) => vehicleApi.setCoverPhoto(id, key),
    onSuccess: () => { invalidate(); notify({ tone: 'success', title: 'Cover photo updated' }); },
  });

  const delist = useMutation({
    mutationFn: () => vehicleApi.delist(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['my-vehicles'] });
      notify({ tone: 'success', title: 'Listing removed' });
      router.push('/ops/listings');
    },
  });

  const docUpload = useMutation({
    mutationFn: async ({ category, file }: { category: 'registration' | 'insurance' | 'recall_receipt'; file: File }) => {
      const [target] = await hostApi.uploadUrls(category, [file], file.type || 'application/pdf');
      await putToStorage(target.uploadUrl, file);
      return api.post('/documents', { vehicleId: id, category, url: target.publicUrl, key: target.key });
    },
    onSuccess: () => { invalidate(); notify({ tone: 'success', title: 'Document uploaded' }); },
  });

  // Photos: presign → PUT bytes straight to S3 → attach the public URL.
  const [uploading, setUploading] = useState(false);
  const addPhotos = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    try {
      const list = Array.from(files);
      const uploaded = await uploadVehiclePhotos(list);
      await vehicleApi.addPhotos(id, uploaded.map(({ target: t }) => ({ url: t.publicUrl, key: t.key })));
      invalidate();
      notify({ tone: 'success', title: `${list.length} photo${list.length === 1 ? '' : 's'} added` });
    } catch (err) {
      notify({
        tone: 'error',
        title: 'Photo upload failed',
        description: err instanceof Error ? safeMessage(err.message) : 'Please try again.',
      });
    } finally {
      setUploading(false);
    }
  };

  if (isLoading) return <Skeleton className="h-96 w-full rounded-lg" />;
  if (isError || !v) return <ErrorState message="Listing not found." />;

  const photos = v.photos ?? [];
  const cover = photos.find((p) => p.isCover) ?? photos[0];
  const photosNeeded = Math.max(0, minPhotos - photos.length);
  const canSubmit = v.status === 'draft' && photosNeeded === 0;

  const doBlock = async () => {
    const { ok } = await confirm({
      title: 'Block these dates?',
      description: 'Guests will not be able to book this car for that window.',
      confirmLabel: 'Block dates',
      tone: 'destructive',
    });
    if (ok) setAvail.mutate({ action: 'block', start: block.start, end: block.end });
  };

  const doSubmit = async () => {
    const { ok } = await confirm({
      title: 'Submit for verification?',
      description:
        'Our team reviews the car and its documents. You cannot edit the listing while it is in review, and it goes live once approved.',
      confirmLabel: 'Submit listing',
    });
    if (ok) submit.mutate();
  };

  const doRemovePhoto = async (key: string, isCover: boolean) => {
    const { ok } = await confirm({
      title: 'Delete this photo?',
      description: isCover
        ? 'This is the cover photo - the next photo becomes the cover. This cannot be undone.'
        : 'This cannot be undone. You can upload it again later.',
      confirmLabel: 'Delete photo',
      tone: 'destructive',
    });
    if (ok) removePhoto.mutate(key);
  };

  const doDelist = async () => {
    const { ok } = await confirm({
      title: `Remove ${v.make} ${v.model} from CrossCubes?`,
      description:
        'The car stops appearing in search and can no longer be booked. Trips already booked are not cancelled - handle those first.',
      confirmLabel: 'Remove listing',
      tone: 'destructive',
      requireText: 'REMOVE',
    });
    if (ok) delist.mutate();
  };

  const unlimited = !v.mileageLimit?.perDayKm;

  return (
    <div className="space-y-1 pb-6">
      {/* Hero */}
      <div className="relative overflow-hidden rounded-lg bg-muted">
        <div className="aspect-[16/9] w-full">
          {cover?.url ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={cover.url} alt="" className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 brand-gradient text-white/80">
              <Camera className="h-10 w-10" />
              <p className="text-sm font-semibold">No photos yet</p>
            </div>
          )}
        </div>
        <span
          className={cn(
            'absolute start-4 top-4 flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-bold uppercase',
            v.status === 'listed' ? 'bg-success text-success-foreground' : 'bg-foreground/80 text-background',
          )}
        >
          <span className="h-1.5 w-1.5 rounded-full bg-current" /> {v.status}
        </span>
        <a
          href={`/vehicles/${v._id}`}
          className="absolute inset-x-0 bottom-0 bg-foreground/70 py-2.5 text-center text-sm font-semibold text-background backdrop-blur transition-colors hover:bg-foreground/85"
        >
          View listing
        </a>
      </div>

      {/* Title */}
      <div className="pt-4">
        <h1 className="display text-2xl">{v.make} {v.model} {v.year}</h1>
        {editingPlate ? (
          <div className="mt-1.5 flex items-center gap-2">
            <Input
              autoFocus
              value={plateDraft}
              onChange={(e) => setPlateDraft(e.target.value.toUpperCase())}
              placeholder="XCW2O63 (TX)"
              className="h-8 max-w-[180px] font-mono text-sm"
            />
            <Button
              size="sm"
              loading={update.isPending}
              onClick={() =>
                update.mutate(
                  { registrationNumber: plateDraft.trim() || undefined },
                  { onSuccess: () => setEditingPlate(false) },
                )
              }
            >
              Save
            </Button>
            <button
              className="text-sm text-muted-foreground hover:underline"
              onClick={() => setEditingPlate(false)}
            >
              Cancel
            </button>
          </div>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">
            <span className="font-mono">{v.registrationNumber ?? 'No plate'}</span> ·{' '}
            <span className="capitalize">{v.category}</span>
            <button
              className="ms-2 inline-flex items-center gap-1 text-primary hover:underline"
              onClick={() => { setPlateDraft(v.registrationNumber ?? ''); setEditingPlate(true); }}
            >
              <Pencil className="h-3 w-3" /> Edit
            </button>
          </p>
        )}
        {v.ratingCount > 0 && (
          <p className="mt-1 flex items-center gap-1 text-sm font-medium">
            <Star className="h-4 w-4 fill-primary text-primary" /> {v.ratingAvg.toFixed(1)}
            <span className="text-muted-foreground">({v.totalTrips} trips)</span>
          </p>
        )}
        {/* The financial view of this car, which is a different question from
            how it is configured. */}
        <Link
          href={`/ops/listings/${id}/insights`}
          className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm font-medium transition-colors hover:border-primary hover:text-primary"
        >
          <TrendingUp className="h-4 w-4" /> Earnings &amp; performance
        </Link>
      </div>

      {/* Blocking requirement, stated before they hit Submit and get rejected. */}
      {photosNeeded > 0 && (
        <div className="mt-4 flex items-start gap-3 rounded-xl border border-warning/40 bg-warning/10 p-4">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
          <div>
            <p className="text-sm font-semibold">
              {photosNeeded} more photo{photosNeeded === 1 ? '' : 's'} required
            </p>
            <p className="text-sm text-muted-foreground">
              Listings need at least {minPhotos} photos before they can be submitted for verification.
            </p>
            <button
              onClick={() => setPanel('photos')}
              className="mt-1.5 text-sm font-semibold text-primary hover:underline"
            >
              Add photos
            </button>
          </div>
        </div>
      )}

      {/* Menu */}
      <div className="pt-4">
        <RowGroup>
          <Row
            icon={<DollarSign className="h-5 w-5" />}
            title="Pricing & discounts"
            subtitle={`${formatMoney({ amount: v.pricing.dailyPrice, currency: v.pricing.currency })} / day`}
            onClick={() => router.push(`/ops/listings/${id}/pricing`)}
          />

          <div id="panel-location" className="scroll-mt-28" />
          <Row
            icon={<MapPin className="h-5 w-5" />}
            title="Location & delivery"
            subtitle={v.location?.address || v.location?.city || 'Not set'}
            value={
              (v.listing?.deliveryLocations?.some((l) => l.enabled)) ||
              (v.listing?.delivery && (v.listing.delivery.airport || v.listing.delivery.home || v.listing.delivery.hotel))
                ? 'Delivery on'
                : 'Pickup only'
            }
            onClick={() => toggle('location')}
          />
          {panel === 'location' && (
            <LocationPanel vehicle={v} onSave={(patch) => update.mutate(patch)} saving={update.isPending} />
          )}

          <div id="panel-trip" className="scroll-mt-28" />
          <Row
            icon={<SlidersHorizontal className="h-5 w-5" />}
            title="Trip preferences"
            subtitle={
              unlimited
                ? 'Unlimited mileage'
                : `${kmToMiles(v.mileageLimit!.perDayKm)} miles/day included · ${formatMoney({
                    amount: perKmToPerMile(v.mileageLimit!.overageFeePerKm),
                    currency: v.pricing.currency,
                  })}/mile over the daily limit`
            }
            value={v.listing?.instantBook ? 'Instant Book' : 'Request'}
            onClick={() => toggle('trip')}
          />
          {panel === 'trip' && (
            <TripPanel vehicle={v} onSave={(patch) => update.mutate(patch)} saving={update.isPending} />
          )}

          <div id="panel-photos" className="scroll-mt-28" />
          <Row
            icon={<Camera className="h-5 w-5" />}
            title="Photos"
            subtitle={
              photos.length === 0
                ? `None yet - ${minPhotos} required`
                : `${photos.length} uploaded${photosNeeded > 0 ? ` · ${photosNeeded} more required` : ''}`
            }
            onClick={() => toggle('photos')}
          />
          {panel === 'photos' && (
            <div className="space-y-3 bg-subtle px-4 py-4">
              <label className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border-2 border-dashed border-border py-8 text-sm transition-colors hover:border-primary/50">
                <input
                  type="file"
                  accept={IMAGE_ACCEPT}
                  multiple
                  className="hidden"
                  disabled={uploading}
                  onChange={(e) => { addPhotos(e.target.files); e.target.value = ''; }}
                />
                {uploading ? (
                  <><Upload className="h-4 w-4 animate-pulse text-primary" /> Uploading…</>
                ) : (
                  <><Camera className="h-4 w-4" /> Add photos</>
                )}
              </label>

              {photos.length > 0 && (
                <>
                  <p className="text-xs text-muted-foreground">
                    The cover photo is what guests see in search results. Click a photo to make it the cover.
                  </p>
                  <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                    {photos.map((p) => {
                      const isCover = p.isCover || p.key === cover?.key;
                      return (
                        <div key={p.key ?? p.url} className="group relative aspect-square overflow-hidden rounded-lg border border-border">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={p.url} alt="" className="h-full w-full object-cover" />

                          {isCover && (
                            <span className="absolute start-1 top-1 flex items-center gap-1 rounded bg-foreground/80 px-1.5 py-0.5 text-xs font-bold uppercase text-background">
                              <Check className="h-3 w-3" /> Cover
                            </span>
                          )}

                          {p.key && !isCover && (
                            <button
                              onClick={() => setCover.mutate(p.key!)}
                              className="absolute inset-0 bg-foreground/50 text-xs font-semibold text-background opacity-0 transition-opacity group-hover:opacity-100"
                            >
                              Make cover
                            </button>
                          )}

                          {p.key && (
                            <button
                              onClick={() => doRemovePhoto(p.key!, isCover)}
                              aria-label="Delete photo"
                              className="absolute end-1 top-1 rounded-full bg-black/60 p-1 text-white opacity-0 transition-opacity hover:bg-destructive group-hover:opacity-100"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          <div id="panel-details" className="scroll-mt-28" />
          <Row
            icon={<FileText className="h-5 w-5" />}
            title="Details"
            subtitle={[v.seats && `${v.seats} seats`, v.transmission, FUEL_LABEL[v.fuelType]].filter(Boolean).join(' · ')}
            value={v.vinVerified ? 'VIN verified' : 'VIN pending'}
            onClick={() => toggle('details')}
          />
          {panel === 'details' && (
            <div className="space-y-4 bg-subtle px-4 py-4">
              <DetailsPanel vehicle={v} onSave={(patch) => update.mutate(patch)} saving={update.isPending} />
              <div className="border-t border-border pt-4">
                {v.vinVerified ? (
                  <p className="text-sm text-success">✓ VIN verified</p>
                ) : (
                  <div className="space-y-2">
                    <Field label="VIN" hint="11–17 characters">
                      <Input value={vin} onChange={(e) => setVin(e.target.value)} />
                    </Field>
                    <Button size="sm" disabled={!vin.trim()} loading={verifyVin.isPending} onClick={() => verifyVin.mutate()}>
                      Verify VIN
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}

          <div id="panel-safety" className="scroll-mt-28" />
          <Row
            icon={<ShieldCheck className="h-5 w-5" />}
            title="Safety & inspections"
            subtitle={v.recallHold ? 'On recall hold - repair receipt needed' : 'Registration and insurance documents'}
            value={v.recallHold ? 'Recall hold' : undefined}
            onClick={() => toggle('safety')}
          />
          {panel === 'safety' && (
            <div className="space-y-3 bg-subtle px-4 py-4">
              {v.recallHold && (
                <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
                  This car was paused after its last trip over an open safety recall. Upload a repair
                  receipt below - it stays paused until ops verifies it.
                </p>
              )}
              <div className="flex flex-wrap gap-2">
              {([...(['registration', 'insurance'] as const), ...(v.recallHold ? (['recall_receipt'] as const) : [])]).map((category) => (
                <label
                  key={category}
                  className="flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-4 py-2 text-sm font-medium capitalize transition-colors hover:border-primary/50"
                >
                  <input
                    type="file"
                    accept={DOC_ACCEPT}
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) docUpload.mutate({ category, file });
                    }}
                  />
                  <Upload className="h-4 w-4" /> Upload {category === 'recall_receipt' ? 'repair receipt' : category}
                </label>
              ))}
              {docUpload.isPending && <span className="self-center text-sm text-muted-foreground">Uploading…</span>}
              </div>
            </div>
          )}

          <div id="panel-availability" className="scroll-mt-28" />
          <Row
            icon={<CalendarX className="h-5 w-5" />}
            title="Block dates"
            subtitle="Make the car unavailable for a window"
            onClick={() => toggle('availability')}
          />
          {panel === 'availability' && (
            <div className="space-y-3 bg-subtle px-4 py-4">
              <div className="grid grid-cols-2 gap-2">
                <Field label="From">
                  <Input type="date" value={block.start} onChange={(e) => setBlock({ ...block, start: e.target.value })} />
                </Field>
                <Field label="To">
                  <Input type="date" min={block.start || undefined} value={block.end} onChange={(e) => setBlock({ ...block, end: e.target.value })} />
                </Field>
              </div>
              <div className="flex gap-2">
                <Button size="sm" disabled={!block.start || !block.end} loading={setAvail.isPending} onClick={doBlock}>
                  Block
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!block.start || !block.end}
                  onClick={() => setAvail.mutate({ action: 'unblock', start: block.start, end: block.end })}
                >
                  Unblock
                </Button>
              </div>

              {/* What's currently blocked, next 90 days - tap ✕ to reopen a window. */}
              <div className="border-t border-border pt-3">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Currently blocked</p>
                {availability.isLoading ? (
                  <p className="text-xs text-muted-foreground">Loading…</p>
                ) : blockedRanges.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No blocked dates in the next 90 days.</p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {blockedRanges.map((r) => (
                      <span key={r.from} className="flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-xs">
                        {fmtRange(r.from, r.to)}
                        <button
                          onClick={() => setAvail.mutate({ action: 'unblock', start: r.from, end: r.to })}
                          aria-label="Reopen these dates"
                          className="rounded-full text-muted-foreground hover:text-destructive"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </RowGroup>
      </div>

      <SectionLabel>Safety & history</SectionLabel>
      <VehicleHistory vehicleId={id} audience="host" />

      {/* Pickup details - dormant until now: the fields existed on the model
          and had no editor, so the guest-facing panel never had anything to
          show. */}
      <SectionLabel>Pickup</SectionLabel>
      <PickupEditor vehicleId={id} initial={v.pickup} onSaved={invalidate} />

      {/* Status */}
      <SectionLabel>Status</SectionLabel>
      <RowGroup>
        <Row
          title={v.status === 'listed' ? 'Listed' : `Status: ${v.status}`}
          subtitle={
            listingStatusText(v, photosNeeded)
          }
          action={
            v.status === 'draft'
              ? { label: submit.isPending ? 'Submitting…' : 'Submit', onClick: doSubmit, disabled: !canSubmit || submit.isPending }
              : undefined
          }
        />
      </RowGroup>

      {/* Destructive actions live apart from everyday edits. */}
      <SectionLabel>Danger zone</SectionLabel>
      <RowGroup className="border-destructive/30">
        <Row
          icon={<Power className="h-5 w-5 text-destructive" />}
          title="Remove this listing"
          subtitle="Stops new bookings and hides the car from search."
          action={{ label: delist.isPending ? 'Removing…' : 'Remove', onClick: doDelist, disabled: delist.isPending }}
        />
      </RowGroup>

      <p className="px-1 pt-4 font-mono text-xs text-muted-foreground">
        VIN #{v.vin ?? '-'}
      </p>
    </div>
  );
}

/**
 * A presigned PUT that reports failure. `fetch` resolves for 4xx/5xx, so the
 * previous version treated a rejected upload as success and attached a URL to
 * an object that was never stored - the photo then rendered broken.
 */


async function putToStorage(uploadUrl: string, file: File): Promise<void> {
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    body: file,
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
  });
  if (!res.ok) {
    throw new Error('The file could not be uploaded. Please try again.');
  }
}

type Vehicle = NonNullable<ReturnType<typeof useVehicle>['data']>;
type SaveFn = (patch: Record<string, unknown>) => void;

function LocationPanel({ vehicle, onSave, saving }: { vehicle: Vehicle; onSave: SaveFn; saving: boolean }) {
  const [loc, setLoc] = useState<{ lat: number; lng: number; city: string; address: string } | null>(null);
  const [locations, setLocations] = useState<DeliveryLocation[]>(vehicle.listing?.deliveryLocations ?? []);

  return (
    <div className="space-y-4 bg-subtle px-4 py-4">
      <Field label="Pickup location" hint={loc ? `Will be saved as ${loc.city}` : `Currently ${vehicle.location?.city || 'unset'}`}>
        <LocationSearch
          placeholder="Search a new address"
          onPick={(p) => setLoc({ lat: p.lat, lng: p.lng, city: p.city, address: p.label })}
        />
      </Field>

      <DeliveryLocationsEditor
        value={locations}
        onChange={setLocations}
        home={{
          lat: vehicle.location.coordinates[1],
          lng: vehicle.location.coordinates[0],
          address: vehicle.location.address,
          city: vehicle.location.city,
        }}
      />

      <Button
        size="sm"
        loading={saving}
        onClick={() =>
          onSave({
            ...(loc ? { location: loc } : {}),
            // Send only what this panel owns. The server merges into the stored
            // listing, so spreading a render-time snapshot here would silently
            // revert whatever another panel changed in the meantime.
            listing: { deliveryLocations: locations },
          })
        }
      >
        Save location &amp; delivery
      </Button>
    </div>
  );
}

function TripPanel({ vehicle, onSave, saving }: { vehicle: Vehicle; onSave: SaveFn; saving: boolean }) {
  const l = vehicle.listing;
  const [form, setForm] = useState<TripPrefsForm>(() => tripPrefsForm(vehicle));
  const { instantBook, minHours, maxDays, turnaround, notice, overagePerMile } = form;
  const field = <K extends keyof TripPrefsForm>(k: K) => (v: TripPrefsForm[K]) => setForm((p) => ({ ...p, [k]: v }));
  const [setInstantBook, setMinHours, setMaxDays, setTurnaround, setNotice, setOveragePerMile] = [field('instantBook'), field('minHours'), field('maxDays'), field('turnaround'), field('notice'), field('overagePerMile')];
  // The server keeps every car on the platform's one policy; shown here, not chosen.
  const platformPolicy = l?.cancellationPolicy ?? 'flexible';
  const platformCfg = usePlatformConfig();
  const platformLead = describeLead(leadMinutes(platformCfg.data));
  const dailyMiles = platformCfg.data?.booking?.dailyMileageMiles ?? 200;

  return (
    <div className="space-y-4 bg-subtle px-4 py-4">
      <label className="flex items-center justify-between gap-4">
        <span>
          <span className="block text-sm font-medium">Instant Book</span>
          <span className="block text-xs text-muted-foreground">
            Guests book without waiting for your approval. Listings with it on get booked more.
          </span>
        </span>
        <input
          type="checkbox"
          checked={instantBook}
          onChange={(e) => setInstantBook(e.target.checked)}
          className="h-5 w-5 shrink-0 accent-[var(--primary)]"
        />
      </label>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Minimum trip (hours)" hint="As low as 1 hour for quick, local trips.">
          <Input type="number" min={1} max={720} value={minHours} onChange={(e) => setMinHours(e.target.value)} />
        </Field>
        <Field label="Maximum trip (days)">
          <Input type="number" min={1} value={maxDays} onChange={(e) => setMaxDays(e.target.value)} />
        </Field>
        <Field label="Turnaround (days)" hint="Buffer kept free after each trip">
          <Input type="number" min={0} max={7} value={turnaround} onChange={(e) => setTurnaround(e.target.value)} />
        </Field>
        <Field label="Advance notice (hours)" hint={`Guests can already book up to ${platformLead} before pickup. Set more here to require longer notice; it cannot go lower.`}>
          <Input type="number" min={0} max={720} value={notice} onChange={(e) => setNotice(e.target.value)} />
        </Field>
        <Field label="Miles included per day" hint="Set by CrossCubes for every car">
          <Input value={`${dailyMiles} miles/day`} disabled readOnly />
        </Field>
        <Field label="Overage charge ($ per mile)" hint="Charged per mile driven past the daily limit">
          <Input type="number" min={0} step="0.01" value={overagePerMile} onChange={(e) => setOveragePerMile(e.target.value)} />
        </Field>
      </div>

      <Field label="Cancellation policy" hint="Set by CrossCubes for every car">
        <p className="rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-sm">
          {describeCancellation(platformPolicy, platformCfg.data).fullDetail || 'Free cancellation up to 24 hours before the trip.'}
        </p>
      </Field>

      <Button
        size="sm"
        loading={saving}
        onClick={() => onSave(tripPrefsPatch(form, dailyMiles))}
      >
        Save trip preferences
      </Button>
    </div>
  );
}

function DetailsPanel({ vehicle, onSave, saving }: { vehicle: Vehicle; onSave: SaveFn; saving: boolean }) {
  const [form, setForm] = useState<DetailsForm>(() => detailsForm(vehicle));
  const { title, description, features, plate, color, doors, odometerMiles } = form;
  const field = <K extends keyof DetailsForm>(k: K) => (v: DetailsForm[K]) => setForm((p) => ({ ...p, [k]: v }));
  const [setTitle, setDescription, setFeatures, setPlate, setColor, setDoors, setOdometerMiles] = [field('title'), field('description'), field('features'), field('plate'), field('color'), field('doors'), field('odometerMiles')];

  return (
    <div className="space-y-3">
      <Field label="Listing title">
        <Input value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label="Description">
        <Textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
        />
      </Field>
      <Field label="License plate" hint="Plate number and state, e.g. XCW2O63 (TX)">
        <Input value={plate} onChange={(e) => setPlate(e.target.value.toUpperCase())} placeholder="XCW2O63 (TX)" />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Doors">
          <Input type="number" min={0} value={doors} onChange={(e) => setDoors(e.target.value)} />
        </Field>
        <Field label="Odometer (miles)">
          <Input type="number" min={0} value={odometerMiles} onChange={(e) => setOdometerMiles(e.target.value)} />
        </Field>
      </div>
      <Field label="Color" hint="Guests filter by this, so pick the closest match">
        <ColorPicker value={color} onChange={setColor} />
      </Field>
      <Field label="Features">
        <FeaturePicker value={features} onChange={setFeatures} />
      </Field>
      <Button
        size="sm"
        loading={saving}
        disabled={!title.trim()}
        onClick={() => onSave(detailsPatch(form))}
      >
        Save details
      </Button>
    </div>
  );
}

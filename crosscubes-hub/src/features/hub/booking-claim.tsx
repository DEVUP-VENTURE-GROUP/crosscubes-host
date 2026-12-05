'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api/types';
import { CLAIM_LABEL, useWheelbaseClaim, type ClaimStatus, type MyHubWheelbaseBooking } from './api';

const NEXT: Partial<Record<ClaimStatus, ClaimStatus[]>> = {
  reported: ['filed'],
  filed: ['with_guest_insurer', 'appraised', 'closed'],
  with_guest_insurer: ['appraised', 'closed'],
  appraised: ['repaired', 'closed'],
  repaired: ['closed'],
};

function timeLeft(deadline: string): { text: string; late: boolean } {
  const ms = new Date(deadline).getTime() - Date.now();
  if (ms <= 0) return { text: 'Deadline passed: file it in Wheelbase now', late: true };
  const h = Math.floor(ms / 3_600_000);
  return { text: `${h >= 1 ? `${h} h` : `${Math.max(1, Math.round(ms / 60_000))} min`} left to file in Wheelbase`, late: false };
}

/** Damage on one trip: report it, then record the Wheelbase claim number and follow it to closed. */
export function BookingClaim({ b }: { b: MyHubWheelbaseBooking }) {
  const { report, update } = useWheelbaseClaim();
  const [description, setDescription] = useState('');
  const [number, setNumber] = useState('');
  const err = (e: unknown) => (e instanceof ApiError ? e.message : 'That didn’t save. Please try again.');
  const c = b.claim?.status ? b.claim : null;

  if (b.state !== 'active' && b.state !== 'completed') return null;

  if (!c || c.status === 'closed') {
    return (
      <form
        className="space-y-1.5 text-xs"
        onSubmit={(e) => {
          e.preventDefault();
          if (description.trim().length >= 5) report.mutate({ id: b._id, description: description.trim() }, { onSuccess: () => setDescription('') });
        }}
      >
        <p className="font-medium">Damage on this trip?</p>
        <div className="flex gap-2">
          <Input aria-label="What happened" placeholder="What happened, where on the car" value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} className="h-9" />
          <Button type="submit" size="sm" variant="outline" loading={report.isPending} disabled={description.trim().length < 5}>Report damage</Button>
        </div>
        {report.isError && <p className="text-destructive">{err(report.error)}</p>}
      </form>
    );
  }

  const left = c.status === 'reported' && c.deadline ? timeLeft(c.deadline) : null;
  return (
    <div className="space-y-1.5 text-xs">
      <p className="font-medium">
        Claim: {CLAIM_LABEL[c.status!]}
        {c.wheelbaseClaimNumber ? ` · Wheelbase no. ${c.wheelbaseClaimNumber}` : ''}
      </p>
      {c.description && <p className="text-muted-foreground">{c.description}</p>}
      {left && <p className={left.late ? 'font-medium text-destructive' : 'font-medium text-warning'}>{left.text}. Use “File an Insurance Claim” on the booking in the Wheelbase dashboard, with the pickup and return photos.</p>}
      {c.status === 'reported' ? (
        <div className="flex gap-2">
          <Input aria-label="Wheelbase claim number" placeholder="Wheelbase claim number" value={number} maxLength={60} onChange={(e) => setNumber(e.target.value)} className="h-9" />
          <Button size="sm" loading={update.isPending} disabled={!number.trim()} onClick={() => update.mutate({ id: b._id, status: 'filed', wheelbaseClaimNumber: number.trim() })}>Mark filed</Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {(NEXT[c.status!] ?? []).map((s) => (
            <Button key={s} size="sm" variant="outline" loading={update.isPending && update.variables?.status === s} onClick={() => update.mutate({ id: b._id, status: s })}>
              {CLAIM_LABEL[s]}
            </Button>
          ))}
        </div>
      )}
      {update.isError && <p className="text-destructive">{err(update.error)}</p>}
    </div>
  );
}

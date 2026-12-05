import { Router } from 'express';
import { z } from 'zod';
import { authorize } from '../../../shared/middleware/authorize';
import { validate } from '../../../shared/middleware/validate';
import { asyncHandler } from '../../../shared/middleware/async-handler';
import { sendSuccess } from '../../../shared/http/api-response';
import { wheelbaseReservationService } from '../application/wheelbase-reservation.service';
import { wheelbaseLedgerService } from '../application/wheelbase-ledger.service';
import { wheelbaseInsuranceService } from '../application/wheelbase-insurance.service';

const router = Router();

/** Every car with its city, Wheelbase link and insurance, and the dealer's listings to link to. */
router.get(
  '/insurance/wheelbase',
  authorize('admin:read'),
  validate({ query: z.object({ hubId: z.string().trim().min(1).max(64).optional() }) }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseInsuranceService.overview({ hubId: req.query.hubId as string | undefined }));
  }),
);

/** Wheelbase bookings and requests read from the API, newest pickup first; optionally one city's. Read-only: each city answers its own. */
router.get(
  '/insurance/wheelbase/reservations',
  authorize('admin:read'),
  validate({ query: z.object({ hubId: z.string().trim().min(1).max(64).optional() }) }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseReservationService.list({ hubId: req.query.hubId as string | undefined, limit: 200 }));
  }),
);

/** HQ analytics over every Wheelbase booking: states, money, share booked on CrossCubes, per city and per day. */
router.get(
  '/insurance/wheelbase/analytics',
  authorize('admin:read'),
  validate({ query: z.object({ period: z.enum(['month', '30d', 'year', 'all']).optional(), source: z.enum(['all', 'crosscubes']).optional() }) }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseReservationService.analytics({ period: req.query.period as 'month' | '30d' | 'year' | 'all' | undefined, source: req.query.source as 'all' | 'crosscubes' | undefined }));
  }),
);

/** Every charge, refund, payout and fee on the Wheelbase account for a date range, for HQ. */
router.get(
  '/insurance/wheelbase/ledger',
  authorize('analytics:read'),
  validate({ query: z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }) }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseLedgerService.ledger(String(req.query.from), String(req.query.to)));
  }),
);

/** Read Wheelbase now instead of waiting for the next scheduled check. */
router.post(
  '/insurance/wheelbase/sync',
  authorize('vehicle:verify'),
  asyncHandler(async (_req, res) => {
    sendSuccess(res, await wheelbaseInsuranceService.sync());
  }),
);

/** Tie a car to a Wheelbase listing, or clear it with null. */
router.patch(
  '/insurance/wheelbase/vehicles/:id',
  authorize('vehicle:verify'),
  validate({ body: z.object({ rentalId: z.number().int().positive().nullable() }) }),
  asyncHandler(async (req, res) => {
    await wheelbaseInsuranceService.link(req.params.id, req.body.rentalId);
    sendSuccess(res, { ok: true });
  }),
);

export const insuranceAdminRoutes = router;

import { Router, type Request } from 'express';
import rateLimit, { type Store } from 'express-rate-limit';
import RedisStore from 'rate-limit-redis';
import { z } from 'zod';
import { config } from '../../../config';
import { redis, isRedisHealthy } from '../../../infrastructure/cache/redis.client';
import { asyncHandler } from '../../../shared/middleware/async-handler';
import { authenticate } from '../../../shared/middleware/authenticate';
import { authorize } from '../../../shared/middleware/authorize';
import { validate } from '../../../shared/middleware/validate';
import { sendSuccess, sendCreated } from '../../../shared/http/api-response';
import { wheelbaseBookingService, type BookInput } from '../application/wheelbase-booking.service';
import { wheelbaseExtensionService } from '../application/wheelbase-extension.service';

const router = Router();

const storeFor = (prefix: string): Store | undefined =>
  config.isProd && isRedisHealthy() ? new RedisStore({ prefix, sendCommand: (...args: string[]) => redis.call(...(args as [string, ...string[]])) as Promise<never> }) : undefined;

const limiter = (prefix: string, windowMs: number, limit: number) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    store: storeFor(prefix),
    keyGenerator: (req: Request) => req.principal?.userId ?? req.ip ?? 'unknown',
    message: { success: false, error: { code: 'TOO_MANY_REQUESTS', message: 'Too many tries. Please wait a minute and try again.' } },
    skip: () => !config.isProd,
  });

// Every quote is a live Wheelbase call, so prices are capped per visitor to protect the shared API allowance.
const quoteLimiter = limiter('rl:wbquote:', 60_000, 30);
const bookLimiter = limiter('rl:wbbook:', 60 * 60_000, 20);

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const id = z.string().trim().min(1).max(64);
const tripBody = z.object({
  vehicleId: id,
  start: day,
  end: day,
  insuranceOptionId: z.string().trim().min(1).max(80).optional(),
  addons: z.array(z.object({ id: z.number().int().positive(), quantity: z.number().int().min(1).max(100) })).max(50).optional(),
  discountCode: z.string().trim().min(1).max(40).optional(),
  acceptedTermsVersion: z.string().trim().min(1).max(40).optional(),
  delivery: z
    .object({
      address: z.object({
        line_1: z.string().trim().min(1).max(120),
        line_2: z.string().trim().max(120).optional(),
        city: z.string().trim().min(1).max(80),
        state: z.string().trim().regex(/^[A-Za-z]{2}$/, 'Use the 2-letter state'),
        zip: z.string().trim().regex(/^\d{5}(-\d{4})?$/, 'Use a 5-digit ZIP code'),
      }),
      comment: z.string().trim().max(500).optional(),
    })
    .optional(),
  guest: z
    .object({
      firstName: z.string().trim().min(1).max(60).optional(),
      lastName: z.string().trim().min(1).max(60).optional(),
      phone: z.string().trim().regex(/^\+?[\d\s()-]{7,20}$/, 'Enter a valid mobile number').optional(),
    })
    .optional(),
});
const bookingId = z.object({ id: z.string().regex(/^\d{1,20}$/) });

router.get(
  '/vehicles/:id/options',
  quoteLimiter,
  validate({ params: z.object({ id }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseBookingService.options(req.params.id));
  }),
);

router.post(
  '/quote',
  quoteLimiter,
  validate({ body: tripBody }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    sendSuccess(res, await wheelbaseBookingService.quote(req.body as BookInput));
  }),
);

router.post(
  '/bookings',
  authenticate,
  authorize('booking:create'),
  bookLimiter,
  validate({ body: tripBody }),
  asyncHandler(async (req, res) => {
    sendCreated(
      res,
      await wheelbaseBookingService.book(req.principal!.userId, req.body as BookInput, {
        deviceFingerprint: req.device?.fingerprint,
        ip: req.device?.ip,
        userAgent: req.device?.userAgent,
        platform: req.device?.platform,
        emulator: req.device?.emulator,
        rooted: req.device?.rooted,
      }),
    );
  }),
);

router.get(
  '/bookings/mine',
  authenticate,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseBookingService.mine(req.principal!.userId));
  }),
);

router.get(
  '/bookings/:id/documents',
  authenticate,
  validate({ params: bookingId }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseBookingService.documents({ userId: req.principal!.userId }, req.params.id));
  }),
);

router.get(
  '/bookings/:id/drivers',
  authenticate,
  validate({ params: bookingId }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseBookingService.drivers({ userId: req.principal!.userId }, req.params.id));
  }),
);

router.post(
  '/bookings/:id/dates',
  authenticate,
  bookLimiter,
  validate({ params: bookingId, body: z.object({ start: day, end: day }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseBookingService.changeDates(req.principal!.userId, req.params.id, req.body));
  }),
);

// The guest's page asks while they finish checkout in Wheelbase's tab; Wheelbase can't send them back to us.
router.get(
  '/bookings/:id/live',
  authenticate,
  validate({ params: bookingId }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseBookingService.live(req.principal!.userId, req.params.id));
  }),
);

// More days on a confirmed trip: what the calendar allows, the price, and the extra-days booking or the ask to the city.
router.get(
  '/bookings/:id/extend',
  authenticate,
  validate({ params: bookingId }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseExtensionService.options(req.principal!.userId, req.params.id));
  }),
);
router.get(
  '/bookings/:id/extend/quote',
  authenticate,
  validate({ params: bookingId, query: z.object({ end: day }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseExtensionService.quote(req.principal!.userId, req.params.id, String(req.query.end)));
  }),
);
router.post(
  '/bookings/:id/extend',
  authenticate,
  bookLimiter,
  validate({ params: bookingId, body: z.object({ end: day, acceptedTermsVersion: z.string().trim().max(40) }) }),
  asyncHandler(async (req, res) => {
    sendCreated(res, await wheelbaseExtensionService.request(req.principal!.userId, req.params.id, req.body, { ip: req.device?.ip }));
  }),
);
router.delete(
  '/bookings/:id/extend',
  authenticate,
  bookLimiter,
  validate({ params: bookingId }),
  asyncHandler(async (req, res) => {
    await wheelbaseExtensionService.withdraw(req.principal!.userId, req.params.id);
    sendSuccess(res, { withdrawn: true });
  }),
);

router.post(
  '/bookings/:id/cancel',
  authenticate,
  bookLimiter,
  validate({ params: bookingId, body: z.object({ reason: z.string().trim().max(500).optional() }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseBookingService.cancelMine(req.principal!.userId, req.params.id, req.body.reason));
  }),
);

router.post(
  '/bookings/:id/pay-link',
  authenticate,
  bookLimiter,
  validate({ params: z.object({ id: z.string().regex(/^\d{1,20}$/) }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseBookingService.payLink(req.principal!.userId, req.params.id));
  }),
);

export const wheelbaseBookingRoutes = router;

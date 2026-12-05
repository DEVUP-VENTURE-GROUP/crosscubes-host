import { Router, type Request } from 'express';
import { z } from 'zod';
import { assetPartnerApplicationAdminRoutes } from './asset-partner-application.admin.routes';
import { assetPartnerAdminRoutes } from './asset-partner.admin.routes';
import { assetPartnerAgreementService } from '../application/asset-partner-agreement.service';
import { assetPartnerService, PARTNER_DOCS } from '../application/asset-partner.service';
import { assetPartnerCarService, MAX_CARS_PER_BATCH } from '../application/asset-partner-car.service';
import { assetPartnerPayoutService } from '../application/asset-partner-payout.service';
import { assetPartnerIntakeService } from '../application/asset-partner-intake.service';
import { assetPartnerPortfolioService } from '../application/asset-partner-portfolio.service';
import { assetPartnerMaintenanceService } from '../application/asset-partner-maintenance.service';
import { DocumentModel } from '../../documents/infrastructure/document.model';
import { AssetPartnerApplicationModel } from '../infrastructure/asset-partner-application.model';
import { assetPartnerEnvelopeService } from '../application/asset-partner-envelope.service';
import { assetPartnerTermsService } from '../application/asset-partner-terms.service';
import { assetPartnerAmendmentService } from '../application/asset-partner-amendment.service';
import type { SignatureEnvelopeDoc } from '../infrastructure/signature-envelope.model';
import { storageGateway } from '../../../infrastructure/storage/storage.provider';
import { assetPartnerExitService } from '../application/asset-partner-exit.service';
import { assetPartnerProfileService, publicProfile } from '../application/asset-partner-profile.service';
import { assetPartnerOfferService } from '../application/asset-partner-offer.service';
import { exitCarPatchSchema, exitSubmitSchema } from '../dto/asset-partner-application.schemas';
import { hostService } from '../../hosts/application/host.service';
import { HostStaffModel } from '../../hosts/infrastructure/host-staff.model';
import { AssetPartnerModel } from '../infrastructure/asset-partner.model';
import { notificationService } from '../../notifications/application/notification.service';
import { NotFoundError, ValidationError } from '../../../core/errors/app-error';
import { asyncHandler } from '../../../shared/middleware/async-handler';
import { authorize } from '../../../shared/middleware/authorize';
import { assetPartnerFeeService } from '../application/asset-partner-fee.service';
import { validate } from '../../../shared/middleware/validate';
import { sendCreated, sendSuccess } from '../../../shared/http/api-response';
import { hubService } from '../../hubs/application/hub.service';
import { hubPayoutService } from '../../hubs/application/hub-payout.service';
import { wheelbaseReservationService } from '../../insurance/application/wheelbase-reservation.service';
import { wheelbaseBookingService, guestEntries } from '../../insurance/application/wheelbase-booking.service';
import { wheelbaseClaimService } from '../../insurance/application/wheelbase-claim.service';
import { wheelbaseCalendarService } from '../../insurance/application/wheelbase-calendar.service';
import { wheelbasePricingService, WEEKDAYS } from '../../insurance/application/wheelbase-pricing.service';
import { wheelbaseExtensionService } from '../../insurance/application/wheelbase-extension.service';
import { CLAIM_STATUSES } from '../../insurance/infrastructure/wheelbase-reservation.model';
import { wheelbaseInsuranceService } from '../../insurance/application/wheelbase-insurance.service';

const router = Router();

// The licence holder's own hub: their share, their licence, and what is still missing or expiring.
router.get(
  '/hub',
  asyncHandler(async (req, res) => {
    const hub = await hubService.get(req.principal!.hubId!);
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, {
      id: hub._id,
      code: hub.code,
      name: hub.name,
      city: hub.city,
      state: hub.state,
      status: hub.status,
      launchedAt: hub.launchedAt,
      holderShareBps: await hubService.holderShareBps(hub),
      licenceExpiresAt: hub.licence?.expiresAt,
      documents: (hub.documents ?? []).map((d) => ({ id: d._id, kind: d.kind, label: d.label, expiresAt: d.expiresAt })),
      launchBlockers: hub.status === 'setup' ? hubService.launchBlockers(hub) : [],
      pauseReason: hub.status === 'paused' ? hubService.lastPauseNote(hub) : undefined,
      deliverySpots: hub.deliverySpots ?? [],
    });
  }),
);

router.get(
  '/hub/payouts',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await hubPayoutService.forHub(req.principal!.hubId!));
  }),
);

// Read-only: HQ links cars to Wheelbase; the holder sees which of their cars guests can book.
router.get(
  '/hub/insurance',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseInsuranceService.forHub(req.principal!.hubId!));
  }),
);

// The city's Wheelbase bookings and requests, as read from the Wheelbase API.
router.get(
  '/hub/wheelbase-bookings',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    await wheelbaseBookingService.refreshOpen({ hubId: req.principal!.hubId! });
    const rows = await wheelbaseReservationService.list({ hubId: req.principal!.hubId!, limit: 200 });
    sendSuccess(res, rows.map((r) => ({ ...r, moneyEntries: guestEntries(r.moneyEntries) })));
  }),
);

// The trip's papers from Wheelbase (receipt, agreement, insurance certificate, condition and claim forms), for the city's own bookings only.
router.get(
  '/hub/wheelbase-bookings/:id/documents',
  validate({ params: z.object({ id: z.string().regex(/^\d{1,20}$/) }) }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseBookingService.documents({ hubId: req.principal!.hubId! }, req.params.id));
  }),
);

// Who may drive and whether Wheelbase has cleared their licence, for the city's own bookings; checked before handover.
router.get(
  '/hub/wheelbase-bookings/:id/drivers',
  validate({ params: z.object({ id: z.string().regex(/^\d{1,20}$/) }) }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseBookingService.drivers({ hubId: req.principal!.hubId! }, req.params.id));
  }),
);

// Damage on one of the city's trips: recorded here with its 48-hour filing deadline; the claim itself is filed in Wheelbase.
router.post(
  '/hub/wheelbase-bookings/:id/claim',
  validate({ params: z.object({ id: z.string().regex(/^\d{1,20}$/) }), body: z.object({ description: z.string().trim().min(5).max(2000) }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseClaimService.report(req.principal!.hubId!, req.params.id, req.principal!.userId, req.body.description));
  }),
);

router.patch(
  '/hub/wheelbase-bookings/:id/claim',
  validate({
    params: z.object({ id: z.string().regex(/^\d{1,20}$/) }),
    body: z.object({
      status: z.enum(CLAIM_STATUSES).optional(),
      wheelbaseClaimNumber: z.string().trim().min(1).max(60).optional(),
      note: z.string().trim().max(1000).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseClaimService.update(req.principal!.hubId!, req.params.id, req.principal!.userId, req.body));
  }),
);

// Calendar blocks on the city's own cars (maintenance, personal use), kept in Wheelbase so every channel stops selling those days.
const carParam = z.object({ vehicleId: z.string().trim().min(1).max(64) });
router.get(
  '/hub/cars/:vehicleId/blocks',
  validate({ params: carParam }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbaseCalendarService.list(req.principal!.hubId!, req.params.vehicleId));
  }),
);
router.post(
  '/hub/cars/:vehicleId/blocks',
  validate({ params: carParam, body: z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason: z.string().trim().min(2).max(120) }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseCalendarService.create(req.principal!.hubId!, req.params.vehicleId, req.body));
  }),
);
router.delete(
  '/hub/cars/:vehicleId/blocks/:blockId',
  validate({ params: carParam.extend({ blockId: z.coerce.number().int().positive() }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseCalendarService.remove(req.principal!.hubId!, req.params.vehicleId, Number(req.params.blockId)));
  }),
);

// Price and minimum-stay rules on the city's cars, live in Wheelbase for every quote and checkout.
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
router.get(
  '/hub/cars/:vehicleId/price-rules',
  validate({ params: carParam }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await wheelbasePricingService.list(req.principal!.hubId!, req.params.vehicleId));
  }),
);
router.post(
  '/hub/cars/:vehicleId/price-rules',
  validate({
    params: carParam,
    body: z.object({
      kind: z.enum(['price', 'min_stay']),
      from: day.optional(),
      to: day.optional(),
      days: z.array(z.enum(WEEKDAYS)).max(7).optional(),
      mode: z.enum(['set', 'percent']).optional(),
      amountCents: z.number().int().optional(),
      percent: z.number().int().optional(),
      minNights: z.number().int().optional(),
      label: z.string().trim().max(120).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbasePricingService.create(req.principal!.hubId!, req.params.vehicleId, req.body));
  }),
);
router.delete(
  '/hub/cars/:vehicleId/price-rules/:ruleId',
  validate({ params: carParam.extend({ ruleId: z.string().trim().regex(/^[\w-]{1,64}$/) }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbasePricingService.remove(req.principal!.hubId!, req.params.vehicleId, req.params.ruleId));
  }),
);

// The city answers a guest's extension it has to make in Wheelbase: confirm it's done there, or decline.
router.post(
  '/hub/wheelbase-bookings/:id/extension/:action',
  validate({ params: z.object({ id: z.string().regex(/^\d{1,20}$/), action: z.enum(['done', 'decline']) }), body: z.object({ note: z.string().trim().max(500).optional() }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseExtensionService.decide(req.principal!.hubId!, req.params.id, req.params.action as 'done' | 'decline', req.body.note));
  }),
);

// The city answers its own Wheelbase requests and cancels its own trips; Wheelbase emails the guest.
router.post(
  '/hub/wheelbase-bookings/:id/:action',
  validate({
    params: z.object({ id: z.string().regex(/^\d{1,20}$/), action: z.enum(['approve', 'decline', 'cancel']) }),
    body: z.object({ reason: z.string().trim().max(500).optional() }),
  }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await wheelbaseBookingService.act(req.params.id, req.params.action as 'approve' | 'decline' | 'cancel', req.body.reason, { hubId: req.principal!.hubId! }));
  }),
);

// The operations panel manages Asset Partners with the same endpoints the admin console has always used.
router.use(assetPartnerApplicationAdminRoutes);
router.use(assetPartnerAdminRoutes);

/** A partner's signed copy, for CrossCubes's records. */
router.get(
  '/asset-partners/:id/signed/:kind',
  authorize('admin:read'),
  validate({ params: z.object({ id: z.string(), kind: z.enum(['agreement', 'nda']) }) }),
  asyncHandler(async (req, res) => {
    const partner = await assetPartnerService.getById(req.params.id);
    const { pdf, filename } = await assetPartnerAgreementService.signedPdf(partner, req.params.kind as 'agreement' | 'nda');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  }),
);

/** Every sealed signing for a partner, with its history. */
router.get(
  '/asset-partners/:id/envelopes',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerEnvelopeService.list(req.params.id));
  }),
);

router.get(
  '/signed-documents/:documentId',
  authorize('admin:read'),
  validate({ params: z.object({ documentId: z.string().regex(/^CD-DOC-[A-Z0-9]{4}-[A-Z0-9]{4}$/) }) }),
  asyncHandler(async (req, res) => {
    const { pdf, filename } = await assetPartnerEnvelopeService.pdf(req.params.documentId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  }),
);

/** Send the partner their signed copies again. */
router.post(
  '/asset-partners/:id/envelopes/:envelopeId/resend',
  authorize('host:manage'),
  asyncHandler(async (req, res) => {
    const envelope = (await assetPartnerEnvelopeService.list(req.params.id)).find((e) => e.envelopeId === req.params.envelopeId);
    if (!envelope) throw new NotFoundError('Envelope');
    await assetPartnerEnvelopeService.sendCopy(envelope as unknown as SignatureEnvelopeDoc);
    sendSuccess(res, { sent: true });
  }),
);

/** Every version of a partner's terms, and the change waiting for their signature if any. */
router.get(
  '/asset-partners/:id/terms-history',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    const [history, pending] = await Promise.all([assetPartnerTermsService.history(req.params.id), assetPartnerTermsService.pending(req.params.id)]);
    sendSuccess(res, { history, pending });
  }),
);

/** New terms for a partner who has signed: they take effect once the partner signs the amendment. */
router.post(
  '/asset-partners/:id/terms-change',
  authorize('host:manage'),
  validate({
    body: z.object({
      managementFeeBps: z.number().int().min(0).max(10_000).optional(),
      insuranceMonthlyCents: z.number().int().min(0).optional(),
      detailingMonthlyCents: z.number().int().min(0).optional(),
      deductibleCapCents: z.number().int().min(0).optional(),
      maintenanceApprovalCents: z.number().int().min(0).optional(),
      payoutDayOfMonth: z.number().int().min(1).max(28).optional(),
      requestedFrom: z.string().datetime({ offset: true }).optional(),
      reason: z.string().trim().max(500).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { requestedFrom, reason, ...patch } = req.body;
    sendCreated(
      res,
      await assetPartnerAmendmentService.request(req.params.id, patch, {
        requestedFrom: requestedFrom ? new Date(requestedFrom) : undefined,
        reason,
        actorId: req.principal!.userId,
      }),
    );
  }),
);

router.post(
  '/asset-partners/:id/terms-change/cancel',
  authorize('host:manage'),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerTermsService.close(req.params.id, 'cancelled', req.principal!.userId));
  }),
);

/** The partner's onboarding papers, with whether CrossCubes has checked each one. */
router.get(
  '/asset-partners/:id/documents',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    const partner = await assetPartnerService.getById(req.params.id);
    const docs = await DocumentModel.find({ ownerId: partner.userId, category: { $in: PARTNER_DOCS.map((d) => d.category) }, deletedAt: null })
      .sort({ createdAt: -1 })
      .select('category verification createdAt')
      .lean();
    sendSuccess(res, { checklist: await assetPartnerService.documentChecklist(partner), documents: docs });
  }),
);

/** A short-lived link to open one of the partner's papers. */
router.get(
  '/asset-partners/:id/documents/:docId/view',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    const doc = await partnerDocument(req.params.id, req.params.docId);
    sendSuccess(res, { url: doc.key ? await storageGateway.createDownloadUrl(doc.key) : doc.url });
  }),
);

/** Mark a paper as received and correct, or send it back with a reason for the partner. */
router.post(
  '/asset-partners/:id/documents/:docId/review',
  authorize('host:manage'),
  validate({ body: z.object({ decision: z.enum(['verified', 'rejected']), reason: z.string().trim().max(300).optional() }) }),
  asyncHandler(async (req, res) => {
    const doc = await partnerDocument(req.params.id, req.params.docId);
    if (req.body.decision === 'rejected' && !req.body.reason) throw new ValidationError('Say what needs to change');
    const verification = req.body.decision === 'verified' ? { status: 'verified', verifiedAt: new Date() } : { status: 'rejected', reason: req.body.reason };
    await DocumentModel.updateOne({ _id: doc._id }, { $set: { verification } });
    if (req.body.decision === 'rejected') {
      const partner = await assetPartnerService.getById(req.params.id);
      void notificationService
        .send({
          userId: partner.userId,
          priority: 'high',
          deepLink: '/asset-partners/documents',
          templateKey: 'account.asset_partner_document_rejected',
          title: 'Please upload a document again',
          body: req.body.reason,
          data: { documentId: doc._id },
        })
        .catch(() => undefined);
    }
    sendSuccess(res, { _id: doc._id, verification });
  }),
);

async function partnerDocument(partnerId: string, docId: string) {
  const partner = await assetPartnerService.getById(partnerId);
  const doc = await DocumentModel.findOne({ _id: docId, ownerId: partner.userId, category: { $in: PARTNER_DOCS.map((d) => d.category) }, deletedAt: null }).lean();
  if (!doc) throw new NotFoundError('Document');
  return doc;
}

/** Puts an approved car on the fleet as a draft listing, tagged to its partner. */
router.post(
  '/asset-partner-applications/:id/listing',
  authorize('host:manage'),
  validate({
    body: z.object({
      address: z.string().trim().max(300).optional(),
      transmission: z.enum(['manual', 'automatic']).optional(),
      fuelType: z.enum(['petrol', 'diesel', 'hybrid', 'ev']).optional(),
      seats: z.number().int().min(1).max(15).optional(),
      bodyType: z.string().trim().max(40).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerCarService.createListing(req.params.id, req.principal!.userId, req.body));
  }),
);

/** Every partner's net for a finished month, and whether it was paid. */
router.get(
  '/asset-partner-payouts',
  authorize('admin:read'),
  validate({ query: z.object({ period: z.string().regex(/^\d{4}-\d{2}$/) }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerPayoutService.month(String(req.query.period)));
  }),
);

router.post(
  '/asset-partner-payouts',
  authorize('host:manage'),
  validate({
    body: z.object({
      partnerId: z.string(),
      period: z.string().regex(/^\d{4}-\d{2}$/),
      amount: z.number().int().min(1),
      method: z.enum(['zelle', 'check']),
      reference: z.string().trim().min(2).max(120),
      note: z.string().trim().max(500).optional(),
      paidAt: z.coerce.date().optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    sendCreated(res, await assetPartnerPayoutService.record(req.principal!.userId, req.body));
  }),
);

/** Undo a payout recorded by mistake. */
router.delete(
  '/asset-partner-payouts/:payoutId',
  authorize('host:manage'),
  asyncHandler(async (req, res) => {
    await assetPartnerPayoutService.remove(req.params.payoutId);
    sendSuccess(res, { removed: true });
  }),
);

router.get(
  '/asset-partners/:id/intakes',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    const partner = await assetPartnerService.getById(req.params.id);
    sendSuccess(res, await assetPartnerIntakeService.list(partner._id));
  }),
);

router.get(
  '/asset-partners/:id/intakes/draft',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    const partner = await assetPartnerService.getById(req.params.id);
    sendSuccess(res, await assetPartnerIntakeService.draftFor(partner._id, req.query.applicationId ? String(req.query.applicationId) : undefined));
  }),
);

/** CrossCubes records and signs the Exhibit A intake report; the partner is asked to review it. */
router.post(
  '/asset-partners/:id/intakes',
  authorize('host:manage'),
  validate({ body: z.object({
    applicationId: z.string().optional(),
    vehicleId: z.string().optional(),
    vehicle: z.object({
      year: z.string().trim().regex(/^\d{4}$/), make: z.string().trim().min(1).max(60), model: z.string().trim().min(1).max(60),
      trim: z.string().trim().max(60).optional(), color: z.string().trim().max(40).optional(),
      vin: z.string().trim().length(17), plate: z.string().trim().min(2).max(20),
    }),
    odometer: z.number().int().min(0).max(1_000_000),
    estimatedMarketValue: z.string().trim().max(40).optional(),
    listingUrl: z.string().trim().url().max(300).optional(),
    intakeDate: z.coerce.date(),
    location: z.string().trim().min(3).max(200),
    fuelLevel: z.enum(['full', 'three_quarters', 'half', 'quarter']),
    preExistingDamage: z.string().trim().min(1).max(2000),
    conditionNotes: z.string().trim().max(2000).optional(),
    photos: z.array(z.object({ url: z.string().url(), key: z.string().optional(), label: z.string().max(40).optional() })).max(40).optional(),
    signedName: z.string().trim().min(2).max(120),
    signedTitle: z.string().trim().min(2).max(120),
  }) }),
  asyncHandler(async (req, res) => {
    sendCreated(res, await assetPartnerIntakeService.create(req.params.id, req.principal!.userId, req.body));
  }),
);

router.get(
  '/asset-partners/:id/intakes/:intakeId/pdf',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    const { pdf, filename } = await assetPartnerIntakeService.pdf(req.params.id, req.params.intakeId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  }),
);

/** Small counts for the panel's sidebar badges; cheap enough to poll every minute. */
router.get(
  '/attention',
  authorize('admin:read'),
  asyncHandler(async (_req, res) => {
    const [applications, partnerDocuments, returns, offersToResend] = await Promise.all([
      AssetPartnerApplicationModel.countDocuments({ status: { $in: ['submitted', 'under_review'] } }),
      DocumentModel.countDocuments({ category: { $in: PARTNER_DOCS.map((d) => d.category) }, 'verification.status': 'pending', deletedAt: null }),
      assetPartnerExitService.attentionCounts(),
      AssetPartnerModel.countDocuments({ 'agreementOffer.reissueRequestedAt': { $exists: true }, 'agreement.signedAt': { $exists: false }, status: { $ne: 'exited' } }),
    ]);
    res.set('Cache-Control', 'no-store');
    sendSuccess(res, { applications, partnerDocuments, ...returns, offersToResend });
  }),
);

const periodQuery = z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).optional() });

router.get(
  '/asset-management/overview',
  authorize('admin:read'),
  validate({ query: periodQuery }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerPortfolioService.overview(req.query.period ? String(req.query.period) : undefined));
  }),
);

/** Every partner car with its owner, price, fee and the month's money each side. */
router.get(
  '/asset-management/cars',
  authorize('admin:read'),
  validate({ query: periodQuery }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerPortfolioService.cars(req.query.period ? String(req.query.period) : undefined));
  }),
);

router.get(
  '/asset-management/unassigned-cars',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerPortfolioService.unassigned(req.principal!.userId));
  }),
);

router.post(
  '/asset-management/cars/:vehicleId/assign',
  authorize('host:manage'),
  validate({ body: z.object({ partnerId: z.string().min(1) }) }),
  asyncHandler(async (req, res) => {
    await assetPartnerCarService.assign(req.principal!.userId, req.params.vehicleId, req.body.partnerId);
    sendSuccess(res, { assigned: true });
  }),
);

const operator = (req: Request) => ({ userId: req.principal!.userId, roles: req.principal!.roles ?? [], ip: req.ip, userAgent: req.get('user-agent') });

/** Ops adds one or many of a partner's cars to the fleet by VIN. */
router.post(
  '/asset-partners/:id/cars',
  authorize('host:manage'),
  validate({
    body: z.object({
      address: z.string().trim().max(300).optional(),
      rows: z.array(z.object({ vin: z.string().trim().min(1).max(20), plate: z.string().trim().max(20).optional() })).min(1).max(MAX_CARS_PER_BATCH),
    }),
  }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerCarService.addCars(operator(req), req.params.id, req.body));
  }),
);

/** Undo a car put on the wrong partner, before it has any booking with them. */
router.post(
  '/asset-management/cars/:vehicleId/unlink',
  authorize('host:manage'),
  validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }),
  asyncHandler(async (req, res) => {
    await assetPartnerCarService.unlink(operator(req), req.params.vehicleId, req.body.reason);
    sendSuccess(res, { unlinked: true });
  }),
);

/** The car goes back to its owner. */
router.post(
  '/asset-management/cars/:vehicleId/end',
  authorize('host:manage'),
  asyncHandler(async (req, res) => {
    await assetPartnerCarService.end(req.principal!.userId, req.params.vehicleId);
    sendSuccess(res, { ended: true });
  }),
);

router.get(
  '/asset-partner-repairs',
  authorize('admin:read'),
  validate({ query: z.object({ approval: z.enum(['not_required', 'pending', 'approved', 'declined']).optional() }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerMaintenanceService.listAll({ approval: req.query.approval as 'pending' | undefined }));
  }),
);

/** The partner's ID check, with whether the name on the ID matches the application. */
router.get(
  '/asset-partners/:id/identity',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    const partner = await assetPartnerService.getById(req.params.id);
    const [identity, stage] = await Promise.all([assetPartnerProfileService.identity(partner), assetPartnerService.portalStage(partner)]);
    sendSuccess(res, { identity, offer: assetPartnerOfferService.state(partner), stage, profile: publicProfile(partner.profile), lastSeenAt: partner.lastSeenAt, payoutHold: partner.payoutHold ?? null });
  }),
);

/** Staff checked the ID in person because the automatic check couldn't be used. */
router.post(
  '/asset-partners/:id/identity/confirm',
  authorize('host:manage'),
  validate({ body: z.object({ reason: z.string().trim().min(10).max(500) }) }),
  asyncHandler(async (req, res) => {
    await assetPartnerProfileService.overrideIdentity(req.params.id, req.principal!.userId, req.body.reason);
    sendSuccess(res, { confirmed: true });
  }),
);

router.get(
  '/asset-partner-fee/default',
  authorize('admin:read'),
  asyncHandler(async (_req, res) => {
    sendSuccess(res, await assetPartnerFeeService.settings());
  }),
);

/** Change or waive (0) the partner's fee before they pay and sign. */
router.patch(
  '/asset-partners/:id/joining-fee',
  authorize('host:manage'),
  validate({ body: z.object({ amountCents: z.number().int().min(0).max(500_000) }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerFeeService.setAmount(req.params.id, req.body.amountCents, req.principal!.userId));
  }),
);

router.post(
  '/asset-partners/:id/joining-fee/refund',
  authorize('host:manage'),
  validate({ body: z.object({ reason: z.string().trim().min(3).max(300) }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerFeeService.refund(req.params.id, req.principal!.userId, req.body.reason));
  }),
);

/** Send the offer to sign again with a fresh window. */
router.post(
  '/asset-partners/:id/agreement-offer',
  authorize('host:manage'),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerOfferService.reissue(req.params.id, req.principal!.userId));
  }),
);

router.post(
  '/asset-partners/:id/payout-hold/release',
  authorize('host:manage'),
  validate({ body: z.object({ payableTo: z.string().trim().max(120).optional(), mailingAddress: z.string().trim().max(300).optional() }) }),
  asyncHandler(async (req, res) => {
    const payee = req.body.payableTo || req.body.mailingAddress ? { payableTo: req.body.payableTo ?? '', mailingAddress: req.body.mailingAddress ?? '' } : undefined;
    await assetPartnerExitService.releaseHold(req.params.id, req.principal!.userId, payee);
    sendSuccess(res, { released: true });
  }),
);

const contactBody = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(7).max(30),
  relation: z.string().trim().max(60).default(''),
  email: z.string().trim().max(160).optional().or(z.literal('')),
});

/** Start a return: the partner asked by phone, can't be reached, or passed away. */
router.post(
  '/asset-partners/:id/exits',
  authorize('host:manage'),
  validate({
    body: z.object({
      reason: z.enum(['partner_request', 'unresponsive', 'deceased']),
      vehicleIds: z.array(z.string().min(1)).max(20).optional(),
      note: z.string().trim().max(1000).optional(),
      reportedBy: contactBody.optional(),
      preferredDate: z.coerce.date().optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    sendCreated(res, await assetPartnerExitService.open(req.principal!.userId, req.params.id, req.body));
  }),
);

router.get(
  '/asset-partner-exits',
  authorize('admin:read'),
  validate({
    query: z.object({
      status: z.enum(['open', 'requested', 'notice', 'scheduled', 'in_progress', 'submitted', 'completed', 'cancelled']).optional(),
      reason: z.enum(['partner_request', 'unresponsive', 'deceased']).optional(),
      limit: z.coerce.number().int().min(1).max(50).optional(),
      skip: z.coerce.number().int().min(0).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const result = await assetPartnerExitService.list(req.query as never);
    sendSuccess(res, result.items, 200, { total: result.total });
  }),
);

router.get(
  '/asset-partner-exits/watch-list',
  authorize('admin:read'),
  asyncHandler(async (_req, res) => {
    sendSuccess(res, await assetPartnerExitService.watchList());
  }),
);

/** Captains on the team who can be sent to do a return. */
router.get(
  '/asset-partner-exits/runners',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    const host = await hostService.getByUserId(req.principal!.userId);
    const staff = host ? await HostStaffModel.find({ hostId: host._id, status: 'active', userId: { $exists: true } }).select('_id name email').sort({ name: 1 }).limit(100).lean() : [];
    sendSuccess(res, staff);
  }),
);

router.get(
  '/asset-partner-exits/:id',
  authorize('admin:read'),
  asyncHandler(async (req, res) => {
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.post(
  '/asset-partner-exits/:id/attempts',
  authorize('host:manage'),
  validate({
    body: z.object({
      channel: z.enum(['call', 'text', 'email', 'letter', 'visit']),
      to: z.enum(['partner', 'emergency_contact', 'representative']),
      outcome: z.enum(['no_answer', 'left_message', 'reached', 'bounced', 'wrong_number']),
      note: z.string().trim().max(500).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.logAttempt(req.params.id, req.principal!.userId, req.body);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.put(
  '/asset-partner-exits/:id/estate-contact',
  authorize('host:manage'),
  validate({ body: contactBody }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.setEstateContact(req.params.id, req.principal!.userId, req.body);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.post(
  '/asset-partner-exits/:id/estate-documents',
  authorize('host:manage'),
  validate({ body: z.object({ kind: z.enum(['death_certificate', 'authority', 'other']), key: z.string().min(5).max(512) }) }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.addEstateDocument(req.params.id, req.principal!.userId, req.body);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.post(
  '/asset-partner-exits/:id/estate-documents/:index/verify',
  authorize('host:manage'),
  validate({ params: z.object({ id: z.string(), index: z.coerce.number().int().min(0).max(20) }) }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.verifyEstateDocument(req.params.id, req.principal!.userId, Number(req.params.index));
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.get(
  '/asset-partner-exits/:id/estate-documents/:index/view',
  authorize('admin:read'),
  validate({ params: z.object({ id: z.string(), index: z.coerce.number().int().min(0).max(20) }) }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, { url: await assetPartnerExitService.estateDocumentUrl(req.params.id, Number(req.params.index)) });
  }),
);

router.post(
  '/asset-partner-exits/:id/schedule',
  authorize('host:manage'),
  validate({ body: z.object({ scheduledFor: z.coerce.date(), runnerStaffId: z.string().optional() }) }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.schedule(req.params.id, req.principal!.userId, req.body);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.post(
  '/asset-partner-exits/:id/cancel',
  authorize('host:manage'),
  validate({ body: z.object({ reason: z.string().trim().min(5).max(500) }) }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.cancelByOps(req.params.id, req.principal!.userId, req.body.reason);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

/** Operations can do the checklist themselves when no runner is sent. */
router.post(
  '/asset-partner-exits/:id/start',
  authorize('host:manage'),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.start(req.params.id, req.principal!.userId, true);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.patch(
  '/asset-partner-exits/:id/cars/:vehicleId',
  authorize('host:manage'),
  validate({ body: exitCarPatchSchema }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.updateCar(req.params.id, req.principal!.userId, req.params.vehicleId, req.body, true);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.post(
  '/asset-partner-exits/:id/submit',
  authorize('host:manage'),
  validate({ body: exitSubmitSchema }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.submit(req.params.id, req.principal!.userId, req.body, true);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.post(
  '/asset-partner-exits/:id/send-back',
  authorize('host:manage'),
  validate({ body: z.object({ reason: z.string().trim().min(5).max(500) }) }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.sendBack(req.params.id, req.principal!.userId, req.body.reason);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

router.post(
  '/asset-partner-exits/:id/approve',
  authorize('host:manage'),
  validate({ body: z.object({ note: z.string().trim().max(500).optional() }) }),
  asyncHandler(async (req, res) => {
    await assetPartnerExitService.approve(req.params.id, req.principal!.userId, req.body.note);
    sendSuccess(res, await assetPartnerExitService.detail(req.params.id, req.principal!.userId));
  }),
);

export const assetPartnerIocRoutes = router;

import { eventBus } from '../shared/events/event-bus';
import { EVENTS } from '../core/events/event-names';
import { notificationService } from '../modules/notifications/application/notification.service';
import { payoutService } from '../modules/payouts/application/payout.service';
import { hostService } from '../modules/hosts/application/host.service';
import { realtimeEmitter, RT } from '../realtime/emitter';
import { rewardsService } from '../modules/rewards/application/rewards.service';
import { referralService } from '../modules/referral/application/referral.service';
import { bookingService } from '../modules/bookings/application/booking.service';
import { vehicleService, syncDailyMileage } from '../modules/vehicles/application/vehicle.service';
import { favoritesService } from '../modules/favorites/application/favorites.service';
import { savedSearchService } from '../modules/saved-search/application/saved-search.service';
import { messageService } from '../modules/messaging/application/message.service';
import { vehicleLifecycleService } from '../modules/vehicles/application/vehicle-lifecycle.service';
import { TripModel } from '../modules/trips/infrastructure/trip.model';
import { logger } from '../infrastructure/logging/logger';
import { userRepository } from '../modules/users/infrastructure/user.repository';
import { platformConfigService } from '../modules/platform-config/application/platform-config.service';
import { ROLES } from '../shared/constants/rbac';
import { timezoneForState } from '../shared/utils/us-timezone';
import { config } from '../config';
import { wheelbaseInsuranceService } from '../modules/insurance/application/wheelbase-insurance.service';
import { HubModel } from '../modules/hubs/infrastructure/hub.model';
import { VehicleModel } from '../modules/vehicles/infrastructure/vehicle.model';
import { cancellationNotice } from '../modules/bookings/domain/refund-notice';
import type { RefundExplanation } from '../modules/bookings/domain/cancellation-policy';

/** Best-effort system note into a booking conversation; never breaks the flow. */
async function postSystemNote(bookingId: string, body: string): Promise<void> {
  try {
    await messageService.system(bookingId, body);
  } catch (err) {
    logger.warn({ err, bookingId }, 'system chat note failed');
  }
}

const fmtDay = (d: Date | string) =>
  new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Minor units → a properly formatted amount for message copy ("$28.39"). */
const formatAmount = (minorUnits: number, currency = 'USD'): string =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(minorUnits / 100);

type Fact = { label: string; value: string };

const fmtWhen = (d: Date, timeZone: string) =>
  new Date(d).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone, timeZoneName: 'short' });

/** The car's local zone, which is where pickup happens. */
async function tripTimeZone(vehicleId: string): Promise<string> {
  const v = await vehicleService.getById(vehicleId).catch(() => null);
  return timezoneForState(v?.location?.state) ?? 'UTC';
}

/** The trip at a glance for an email: car, times in the car's local zone, place and money. */
async function tripFacts(bookingId: string, side: 'guest' | 'host'): Promise<Fact[] | undefined> {
  try {
    const b = await bookingService.getDoc(bookingId);
    const v = await vehicleService.getById(b.vehicleId);
    const timeZone = timezoneForState(v.location?.state) ?? 'UTC';
    const when = (d: Date) => fmtWhen(d, timeZone);
    const money = side === 'guest' ? b.priceBreakdown.total : b.priceBreakdown.hostEarnings;
    return [
      { label: 'Booking', value: b.code },
      { label: 'Car', value: `${v.make} ${v.model} ${v.year}` },
      { label: 'Pickup', value: when(b.period.start) },
      { label: 'Return', value: when(b.period.end) },
      { label: b.delivery ? 'Delivery to' : 'Pickup at', value: b.delivery?.address || v.location?.address || 'Shown on your booking' },
      { label: side === 'guest' ? 'Total' : 'You earn', value: formatAmount(money.amount, money.currency ?? b.priceBreakdown.currency) },
    ];
  } catch (err) {
    logger.warn({ err, bookingId }, 'trip details for email failed');
    return undefined;
  }
}

/** A site path as a full link, for message text read outside the app. */
const webLink = (path: string) => (path.startsWith('http') ? path : `${config.notifications.webUrl || config.app.publicUrl}${path.startsWith('/') ? '' : '/'}${path}`);

const hoursText = (h: number) => (h > 0 && h % 24 === 0 ? `${h / 24} day${h === 24 ? '' : 's'}` : `${h} hours`);

/** The rental terms that apply to one booking, from live settings, for the email's "Important terms" box. */
async function bookingTerms(bookingId: string): Promise<string[] | undefined> {
  try {
    const [b, cfg] = await Promise.all([bookingService.getDoc(bookingId), platformConfigService.get()]);
    const rule = cfg.cancellation[b.cancellationPolicy];
    const partial = rule.partialBps > 0
      ? `after that the service fee is non-refundable and ${Math.round(rule.partialBps / 100)}% of the rest is refunded`
      : 'it is non-refundable after that';
    const terms = [
      'By booking you agreed to the privacy policy and all other terms and conditions of CatoDrive, Inc. (trading as CrossCubes), and to receive communication via email, phone, etc. as and when required during the rental period or until any billing/incident issues are resolved.',
      `Cancellation: full refund if you cancel at least ${hoursText(rule.fullBeforeHours)} before pickup; ${partial}.`,
    ];
    if (cfg.deposit.enabled) {
      terms.push(`A refundable security deposit hold is placed on your card before pickup${cfg.deposit.requiredAtHandover ? ' and is required to start the trip' : ''}. It is released after the trip once the car is checked.`);
    }
    terms.push(
      'Only the verified driver on this booking may drive. Bring the driver’s licence you verified.',
      `Shortly before pickup your host sees the photo from your ID check, to confirm it is you at the car. If they cannot, the trip is held until our team confirms your identity.`,
      'The vehicle is tracked for safety and recovery, as set out in the terms and conditions.',
      'Return the car on time and in the condition you received it. Late returns, tolls, tickets, fuel and damage are charged as set out in the terms and conditions, including toll and ticket notices that arrive after your trip.',
    );
    return terms;
  } catch (err) {
    logger.warn({ err, bookingId }, 'booking terms for email failed');
    return undefined;
  }
}

/**
 * Cross-module reactions wired in one place (each module's "manifest" of
 * subscriptions). Publishers never know who listens; this is the seam that
 * becomes a message broker when modules split into services.
 */
export function registerEventSubscribers(): void {
  const notifyHost = async (
    hostId: string,
    templateKey: string,
    title: string,
    body: string,
    data: Record<string, unknown>,
    priority: 'critical' | 'high' | 'normal' | 'low' = 'normal',
    deepLink?: string,
    facts?: Fact[],
  ) => {
    try {
      const host = await hostService.getById(hostId);
      await notificationService.send({ userId: host.userId, templateKey, title, body, data, priority, deepLink, facts });
    } catch (err) {
      logger.warn({ err, hostId }, 'notify host failed');
    }
  };

  // Ops needs to hear about anything the platform itself must act on.
  const notifyStaff = async (
    templateKey: string,
    title: string,
    body: string,
    data: Record<string, unknown>,
    priority: 'critical' | 'high' = 'high',
  ) => {
    try {
      const staff = await userRepository.findByAnyRole([ROLES.SUPPORT, ROLES.OPS, ROLES.SUPER_ADMIN]);
      await Promise.all(
        staff.map((u) =>
          notificationService.send({ userId: u._id, templateKey, title, body, data, priority }),
        ),
      );
    } catch (err) {
      logger.warn({ err, templateKey }, 'notify staff failed');
    }
  };

  // The host is at the car and the deposit is missing: tell the guest exactly how to fix it, right now.
  eventBus.subscribe(EVENTS.DEPOSIT_MISSING, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; amount: { amount: number } };
    await notificationService.send({
      userId: p.guestId,
      priority: 'critical',
      deepLink: `/bookings/${p.bookingId}`,
      templateKey: 'deposit.missing',
      title: 'Place your security deposit to start the trip',
      body: `Your host is ready. Open your booking and place the $${(p.amount.amount / 100).toFixed(0)} deposit hold with a card, Apple Pay or Google Pay. It is released after your trip.`,
      data: { bookingId: p.bookingId },
    }).catch((err) => logger.warn({ err, bookingId: p.bookingId }, 'deposit reminder failed'));
  });

  eventBus.subscribe(EVENTS.OPS_REQUEST_FAILED, async (e) => {
    const p = e.payload as { code?: string; message?: string; path?: string; method?: string; area?: string; status?: number };
    await notifyStaff(
      'ops.request_failed',
      `Server error on ${p.area ?? 'the site'}: ${p.code}`,
      `${p.method} ${p.path} returned ${p.status}: ${p.message ?? ''}`.slice(0, 300),
      { code: p.code, path: p.path, area: p.area, link: '/failures' },
      'critical',
    );
  });

  eventBus.subscribe(EVENTS.BOOKING_CREATED, async (e) => {
    const p = e.payload as {
      bookingId: string;
      guestId: string;
      hostId: string;
      instantBook: boolean;
      status: string;
    };

    /*
     * What the guest is told must match what the booking actually is.
     *
     * This branched on `instantBook` — a property of the listing, not of the
     * booking — so a trip left at pending_verification with a card that never
     * cleared still told the guest "Your booking is confirmed!". A guest who
     * believes that shows up at an airport for a car nobody is bringing.
     *
     * A genuinely paid booking is announced by BOOKING_CONFIRMED, which fires
     * immediately after this one. Saying it here too would be both duplicated
     * and, whenever the money had not moved, false — so this stays quiet.
     */
    const GUEST_MESSAGE: Record<string, { title: string; body: string }> = {
      pending_approval: { title: 'Booking requested', body: 'Waiting for host approval.' },
      pending_payment: {
        title: 'Payment not completed',
        body: 'Your trip is being held but is not confirmed yet. Finish payment to confirm it.',
      },
      pending_verification: {
        title: 'Verification needed',
        body: 'Your trip is being held. Finish your identity checks to confirm it.',
      },
    };
    const message = GUEST_MESSAGE[p.status];
    if (message) {
      await notificationService.send({
        userId: p.guestId,
        priority: 'high',
        deepLink: `/bookings/${p.bookingId}`,
        templateKey: 'booking.created',
        title: message.title,
        body: message.body,
        data: { bookingId: p.bookingId },
        terms: await bookingTerms(p.bookingId),
      });
    }
    if (!p.instantBook) {
      // Critical: this is the message whose absence silently expires bookings.
      // It has to leave the app — push, SMS and email.
      await notifyHost(
        p.hostId,
        'booking.request',
        'New booking request',
        'A guest wants to book your car. You have 24 hours to respond.',
        { bookingId: p.bookingId },
        'critical',
        `/host/trips?booking=${p.bookingId}`,
        await tripFacts(p.bookingId, 'host'),
      );
    }
  });

  eventBus.subscribe(EVENTS.USER_REGISTERED, async (e) => {
    const p = e.payload as { userId: string; email?: string; firstName?: string; audience?: 'guest' | 'asset_partner' | 'host' };
    const hi = `Welcome to CrossCubes${p.firstName ? `, ${p.firstName}` : ''}`;
    // Someone who came to put their car with us is told how to do that, not how to book one.
    if (p.audience === 'asset_partner') {
      await notificationService.send({
        userId: p.userId,
        priority: 'high',
        deepLink: '/asset-partners/dashboard',
        actionLabel: 'Add your car',
        templateKey: 'account.asset_partner_welcome',
        title: hi,
        body: 'Thanks for joining as a CrossCubes Asset Partner. Next, tell us about your car. It takes about ten minutes, and you can save and finish later. We review it and get back to you by email.',
        data: { userId: p.userId },
      });
      return;
    }
    if (p.audience === 'host') {
      await notificationService.send({
        userId: p.userId,
        priority: 'high',
        deepLink: '/host',
        actionLabel: 'List your car',
        templateKey: 'account.welcome_host',
        title: hi,
        body: 'Your host account is ready. List your car with photos and prices, and we review it before it goes live.',
        data: { userId: p.userId },
      });
      return;
    }
    // High priority (not the 'normal' default) is what puts this on email —
    // 'normal' only reaches push/in-app, and a welcome email that never
    // arrives is the first impression of the whole product.
    await notificationService.send({
      userId: p.userId,
      priority: 'high',
      deepLink: '/search',
      actionLabel: 'Start exploring',
      templateKey: 'account.welcome',
      title: `Welcome to CrossCubes${p.firstName ? `, ${p.firstName}` : ''}`,
      body: 'Your account is ready. Browse verified cars near you and book your first trip in minutes.',
      data: { userId: p.userId },
    });
  });

  eventBus.subscribe(EVENTS.BOOKING_CONFIRMED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string; instant?: boolean };
    // A host who approved a request already knows; an Instant Book arrives unannounced.
    if (p.instant) {
      await notifyHost(p.hostId, 'booking.confirmed', 'New booking', 'A guest booked your car instantly. It’s confirmed and on your calendar.', { bookingId: p.bookingId }, 'high', `/host/trips?booking=${p.bookingId}`, await tripFacts(p.bookingId, 'host'));
      realtimeEmitter.toBooking(p.bookingId, RT.BOOKING_UPDATE, { bookingId: p.bookingId, status: 'paid' });
    }
    await notificationService.send({
      userId: p.guestId,
      priority: 'critical',
      deepLink: `/bookings/${p.bookingId}`,
      templateKey: 'booking.confirmed',
      title: 'Booking confirmed',
      body: 'Your trip is booked. Your trip details are below, and your booking page has everything for pickup.',
      actionLabel: 'View booking',
      data: { bookingId: p.bookingId },
      facts: await tripFacts(p.bookingId, 'guest'),
      terms: await bookingTerms(p.bookingId),
    });
    // Live push to any connected devices of the guest.
    realtimeEmitter.toUser(p.guestId, RT.BOOKING_UPDATE, { bookingId: p.bookingId, status: 'paid' });
    realtimeEmitter.toBooking(p.bookingId, RT.BOOKING_UPDATE, { bookingId: p.bookingId, status: 'paid' });
  });

  /*
   * A request that ends in "no" must say so.
   *
   * Declines and lapsed requests both quietly void the guest's authorisation
   * and release the dates — but neither told the guest anything, so their
   * screen kept showing "waiting for the host" while nothing was coming. Both
   * are critical: the guest has to know they need to book something else, and
   * that they have not been charged.
   *
   * The deep link goes to search rather than the dead booking — at the moment
   * someone learns their trip fell through, the useful next screen is other
   * cars for the same dates, not the request that failed.
   */
  eventBus.subscribe(EVENTS.BOOKING_DECLINED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string };
    await notificationService.send({
      userId: p.guestId,
      priority: 'critical',
      deepLink: '/search',
      templateKey: 'booking.declined',
      title: 'Your request wasn’t accepted',
      body: 'The host couldn’t take this trip. You haven’t been charged — here are other cars for your dates.',
      data: { bookingId: p.bookingId },
    });
    realtimeEmitter.toUser(p.guestId, RT.BOOKING_UPDATE, { bookingId: p.bookingId, status: 'declined' });
    realtimeEmitter.toBooking(p.bookingId, RT.BOOKING_UPDATE, { bookingId: p.bookingId, status: 'declined' });
  });

  eventBus.subscribe(EVENTS.BOOKING_EXPIRED, async (e) => {
    const p = e.payload as { bookingId: string; guestId?: string; hostId?: string; reason?: string; feeCents?: number };
    if (!p.guestId) return; // older payloads carried only the id

    const verification = p.reason === 'verification';
    await notificationService.send({
      userId: p.guestId,
      priority: 'critical',
      deepLink: verification ? '/account/verify-identity' : '/search',
      templateKey: 'booking.expired',
      title: verification ? 'Your booking expired — verification incomplete' : 'Your request expired',
      body: verification
        ? p.feeCents
          ? `We couldn’t confirm your identity in time, so the dates were released. A $${(p.feeCents / 100).toFixed(2)} fee was kept from your card hold and the rest was released — finish verifying and book again.`
          : 'We couldn’t confirm your identity in time, so the dates were released. You haven’t been charged — finish verifying and book again.'
        : 'The host didn’t respond in time, so we released your request. You haven’t been charged — here are other cars for your dates.',
      data: { bookingId: p.bookingId },
    });
    realtimeEmitter.toUser(p.guestId, RT.BOOKING_UPDATE, { bookingId: p.bookingId, status: 'expired' });

    // A missed request is a host problem too — an unanswered booking is lost
    // income and counts against their responsiveness.
    if (p.hostId && !verification) {
      await notifyHost(
        p.hostId,
        'booking.expired',
        'You missed a booking request',
        'A request expired before you answered. Responding faster keeps your listing competitive.',
        { bookingId: p.bookingId },
      );
    }
  });

  // Realtime trip status pushes.
  eventBus.subscribe(EVENTS.TRIP_STARTED, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string };
    realtimeEmitter.toBooking(p.bookingId, RT.TRIP_STATUS, { tripId: p.tripId, status: 'active' });
  });
  eventBus.subscribe(EVENTS.TRIP_COMPLETED, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string };
    realtimeEmitter.toBooking(p.bookingId, RT.TRIP_STATUS, { tripId: p.tripId, status: 'completed' });
  });

  // Chat: notify (and live-push) the recipient when a message arrives.
  eventBus.subscribe(EVENTS.CHAT_MESSAGE_SENT, async (e) => {
    const p = e.payload as { bookingId: string; recipientUserId: string; preview: string; senderId: string };
    if (!p.recipientUserId) return;
    await notificationService.send({
      userId: p.recipientUserId,
      templateKey: 'chat.message',
      title: 'New message',
      body: p.preview || 'You have a new message',
      data: { bookingId: p.bookingId },
    });
    realtimeEmitter.toUser(p.recipientUserId, RT.NOTIFICATION, {
      kind: 'chat',
      bookingId: p.bookingId,
    });
  });

  // Pre-booking inquiry: notify the recipient (guest or host) of a new question.
  eventBus.subscribe(EVENTS.INQUIRY_MESSAGE_SENT, async (e) => {
    const p = e.payload as { vehicleId: string; guestId: string; recipientUserId: string; preview: string };
    if (!p.recipientUserId) return;
    await notificationService.send({
      userId: p.recipientUserId,
      templateKey: 'inquiry.message',
      title: 'New question',
      body: p.preview || 'You have a new message',
      data: { vehicleId: p.vehicleId, guestId: p.guestId },
    });
  });

  // Trip reminder (from the scheduled job).
  eventBus.subscribe(EVENTS.BOOKING_REMINDER, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; kind?: string; deadline?: string | Date };
    if (p.kind === 'verification') {
      const booking = p.deadline ? await bookingService.getDoc(p.bookingId).catch(() => null) : null;
      const by = p.deadline
        ? fmtWhen(new Date(p.deadline), booking ? await tripTimeZone(booking.vehicleId) : 'UTC')
        : 'shortly before pickup';
      await notificationService.send({
        userId: p.guestId,
        priority: 'critical',
        deepLink: '/account/verify-identity',
        templateKey: 'booking.verification_reminder',
        title: 'Verify your licence to keep your trip',
        body: `Finish your identity check by ${by} or the booking will be released. You haven’t been charged.`,
        data: { bookingId: p.bookingId },
      });
      return;
    }
    await notificationService.send({
      userId: p.guestId,
      priority: 'critical',
      deepLink: `/bookings/${p.bookingId}`,
      templateKey: 'booking.reminder',
      title: 'Your trip is coming up',
      body: 'Your CrossCubes trip starts within 24 hours. Bring your driver’s licence, and place your security deposit from your booking page before pickup if you haven’t yet.',
      actionLabel: 'View booking',
      data: { bookingId: p.bookingId },
      facts: await tripFacts(p.bookingId, 'guest'),
      terms: await bookingTerms(p.bookingId),
    });
    // The host has to have the car ready, so they get the same heads-up.
    try {
      const booking = await bookingService.getDoc(p.bookingId);
      await notifyHost(booking.hostId, 'booking.reminder', 'Trip coming up', 'A guest picks up your car within 24 hours. Make sure it’s clean, fuelled and ready.', { bookingId: p.bookingId }, 'high', `/host/trips?booking=${p.bookingId}`, await tripFacts(p.bookingId, 'host'));
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'host trip reminder failed');
    }
  });

  // A card that authorized fine at booking time can still fail minutes later
  // (bank decline, 3DS abandoned). Unhandled, the guest never learns their
  // trip isn't actually paid for until they're standing at the car.
  eventBus.subscribe(EVENTS.PAYMENT_FAILED, async (e) => {
    const p = e.payload as { bookingId: string; reason?: string; retryable?: boolean };
    let released = false;
    try {
      released = await bookingService.failForPayment(p.bookingId, p.reason, { retryable: p.retryable });
    } catch (err) {
      logger.error({ err, bookingId: p.bookingId }, 'payment.failed cleanup failed — booking may still hold dates');
    }
    try {
      const booking = await bookingService.getDoc(p.bookingId);
      // A decline that arrives after another card already paid (or after a cancel) is old news.
      if (!released && !['pending_payment', 'pending_verification', 'pending_approval', 'confirmed'].includes(booking.status)) return;
      await notificationService.send({
        userId: booking.guestId,
        priority: 'critical',
        deepLink: `/bookings/${p.bookingId}`,
        templateKey: 'payment.failed',
        title: released ? 'Your booking was cancelled' : 'Payment didn’t go through',
        body: released
          ? `Your card was declined${p.reason ? ` (${p.reason})` : ''}, so this booking was released. You can book again with another card.`
          : p.reason
            ? `Your card was declined: ${p.reason}. Your booking is still held — open it and pay with another card or method to keep this trip.`
            : 'Your card was declined. Your booking is still held — open it and pay with another card or method to keep this trip.',
        data: { bookingId: p.bookingId },
      });
      if (released) {
        await notifyHost(
          booking.hostId,
          'booking.cancelled',
          'A booking was released',
          'A guest’s payment failed after checkout, so their booking was cancelled and your dates are open again.',
          { bookingId: p.bookingId },
          'high',
        );
      }
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'payment.failed notification failed');
    }
  });

  // A chargeback is money already gone. The guest doesn't need telling —
  // this reaches ops via support, since it's the one payment event with no
  // per-user "you're fine" message that makes sense to send.
  eventBus.subscribe(EVENTS.PAYMENT_DISPUTED, async (e) => {
    const p = e.payload as { bookingId: string };
    try {
      const booking = await bookingService.getDoc(p.bookingId);
      const held = await payoutService.holdForBooking(p.bookingId, 'Chargeback opened');
      await notifyHost(
        booking.hostId,
        'payment.disputed',
        'A charge on your trip is under dispute',
        'The guest’s bank has opened a dispute on this trip’s charge. Your payout for it is on hold until the bank decides.',
        { bookingId: p.bookingId },
        'high',
        `/host/trips?booking=${p.bookingId}`,
      );
      await notifyStaff(
        'payment.disputed',
        'Chargeback opened',
        held
          ? `Booking ${booking.code}: payout placed on hold. Submit evidence in Stripe.`
          : `Booking ${booking.code}: the host was ALREADY PAID for this trip. Submit evidence in Stripe and arrange recovery.`,
        { bookingId: p.bookingId },
        'critical',
      );
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'payment.disputed handling failed');
    }
  });

  // A refund made in the Stripe dashboard bypassed our policy: the host payout is held, ops reviews.
  eventBus.subscribe(EVENTS.PAYMENT_REFUNDED_EXTERNALLY, async (e) => {
    const p = e.payload as { bookingId: string; amount: number; currency: string; payoutHeld: boolean };
    await notifyStaff(
      'payment.refunded_externally',
      'Refund issued from the Stripe dashboard',
      `Booking ${p.bookingId}: ${formatAmount(p.amount, p.currency)} was refunded outside the platform. ${p.payoutHeld ? 'The host payout is on hold.' : 'The host payout had already gone out — arrange recovery.'}`,
      { bookingId: p.bookingId },
      'critical',
    );
  });

  // A top-up chargeback is platform cash gone: the wallet was debited, ops decides the rest.
  eventBus.subscribe(EVENTS.WALLET_TOPUP_DISPUTED, async (e) => {
    const p = e.payload as { userId: string; disputeId: string; amount: number; debited: number; shortfall: number; currency: string };
    await notifyStaff(
      'wallet.topup_disputed',
      'Wallet top-up chargeback',
      `User ${p.userId}: ${formatAmount(p.amount, p.currency)} pulled back (dispute ${p.disputeId}). Wallet debited ${formatAmount(p.debited, p.currency)}${p.shortfall > 0 ? `, ${formatAmount(p.shortfall, p.currency)} already spent — platform loss` : ''}. Account is under review.`,
      { userId: p.userId, disputeId: p.disputeId },
      'critical',
    );
  });

  eventBus.subscribe(EVENTS.PAYMENT_DISPUTE_CLOSED, async (e) => {
    const p = e.payload as { bookingId: string; won: boolean };
    try {
      await payoutService.resolveHold(p.bookingId, p.won);
      await notifyStaff('payment.dispute_closed', p.won ? 'Chargeback won' : 'Chargeback lost', `Booking ${p.bookingId}: payout ${p.won ? 'released' : 'written off'}.`, { bookingId: p.bookingId });
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'payment.dispute_closed handling failed');
    }
  });

  // A card payment that needed the cardholder just cleared: confirm the trip.
  eventBus.subscribe(EVENTS.PAYMENT_SUCCEEDED, async (e) => {
    const p = e.payload as { bookingId: string };
    try {
      await bookingService.confirmAfterPayment(p.bookingId);
    } catch (err) {
      logger.error({ err, bookingId: p.bookingId }, 'could not confirm booking after payment');
    }
  });

  // Emergency SOS → alert the other party + support in realtime.
  eventBus.subscribe(EVENTS.TRIP_SOS, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string; byUserId: string };
    realtimeEmitter.toBooking(p.bookingId, RT.TRIP_ALERT, {
      kind: 'sos',
      tripId: p.tripId,
      at: new Date().toISOString(),
    });
    logger.warn({ tripId: p.tripId, by: p.byUserId }, '🚨 SOS raised on trip');
    try {
      const booking = await bookingService.getDoc(p.bookingId);
      await notifyStaff('trip.sos', 'SOS on an active trip', `Booking ${booking.code}: a participant pressed SOS. Contact them now.`, { bookingId: p.bookingId, tripId: p.tripId }, 'critical');
      const other = p.byUserId === booking.guestId ? null : booking.guestId;
      if (other) {
        await notificationService.send({ userId: other, priority: 'critical', deepLink: `/bookings/${p.bookingId}`, templateKey: 'trip.sos', title: 'SOS raised on your trip', body: 'An emergency alert was sent for your trip. Our team is following up.', data: { bookingId: p.bookingId } });
      } else {
        await notifyHost(booking.hostId, 'trip.sos', 'SOS raised on your car', 'Your guest pressed SOS during the trip. Our team is following up.', { bookingId: p.bookingId }, 'critical');
      }
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'sos notification failed');
    }
  });

  // The guest opened the car's papers mid-trip, most likely for a traffic stop.
  eventBus.subscribe(EVENTS.TRIP_DOCUMENTS_OPENED, async (e) => {
    const p = e.payload as { bookingId: string; hostId: string; code: string };
    await notifyHost(p.hostId, 'trip.documents.opened', 'Your guest opened the car\'s documents', `Booking ${p.code}: your guest opened the registration and insurance, likely for a traffic stop. Be reachable in case they or an officer call.`, { bookingId: p.bookingId }, 'high', `/host/trips/${p.bookingId}`);
  });

  // Papers are missing while the guest needs them: reach the host on every channel, and support as a backstop.
  eventBus.subscribe(EVENTS.TRIP_DOCUMENTS_REQUESTED, async (e) => {
    const p = e.payload as { bookingId: string; hostId: string; vehicleId: string; code: string; missing: string[] };
    const what = p.missing.map((m) => (m === 'registration' ? 'registration' : 'insurance')).join(' and ');
    await notifyHost(p.hostId, 'trip.documents.requested', 'Your guest needs the car\'s documents now', `Booking ${p.code}: your guest needs the ${what}, likely for a traffic stop. Upload them now and we will show them to the guest.`, { bookingId: p.bookingId, vehicleId: p.vehicleId }, 'critical', `/host/listings/${p.vehicleId}?open=safety`);
    await notifyStaff('trip.documents.requested', 'Guest needs vehicle documents', `Booking ${p.code}: the guest needs the ${what} and the host has not uploaded them. Help the guest if the host does not respond.`, { bookingId: p.bookingId, vehicleId: p.vehicleId }, 'high');
  });

  eventBus.subscribe(EVENTS.TRIP_DOCUMENTS_READY, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string };
    try {
      await notificationService.send({ userId: p.guestId, priority: 'critical', templateKey: 'trip.documents.ready', title: 'The car\'s documents are ready', body: 'Your host uploaded them. Open your trip and tap "Vehicle documents".', deepLink: `/bookings/${p.bookingId}?documents=1`, data: { bookingId: p.bookingId } });
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'documents ready notice failed');
    }
  });

  // The host says the person at the car is not the verified guest: the trip is blocked, staff must check now.
  eventBus.subscribe(EVENTS.GUEST_IDENTITY_MISMATCH, async (e) => {
    const p = e.payload as { bookingId: string; code: string; guestId: string; note?: string };
    await notifyStaff('trip.identity.mismatch', 'Guest identity did not match at pickup', `Booking ${p.code}: the host says the person at pickup is not the verified guest.${p.note ? ` Note: ${p.note}` : ''} The trip is blocked until you check and clear it in Admin → Bookings.`, { bookingId: p.bookingId }, 'critical');
    try {
      await notificationService.send({ userId: p.guestId, priority: 'critical', templateKey: 'trip.identity.mismatch', title: 'We need to confirm your identity', body: 'Your host could not match you with your verified photo, so the trip is on hold. Our team will contact you shortly.', deepLink: `/bookings/${p.bookingId}`, data: { bookingId: p.bookingId } });
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'identity mismatch guest notice failed');
    }
  });

  // Before the return time: return on time or extend, and what lateness costs.
  eventBus.subscribe(EVENTS.TRIP_RETURN_REMINDER, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; minutesLeft: number; graceMinutes: number; perHourCents: number; hourlyMaxHours: number };
    const left = p.minutesLeft >= 60 && p.minutesLeft % 60 === 0 ? `${p.minutesLeft / 60} hour${p.minutesLeft === 60 ? '' : 's'}` : `${p.minutesLeft} minutes`;
    try {
      await notificationService.send({
        userId: p.guestId,
        priority: p.minutesLeft <= 15 ? 'critical' : 'high',
        templateKey: 'trip.return_reminder',
        title: `Your trip ends in ${left}`,
        body: `Return the car on time, or extend your trip from the app now. After a ${p.graceMinutes}-minute grace period, a late fee of ${formatAmount(p.perHourCents, 'USD')} per started hour applies, and more if you are over ${p.hourlyMaxHours} hours late.`,
        deepLink: `/bookings/${p.bookingId}`,
        actionLabel: 'Extend or return',
        data: { bookingId: p.bookingId },
      });
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'return reminder failed');
    }
  });

  // The late car has another guest waiting: the host and staff hear now, and that guest is offered a similar car.
  eventBus.subscribe(EVENTS.NEXT_BOOKING_AT_RISK, async (e) => {
    const p = e.payload as { lateBookingId: string; lateCode: string; hostId: string; nextBookingId: string; nextCode: string; nextGuestId: string; nextStart: string; offeredCar: string | null };
    const when = new Date(p.nextStart).toISOString().replace('T', ' ').slice(0, 16);
    const offer = p.offeredCar ? ` The next guest has been offered a ${p.offeredCar} instead.` : ' No similar car was free to offer the next guest.';
    await notifyHost(p.hostId, 'booking.next_at_risk', 'Your car is late back, and booked next', `Booking ${p.lateCode} is overdue, and booking ${p.nextCode} picks the car up at ${when} UTC. Contact your guest now.${offer}`, { bookingId: p.lateBookingId, nextBookingId: p.nextBookingId }, 'critical', `/host/trips/${p.lateBookingId}`);
    await notifyStaff('booking.next_at_risk', 'Late car with a booking next', `Booking ${p.lateCode} is overdue; ${p.nextCode} starts at ${when} UTC.${offer}`, { bookingId: p.lateBookingId, nextBookingId: p.nextBookingId }, 'critical');
    if (!p.offeredCar) return;
    try {
      await notificationService.send({
        userId: p.nextGuestId,
        priority: 'critical',
        templateKey: 'booking.swap_offer',
        title: 'Your car may not be back in time',
        body: `The car you booked is running late from its previous trip. You can switch to a ${p.offeredCar} for the same dates at no extra cost, or keep your booking.`,
        deepLink: `/bookings/${p.nextBookingId}`,
        actionLabel: 'See the offer',
        data: { bookingId: p.nextBookingId },
      });
    } catch (err) {
      logger.warn({ err, bookingId: p.nextBookingId }, 'swap offer notification failed');
    }
  });

  // The late car came back before the next guest decided: their original booking is fine.
  eventBus.subscribe(EVENTS.NEXT_BOOKING_CLEARED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string };
    try {
      await notificationService.send({ userId: p.guestId, priority: 'high', templateKey: 'booking.next_cleared', title: 'Your car is back and ready', body: 'The car you booked has been returned, so your booking goes ahead as planned. The switch offer is closed.', deepLink: `/bookings/${p.bookingId}`, data: { bookingId: p.bookingId } });
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'next booking cleared notice failed');
    }
  });

  // A car that lost its Wheelbase insurance approval must be looked at before it is booked again.
  eventBus.subscribe(EVENTS.INSURANCE_STATUS_CHANGED, async (e) => {
    const p = e.payload as { vehicleId: string; from?: string; to: string; name: string };
    const trips = await wheelbaseInsuranceService.upcomingTrips(p.vehicleId);
    const tripLine = trips.length
      ? ` ${trips.length} upcoming trip${trips.length === 1 ? '' : 's'} on it (${trips.slice(0, 10).map((t) => t.code).join(', ')}${trips.length > 10 ? ', …' : ''}) must move to another car before pickup.`
      : ' No upcoming trips are booked on it.';
    const to = p.to === 'missing' ? 'no longer in the Wheelbase account' : `now “${p.to}”`;
    await notifyStaff('insurance.status_changed', 'Car insurance no longer approved', `${p.name} (vehicle ${p.vehicleId}): Wheelbase insurance is ${to}, so guests can’t book it.${tripLine} Check it in Admin → Car Insurance.`, { vehicleId: p.vehicleId, bookingIds: trips.map((t) => t._id) }, 'critical');
    const hubId = trips[0]?.hubId ?? (await VehicleModel.findById(p.vehicleId).select('hubId').lean<{ hubId?: string }>())?.hubId;
    const hub = hubId ? await HubModel.findById(hubId).select('operatorUserId').lean<{ operatorUserId?: string }>() : null;
    if (hub?.operatorUserId) {
      await notificationService.send({
        userId: hub.operatorUserId,
        templateKey: 'hub.car_insurance_lost',
        title: `${p.name} can’t be booked right now`,
        body: `Its insurance is no longer approved, so guests can’t book it.${trips.length ? ` HQ is moving its ${trips.length} upcoming trip${trips.length === 1 ? '' : 's'} to another car.` : ''} HQ will tell you when it’s back.`,
        data: { vehicleId: p.vehicleId },
        priority: 'high',
      });
    }
  });

  // Wheelbase has not been read for longer than staff allow: each car keeps its last known insurance.
  eventBus.subscribe(EVENTS.INSURANCE_SYNC_STALE, async (e) => {
    const p = e.payload as { lastOkAt: string | null; hours: number };
    const since = p.lastOkAt ? `since ${new Date(p.lastOkAt).toUTCString()}` : 'yet';
    await notifyStaff('insurance.sync_stale', 'Wheelbase can’t be read', `CrossCubes hasn’t been able to read Wheelbase ${since} (alert set at ${p.hours} hours). Bookings use each car’s last known insurance. Check the account number in Admin → Car Insurance.`, {}, 'high');
  });

  // Wheelbase lets a request expire if nobody answers, so the city that runs the car hears about each one straight away; HQ only when no one runs that city.
  eventBus.subscribe(EVENTS.WHEELBASE_REQUEST_RECEIVED, async (e) => {
    const p = e.payload as { reservationId: string; hubId?: string; car: string; from: string; to: string; renterName?: string };
    const title = `New booking request: ${p.car}`;
    const body = `${p.renterName ? `${p.renterName} asked` : 'A guest asked'} for ${p.from} to ${p.to}. Approve or decline it in your hub under Trips before it expires.`;
    const hub = p.hubId ? await HubModel.findById(p.hubId).select('operatorUserId').lean<{ operatorUserId?: string }>() : null;
    if (hub?.operatorUserId) {
      await notificationService
        .send({ userId: hub.operatorUserId, templateKey: 'hub.wheelbase_request', title, body, data: { reservationId: p.reservationId }, priority: 'high', deepLink: '/ops/trips' })
        .catch((err: Error) => logger.warn({ err: err.message }, 'wheelbase request notice failed'));
      return;
    }
    await notifyStaff('wheelbase.request_received', title, body, { reservationId: p.reservationId }, 'high');
  });

  // A new Wheelbase dealer ID is read straight away, not at the next scheduled check.
  eventBus.subscribe(EVENTS.PLATFORM_CONFIG_UPDATED, async (e) => {
    const p = e.payload as { keys?: string[] };
    if (!p.keys?.includes('insurance')) return;
    await wheelbaseInsuranceService.sync().catch((err) => logger.warn({ err: (err as Error).message }, 'wheelbase sync after settings change failed'));
  });

  // An admin changed the daily mileage (or restored a version): every car follows at once.
  eventBus.subscribe(EVENTS.PLATFORM_CONFIG_UPDATED, async (e) => {
    const p = e.payload as { keys?: string[] };
    if (p.keys && !p.keys.includes('booking') && !p.keys.includes('tolls')) return;
    const n = await syncDailyMileage();
    if (n) logger.info({ vehicles: n }, 'daily mileage allowance applied');
  });

  // A model-year recall is a warning: the host checks the car, the team can pause it if it applies.
  // A model-year recall: the host checks their car, staff can pause it; guests are never told.
  eventBus.subscribe(EVENTS.VEHICLE_RECALL_FOUND, async (e) => {
    const p = e.payload as { vehicleId: string; hostId: string; count: number; components: string[] };
    const what = p.components.map((c) => c.toLowerCase()).join(', ');
    await notifyHost(p.hostId, 'vehicle.recall_found', 'Check a safety recall on your car', `NHTSA lists ${p.count} recall${p.count === 1 ? '' : 's'} for this model year (${what}). Check with a dealer whether it applies to your VIN, and upload the repair receipt from your listing if work was done.`, { vehicleId: p.vehicleId }, 'high', `/host/listings/${p.vehicleId}`);
    await notifyStaff('vehicle.recall_found', 'Recall listed for a car', `Vehicle ${p.vehicleId}: ${p.count} model-year recall(s) (${what}). It stays bookable; pause it from admin if the recall applies.`, { vehicleId: p.vehicleId });
  });

  // A car pulled off the road takes its future bookings with it.
  eventBus.subscribe(EVENTS.VEHICLE_UNAVAILABLE, async (e) => {
    const p = e.payload as { vehicleId: string; reason: string; withinHours?: number };
    try {
      const n = await bookingService.cancelUpcomingForVehicle(p.vehicleId, p.reason, p.withinHours);
      if (n) await notifyStaff('vehicle.unavailable', 'Bookings released', `${n} upcoming booking(s) were cancelled and refunded because the car became unavailable (${p.reason}).`, { vehicleId: p.vehicleId }, 'high');
    } catch (err) {
      logger.error({ err, vehicleId: p.vehicleId }, 'could not release bookings for unavailable vehicle');
    }
  });

  // Money collected after the trip (overage, a late fee, a toll…) is the host's.
  eventBus.subscribe(EVENTS.BOOKING_CHARGE_COLLECTED, async (e) => {
    const p = e.payload as { bookingId: string; hostId: string; amount: number; currency: string; key: string };
    const { incidentals } = await platformConfigService.get();
    await payoutService.scheduleExtra(p.bookingId, p.hostId, p.amount, p.currency, `charge_${p.key}`, incidentals.disputeWindowHours);
  });

  // A charge we could not collect is money owed that nobody is chasing unless we say so.
  eventBus.subscribe(EVENTS.BOOKING_CHARGE_FAILED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string; amount: number; label: string };
    await notificationService.send({
      userId: p.guestId,
      priority: 'critical',
      deepLink: '/account',
      templateKey: 'booking.charge_failed',
      title: 'We couldn’t collect a charge',
      body: `${p.label} (${formatAmount(p.amount)}) could not be charged to your card. Please update your payment method.`,
      data: { bookingId: p.bookingId },
    });
    await notifyStaff('booking.charge_failed', 'Post-trip charge not collected', `Booking ${p.bookingId}: ${p.label} (${formatAmount(p.amount)}) could not be collected from the guest's card or deposit.`, { bookingId: p.bookingId });
  });

  // A trip that should have ended and hasn't.
  eventBus.subscribe(EVENTS.BOOKING_OVERDUE, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string; stage: 'late' | 'escalated' | 'never_started' };
    if (p.stage === 'never_started') {
      await notificationService.send({ userId: p.guestId, priority: 'high', deepLink: `/bookings/${p.bookingId}`, templateKey: 'booking.not_started', title: 'Your pickup time has passed', body: 'Your trip hasn’t started yet. Meet your host, or report a no-show from your trip page if they haven’t turned up.', data: { bookingId: p.bookingId } });
      await notifyHost(p.hostId, 'booking.not_started', 'Guest hasn’t picked up yet', 'The pickup time has passed and the trip hasn’t started. Start the trip when you meet, or report a no-show.', { bookingId: p.bookingId }, 'high', `/host/trips?booking=${p.bookingId}`);
      return;
    }
    if (p.stage === 'late') {
      await notificationService.send({ userId: p.guestId, priority: 'critical', deepLink: `/bookings/${p.bookingId}`, templateKey: 'trip.overdue', title: 'Your return time has passed', body: 'Please return the car now. Late fees apply per hour after the grace period.', data: { bookingId: p.bookingId } });
      await notifyHost(p.hostId, 'trip.overdue', 'Your car is overdue', 'The guest hasn’t returned the car on time. We’ve reminded them and late fees will apply.', { bookingId: p.bookingId }, 'high', `/host/trips?booking=${p.bookingId}`);
      return;
    }
    await notifyStaff('trip.overdue_escalated', 'Vehicle not returned', `Booking ${p.bookingId} is more than a day overdue. Contact the guest; consider the recovery process.`, { bookingId: p.bookingId }, 'critical');
    await notifyHost(p.hostId, 'trip.overdue', 'Still no return', 'Your car is more than a day overdue. Our team has been alerted and is contacting the guest.', { bookingId: p.bookingId }, 'critical');
  });

  // Return time is close: put the return-photo camera in front of the guest.
  eventBus.subscribe(EVENTS.TRIP_RETURN_WINDOW_OPEN, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string; guestId: string; hostId: string };
    await notificationService.send({ userId: p.guestId, priority: 'high', deepLink: `/trips/${p.tripId}?capture=post`, templateKey: 'trip.return_photos_open', title: 'Time to take your return photos', body: 'Your return time is close. Open the camera and photograph the car from every side before you hand it back.', data: { tripId: p.tripId, bookingId: p.bookingId } });
    await notifyHost(p.hostId, 'trip.return_photos_open', 'Return photos are open', 'The guest’s return time is close. You can take your own condition photos of the car from the trip page.', { tripId: p.tripId, bookingId: p.bookingId }, 'normal', `/host/trips/${p.bookingId}/photos`);
  });

  // Too many wrong pickup codes: the guest must generate a new one.
  eventBus.subscribe(EVENTS.PICKUP_CODE_LOCKED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string };
    await notificationService.send({ userId: p.guestId, priority: 'high', deepLink: `/bookings/${p.bookingId}`, templateKey: 'booking.pickup_code_locked', title: 'Your pickup code is locked', body: 'Too many wrong codes were entered. Open your booking and generate a new pickup code to continue.', data: { bookingId: p.bookingId } });
    await notifyHost(p.hostId, 'booking.pickup_code_locked', 'Pickup code locked', 'Too many wrong codes were entered. Ask the guest to generate a new pickup code from their booking.', { bookingId: p.bookingId }, 'high', `/host/trips/${p.bookingId}`);
  });

  eventBus.subscribe(EVENTS.BOOKING_CANCELLED, async (e) => {
    const p = e.payload as {
      bookingId: string; guestId: string; hostId: string; cancelledBy?: string;
      refund: { amount: number; currency?: string };
      charged?: { amount: number; currency?: string };
      explained?: RefundExplanation; toCard?: number; toWallet?: number; creditBonus?: number; undo?: boolean;
    };
    const cancellationUrl = (await platformConfigService.get()).legal.cancellationUrl;
    const notice = cancellationNotice({
      cancelledBy: p.cancelledBy,
      currency: p.refund?.currency ?? p.charged?.currency,
      refunded: p.refund?.amount ?? 0,
      kept: p.charged?.amount,
      explained: p.explained,
      toCard: p.toCard,
      toWallet: p.toWallet,
      creditBonus: p.creditBonus,
      undo: p.undo,
      policyUrl: cancellationUrl ? webLink(cancellationUrl) : undefined,
    });
    // A late guest cancel keeps part of the money; the host's share of it is theirs.
    if (p.cancelledBy === 'guest') {
      await payoutService.scheduleRetainedShare(p.bookingId).catch((err) => logger.error({ err, bookingId: p.bookingId }, 'retained share payout failed'));
    }
    realtimeEmitter.toUser(p.guestId, RT.BOOKING_UPDATE, { bookingId: p.bookingId, status: 'cancelled' });
    realtimeEmitter.toBooking(p.bookingId, RT.BOOKING_UPDATE, { bookingId: p.bookingId, status: 'cancelled' });
    await notificationService.send({
      userId: p.guestId,
      priority: 'critical',
      deepLink: `/bookings/${p.bookingId}`,
      templateKey: 'booking.cancelled',
      title: notice.title,
      body: notice.body,
      data: { bookingId: p.bookingId },
      facts: notice.facts,
    });
    await notifyHost(
      p.hostId,
      'booking.cancelled',
      'Booking cancelled',
      p.cancelledBy === 'guest'
        ? 'Your guest cancelled the trip. Your calendar is open again, and you keep your share of anything the cancellation policy retains.'
        : 'A booking was cancelled and your calendar is open again.',
      { bookingId: p.bookingId },
      'high',
      `/host/trips?booking=${p.bookingId}`,
    );
  });

  // Guest no-show → the host earns their share of the forfeit (payout), and the
  // guest is told the outcome (the reliability hit lands via the cancelled_guest
  // status the trust engine already reads).
  eventBus.subscribe(EVENTS.BOOKING_GUEST_NO_SHOW, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string };
    await payoutService.scheduleForBooking(p.bookingId);
    await notificationService.send({
      userId: p.guestId,
      priority: 'high',
      deepLink: `/bookings/${p.bookingId}`,
      templateKey: 'booking.guest_no_show',
      title: 'Trip marked as a no-show',
      body: 'Your trip was recorded as a no-show. A share of the cost was retained per the no-show policy.',
      data: { bookingId: p.bookingId },
    });
    await notifyHost(p.hostId, 'booking.guest_no_show', 'Guest no-show recorded', 'The guest did not show — you keep your share of the no-show fee.', { bookingId: p.bookingId });
  });

  // Host no-show → the stranded guest is refunded and nudged to rebook.
  eventBus.subscribe(EVENTS.BOOKING_HOST_NO_SHOW, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string };
    await notificationService.send({
      userId: p.guestId,
      priority: 'critical',
      deepLink: `/bookings/${p.bookingId}`,
      templateKey: 'booking.host_no_show',
      title: 'Your host didn’t show — fully refunded',
      body: 'You’ve been fully refunded. We’ve found similar cars for your dates.',
      data: { bookingId: p.bookingId },
    });
  });

  // Host bailed (cancel/no-show) → nudge the stranded guest to rebook a similar
  // free car for the same dates.
  eventBus.subscribe(EVENTS.BOOKING_REBOOKING_NEEDED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string };
    await notificationService.send({
      userId: p.guestId,
      priority: 'high',
      deepLink: `/bookings/${p.bookingId}/rebook`,
      templateKey: 'booking.rebooking_available',
      title: 'We’ll get you another car',
      // The promise, not just a link: a host cancelling pushes the guest into
      // last-minute pricing, and we cover that gap rather than refunding and
      // leaving them worse off.
      body: 'Your host cancelled, so we’ve lined up similar cars for the same dates — and we’ll cover the price difference. You won’t pay more than you originally booked.',
      data: { bookingId: p.bookingId },
    });
  });

  eventBus.subscribe(EVENTS.TRIP_STARTED, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string };
    logger.info({ tripId: p.tripId }, 'trip started');
  });

  // Emergency raised → alert both parties immediately (critical). The trip is
  // already paused; ops watches TRIP_INCIDENT_RAISED for dispatch.
  eventBus.subscribe(EVENTS.TRIP_INCIDENT_RAISED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string; byUserId: string; type: string };
    const body = `An emergency (${p.type}) was reported on an active trip. Our team has been alerted.`;
    for (const userId of [p.guestId]) {
      await notificationService.send({ userId, priority: 'critical', deepLink: `/bookings/${p.bookingId}`, templateKey: 'trip.incident', title: 'Emergency reported', body, data: { bookingId: p.bookingId, type: p.type } });
    }
    await notifyHost(p.hostId, 'trip.incident', 'Emergency reported on your car', body, { bookingId: p.bookingId, type: p.type });
    await notifyStaff('trip.incident', `Incident: ${p.type}`, `An incident (${p.type}) was reported on booking ${p.bookingId}. The trip is paused.`, { bookingId: p.bookingId, type: p.type }, 'critical');
    logger.error({ bookingId: p.bookingId, type: p.type, by: p.byUserId }, 'TRIP INCIDENT RAISED');
  });

  // Trip completion → schedule host payout after the hold window.
  eventBus.subscribe(EVENTS.BOOKING_COMPLETED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string };
    // A guest-ended return is paid out only once the host confirms it (tripService.confirmReturn schedules it).
    if (!(await TripModel.exists({ bookingId: p.bookingId, returnConfirmed: false }))) await payoutService.scheduleForBooking(p.bookingId);

    // CrossCubes Rewards: 1 point per $1 spent (× tier multiplier), idempotent per booking.
    try {
      const booking = await bookingService.getDoc(p.bookingId);
      const basePoints = Math.floor(booking.priceBreakdown.total.amount / 100);
      await rewardsService.award(p.guestId, basePoints, 'earn', 'booking', p.bookingId, `Trip ${booking.code}`);
    } catch (err) {
      logger.warn({ err, bookingId: p.bookingId }, 'reward award failed');
    }
    // Referral: convert on the referee's first completed trip (both parties rewarded).
    await referralService.convert(p.guestId, p.bookingId).catch(() => undefined);

    await notificationService.send({
      userId: p.guestId,
      templateKey: 'trip.completed',
      title: 'Trip completed',
      body: 'Thanks for riding with CrossCubes! You earned points — leave a review.',
      data: { bookingId: p.bookingId },
    });
    realtimeEmitter.toUser(p.guestId, RT.NOTIFICATION, { kind: 'rewards', bookingId: p.bookingId });
  });

  // Price-drop alert → notify everyone who wishlisted this car.
  eventBus.subscribe(EVENTS.VEHICLE_PRICE_DROPPED, async (e) => {
    const p = e.payload as { vehicleId: string; oldPrice: number; newPrice: number; title: string; currency: string };
    const wishlisters = await favoritesService.wishlistersOf(p.vehicleId);
    const drop = ((p.oldPrice - p.newPrice) / 100).toFixed(0);
    for (const userId of wishlisters) {
      await notificationService.send({
        userId,
        templateKey: 'wishlist.price_drop',
        title: 'Price drop on a saved car! 📉',
        body: `${p.title} dropped by $${drop}/day — book before it's gone.`,
        data: { vehicleId: p.vehicleId },
      });
      realtimeEmitter.toUser(userId, RT.NOTIFICATION, { kind: 'price_drop', vehicleId: p.vehicleId });
    }
    if (wishlisters.length) logger.info({ vehicleId: p.vehicleId, wishlisters: wishlisters.length }, '📉 price-drop alerts sent');
  });

  // Back-in-stock: a saved car became listed/available again.
  eventBus.subscribe(EVENTS.VEHICLE_LISTED, async (e) => {
    const p = e.payload as { vehicleId: string };
    const wishlisters = await favoritesService.wishlistersOf(p.vehicleId);
    for (const userId of wishlisters) {
      await notificationService.send({
        userId,
        templateKey: 'wishlist.available',
        title: 'A saved car is now available! ✅',
        body: 'One of your wishlisted cars is back and ready to book.',
        data: { vehicleId: p.vehicleId },
      });
    }
  });

  /**
   * Identity cleared → release every booking that was waiting on it.
   *
   * Guests can request while unverified so their check runs alongside the
   * host's decision instead of after it. This is the seam that closes that
   * loop: without it, a verified guest's requests would sit held forever.
   */
  const releaseHeldBookings = async (e: { payload: unknown }) => {
    const p = e.payload as { userId: string };
    try {
      const promoted = await bookingService.onGuestVerified(p.userId);
      if (promoted > 0) {
        logger.info({ userId: p.userId, promoted }, 'released bookings held for verification');
        await notificationService.send({
          userId: p.userId,
              priority: 'critical',
          templateKey: 'booking.verification_cleared',
          title: 'You’re verified ✅',
          body: `You’re cleared to book. ${promoted} booking${promoted === 1 ? ' is' : 's are'} moving forward.`,
          data: { promoted },
        });
      }
    } catch (err) {
      logger.error({ err, userId: p.userId }, 'failed to release held bookings after KYC approval');
    }
  };
  eventBus.subscribe(EVENTS.KYC_APPROVED, releaseHeldBookings);
  eventBus.subscribe(EVENTS.VERIFICATION_CHECK_PASSED, releaseHeldBookings);
  eventBus.subscribe(EVENTS.CONTACT_VERIFIED, releaseHeldBookings);

  // An unfinished or failed ID attempt: the booking stays held, so tell the guest how long they have.
  eventBus.subscribe(EVENTS.KYC_ATTEMPT_FAILED, async (e) => {
    const p = e.payload as { userId: string; incomplete: boolean };
    try {
      const held = await bookingService.listHeldForVerification(p.userId);
      if (!held.length) return;
      const { booking: cfg } = await platformConfigService.get();
      const deadline = new Date(Math.min(...held.map((b) => Math.min(
        new Date(b.createdAt).getTime() + cfg.verificationGraceHours * 3_600_000,
        new Date(b.period.start).getTime() - cfg.verificationCutoffHours * 3_600_000,
      ))));
      const facts = await tripFacts(held[0]._id, 'guest');
      const by = fmtWhen(deadline, await tripTimeZone(held[0].vehicleId));
      await notificationService.send({
        userId: p.userId,
        priority: 'critical',
        deepLink: '/account/verify-identity',
        actionLabel: p.incomplete ? 'Finish verification' : 'Try again',
        templateKey: 'booking.verification_reminder',
        title: p.incomplete ? 'Your booking is held — finish your ID check' : 'Your ID check didn’t go through — try again',
        body: `${p.incomplete ? 'You left identity verification before it finished.' : 'We couldn’t confirm your ID from that attempt. A clear photo of your licence in good light usually fixes it.'} Your booking is still held and nothing is cancelled. Finish verifying by ${by}, or the booking will be released.`,
        data: { bookingId: held[0]._id },
        facts,
      });
    } catch (err) {
      logger.warn({ err, userId: p.userId }, 'verification attempt notice failed');
    }
  });

  /** Identity rejected by a reviewer → the held requests cannot proceed. Release the money. */
  eventBus.subscribe(EVENTS.KYC_REJECTED, async (e) => {
    const p = e.payload as { userId: string };
    try {
      const held = await bookingService.listHeldForVerification(p.userId);
      for (const b of held) {
        await bookingService.systemCancel(b._id, 'Identity verification was not successful');
      }
      if (held.length > 0) {
        logger.info({ userId: p.userId, cancelled: held.length }, 'cancelled bookings after KYC rejection');
      }
    } catch (err) {
      logger.error({ err, userId: p.userId }, 'failed to cancel held bookings after KYC rejection');
    }
  });

  // ── System notes into the booking conversation ─────────────────────────
  // The chat thread doubles as the trip's running record: the milestones that
  // both parties care about are written into it as they happen.
  // Both sides get a real notification at each milestone, not just a chat note.
  const notifyParties = async (
    bookingId: string,
    templateKey: string,
    guestCopy: { title: string; body: string },
    hostCopy: { title: string; body: string },
  ) => {
    try {
      const booking = await bookingService.getDoc(bookingId);
      await notificationService.send({ userId: booking.guestId, priority: 'high', deepLink: `/bookings/${bookingId}`, templateKey, ...guestCopy, data: { bookingId } });
      await notifyHost(booking.hostId, templateKey, hostCopy.title, hostCopy.body, { bookingId }, 'high', `/host/trips?booking=${bookingId}`);
      realtimeEmitter.toBooking(bookingId, RT.BOOKING_UPDATE, { bookingId, status: booking.status });
    } catch (err) {
      logger.warn({ err, bookingId, templateKey }, 'party notification failed');
    }
  };

  eventBus.subscribe(EVENTS.TRIP_STARTED, async (e) => {
    const p = e.payload as { bookingId: string };
    await postSystemNote(p.bookingId, 'Trip started — the handover is complete and the car is on the road.');
    await notifyParties(
      p.bookingId,
      'trip.started',
      { title: 'Your trip has started', body: 'Enjoy the drive — return the car on time to avoid late fees.' },
      { title: 'Trip started', body: 'Your guest has the car. You’ll be told when it’s returned.' },
    );
  });
  eventBus.subscribe(EVENTS.TRIP_COMPLETED, async (e) => {
    const p = e.payload as { bookingId: string; awaitingConfirmation?: boolean };
    await postSystemNote(p.bookingId, p.awaitingConfirmation ? 'The guest ended the trip — waiting for the host to confirm the return.' : 'Trip completed — the car has been returned.');
    await notifyParties(
      p.bookingId,
      'trip.returned',
      { title: 'Car returned', body: p.awaitingConfirmation ? 'Waiting for your host to confirm the return. Your deposit is released after they do.' : 'Thanks — your host now has a short window to inspect the car before your deposit is released.' },
      { title: p.awaitingConfirmation ? 'Confirm the return' : 'Car returned', body: p.awaitingConfirmation ? 'Your guest ended the trip. Check the car and confirm the return, or report a problem, before it auto-confirms.' : 'Your guest has returned the car. Inspect it and report any damage within the inspection window.' },
    );
  });
  eventBus.subscribe(EVENTS.BOOKING_EXTENDED, async (e) => {
    const p = e.payload as {
      bookingId: string;
      guestId?: string;
      newEnd: Date | string;
      hostId?: string;
      days?: number;
      receiptNo?: string;
      total?: { amount: number; currency: string };
      hostEarnings?: { amount: number; currency: string };
    };
    await postSystemNote(p.bookingId, `Trip extended — the new return date is ${fmtDay(p.newEnd)}.`);
    if (p.guestId) {
      await notificationService
        .send({
          userId: p.guestId,
          priority: 'high',
          templateKey: 'booking.extended',
          title: 'Your trip is extended',
          body: `New return date: ${fmtDay(p.newEnd)}.${p.total ? ` ${formatAmount(p.total.amount, p.total.currency)} was charged for the extra days.` : ''} Your receipt is ready.`,
          deepLink: `/bookings/${p.bookingId}/receipt`,
          actionLabel: 'View receipt',
          data: { bookingId: p.bookingId, receiptNo: p.receiptNo },
        })
        .catch((err) => logger.warn({ err, bookingId: p.bookingId }, 'extension guest notification failed'));
    }
    if (p.hostId) {
      const added = p.hostEarnings ? ` You earn ${formatAmount(p.hostEarnings.amount, p.hostEarnings.currency)} more.` : '';
      await notifyHost(p.hostId, 'booking.extended', 'Trip extended', `Your guest extended the trip — the new return date is ${fmtDay(p.newEnd)}.${added}`, { bookingId: p.bookingId }, 'high', `/host/trips/${p.bookingId}`);
    }
  });

  // A guest moved to a comparable car so another guest could extend: tell all three parties.
  eventBus.subscribe(EVENTS.BOOKING_SWAPPED, async (e) => {
    const p = e.payload as {
      bookingId: string;
      guestId: string;
      fromHostId: string;
      toVehicleId: string;
      toHostId: string;
      extensionEarnings?: { amount: number; currency: string };
      reason?: 'extension' | 'late_return' | 'guest_switch';
    };
    const chosen = p.reason === 'late_return' || p.reason === 'guest_switch';
    const car = await vehicleService.getById(p.toVehicleId).then((v) => `${v.make} ${v.model} ${v.year}`, () => 'a similar car');
    await postSystemNote(p.bookingId, `Your trip moved to ${car} — same dates, same price.`);
    await notificationService
      .send({
        userId: p.guestId,
        priority: 'critical',
        templateKey: 'booking.swapped',
        title: chosen ? 'You switched to a similar car' : 'Your trip moved to a similar car',
        body: `Same dates, same price: you will now be driving ${car}. Nothing else about your booking changed.`,
        deepLink: `/bookings/${p.bookingId}`,
        data: { bookingId: p.bookingId, toVehicleId: p.toVehicleId },
      })
      .catch((err) => logger.warn({ err, bookingId: p.bookingId }, 'swap guest notification failed'));
    const earns = p.extensionEarnings ? ` You earn ${formatAmount(p.extensionEarnings.amount, p.extensionEarnings.currency)} from the extension.` : '';
    await notifyHost(p.fromHostId, 'booking.swapped_out', 'An upcoming booking moved', p.reason === 'guest_switch' ? 'Your guest switched to a different car for this trip, so these dates are free again.' : chosen ? 'Your car was late back from a trip, so the next guest chose a similar car instead.' : `A guest extended their trip on your car, so an upcoming booking was moved to a similar car.${earns}`, { bookingId: p.bookingId }, 'high', `/host/trips/${p.bookingId}`);
    await notifyHost(p.toHostId, 'booking.swapped_in', 'New booking on your car', `A confirmed booking was placed on ${car}. It is already paid.`, { bookingId: p.bookingId }, 'high', `/host/trips/${p.bookingId}`);
  });
  eventBus.subscribe(EVENTS.BOOKING_SWAP_FAILED, async (e) => {
    const p = e.payload as { bookingId: string; extenderBookingId: string; stage: string; error: string };
    await notifyStaff(
      'booking.swap_failed',
      'Booking swap needs attention',
      `Moving booking ${p.bookingId} for the extension on ${p.extenderBookingId} stopped at "${p.stage}": ${p.error}. Check its days, host and ledger.`,
      p,
      'critical',
    );
  });
  eventBus.subscribe(EVENTS.PAYOUT_SCHEDULED, async (e) => {
    const p = e.payload as { bookingId: string; hostId: string };
    await notifyHost(p.hostId, 'payout.scheduled', 'Earnings on the way', 'Your earnings from a completed trip are scheduled for payout.', { bookingId: p.bookingId });
  });
  eventBus.subscribe(EVENTS.ASSET_PARTNER_TERMS_SIGNED, async (e) => {
    const p = e.payload as { partnerId: string; name: string; envelopeId: string; effectiveFrom: Date | string };
    await notifyStaff('asset_partner.terms_signed', 'Partner signed new terms', `${p.name} signed the change to their terms (${p.envelopeId}). It applies from ${fmtDay(p.effectiveFrom)}.`, p);
  });
  eventBus.subscribe(EVENTS.ASSET_PARTNER_TERMS_DECLINED, async (e) => {
    const p = e.payload as { partnerId: string; name: string };
    await notifyStaff('asset_partner.terms_declined', 'Partner declined new terms', `${p.name} declined the proposed change to their terms. Their current terms continue.`, p);
  });
  eventBus.subscribe(EVENTS.BOOKING_PICKUP_SHIFTED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string; to: Date | string };
    const zone = await bookingService.getDoc(p.bookingId).then((b) => tripTimeZone(b.vehicleId), () => 'UTC');
    const when = fmtWhen(new Date(p.to), zone);
    await postSystemNote(p.bookingId, `Pickup moved to ${when}. The return time is unchanged.`);
    await notifyHost(p.hostId, 'booking.pickup_shifted', 'Pickup time changed', `Your guest will now pick up at ${when}. The return time and your earnings are unchanged.`, { bookingId: p.bookingId }, 'high', `/host/trips/${p.bookingId}`);
    await notificationService
      .send({ userId: p.guestId, templateKey: 'booking.pickup_shifted', title: 'Pickup time changed', body: `Your new pickup time is ${when}.`, deepLink: `/bookings/${p.bookingId}`, data: { bookingId: p.bookingId }, priority: 'high' })
      .catch((err) => logger.warn({ err, bookingId: p.bookingId }, 'pickup shift guest notice failed'));
  });
  eventBus.subscribe(EVENTS.BOOKING_MOVED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; hostId: string; to: { start: Date | string; end: Date | string }; difference: { amount: number; currency: string } };
    const zone = await bookingService.getDoc(p.bookingId).then((b) => tripTimeZone(b.vehicleId), () => 'UTC');
    const dates = `${fmtWhen(new Date(p.to.start), zone)} to ${fmtWhen(new Date(p.to.end), zone)}`;
    const money = p.difference.amount > 0
      ? ` We charged the difference of ${formatAmount(p.difference.amount, p.difference.currency)}.`
      : p.difference.amount < 0
        ? ` We are refunding ${formatAmount(-p.difference.amount, p.difference.currency)} to your card.`
        : '';
    await postSystemNote(p.bookingId, `Trip dates changed to ${dates}.`);
    await notifyHost(p.hostId, 'booking.moved', 'Trip dates changed', `Your guest moved this trip to ${dates}. The old dates are free again.`, { bookingId: p.bookingId }, 'high', `/host/trips/${p.bookingId}`);
    await notificationService
      .send({ userId: p.guestId, templateKey: 'booking.moved', title: 'Your trip dates changed', body: `Your trip is now ${dates}.${money}`, deepLink: `/bookings/${p.bookingId}`, data: { bookingId: p.bookingId }, priority: 'high' })
      .catch((err) => logger.warn({ err, bookingId: p.bookingId }, 'move guest notice failed'));
  });
  eventBus.subscribe(EVENTS.TRIP_EXCEPTION_REQUESTED, async (e) => {
    const p = e.payload as { bookingId: string; code: string; reasonCode: string; flagged: boolean };
    await notifyStaff(
      'booking.exception_requested',
      p.flagged ? 'Exception request (flagged)' : 'Exception request to review',
      `Trip ${p.code}: the guest asks for a refund exception (${p.reasonCode.replace(/_/g, ' ')}).${p.flagged ? ' Flagged for a closer look.' : ''}`,
      p,
      'high',
    );
  });
  eventBus.subscribe(EVENTS.TRIP_EXCEPTION_DECIDED, async (e) => {
    const p = e.payload as { bookingId: string; guestId: string; code: string; decision: 'approved' | 'partial' | 'rejected'; refund: { amount: number; currency: string }; note?: string };
    const body = p.decision === 'rejected'
      ? `We reviewed your request for trip ${p.code} and could not make an exception this time.${p.note ? ` ${p.note}` : ''}`
      : `We reviewed your request for trip ${p.code} and are refunding ${formatAmount(p.refund.amount, p.refund.currency)} to your card. It usually shows in 5–10 business days.${p.note ? ` ${p.note}` : ''}`;
    await notificationService
      .send({ userId: p.guestId, templateKey: 'booking.exception_decided', title: p.decision === 'rejected' ? 'About your refund request' : 'Your refund request was approved', body, deepLink: `/bookings/${p.bookingId}`, data: { bookingId: p.bookingId }, priority: 'high' })
      .catch((err) => logger.warn({ err, bookingId: p.bookingId }, 'exception decision notice failed'));
  });
  /** A failed driving-record or background check: the guest cannot drive, so their upcoming trips end with a full refund. */
  eventBus.subscribe(EVENTS.VERIFICATION_CHECK_FAILED, async (e) => {
    const p = e.payload as { userId: string; type: 'mvr' | 'background' };
    const label = p.type === 'mvr' ? 'driving record' : 'background';
    const cancelled = await bookingService.cancelForFailedCheck(p.userId, label);
    if (cancelled.length === 0) return;
    const soon = cancelled.some((b) => new Date(b.start).getTime() - Date.now() < 2 * 3_600_000);
    await notifyStaff(
      'verification.check_failed',
      soon ? 'Failed check: pickup within 2 hours' : 'Failed check cancelled trips',
      `A guest's ${label} check failed, so ${cancelled.length} upcoming trip${cancelled.length === 1 ? ' was' : 's were'} cancelled with a full refund.${soon ? ' One picks up within 2 hours: tell the host the car is free.' : ''}`,
      { userId: p.userId, bookings: cancelled.map((b) => b.bookingId) },
      soon ? 'critical' : 'high',
    );
  });
  eventBus.subscribe(EVENTS.BOOKING_SHORTENED, async (e) => {
    const p = e.payload as { bookingId: string; newEnd: Date | string };
    await postSystemNote(p.bookingId, `Trip shortened — the new return date is ${fmtDay(p.newEnd)}.`);
  });

  /** A newly listed car alerts everyone whose saved search it matches. */
  eventBus.subscribe(EVENTS.VEHICLE_LISTED, async (e) => {
    const p = e.payload as { vehicleId: string };
    try {
      await savedSearchService.notifyMatchesForVehicle(p.vehicleId);
    } catch (err) {
      logger.error({ err, vehicleId: p.vehicleId }, 'saved-search match run failed');
    }
  });

  // ── Vehicle lifecycle & master timeline ────────────────────────────────
  // The trip milestones the trip service already emits drive the vehicle's
  // operational state and its append-only timeline. Handlers are isolated by
  // the bus, so a lifecycle write failing never breaks the trip flow; the
  // idempotency keys make a redelivered event a no-op.
  eventBus.subscribe(EVENTS.TRIP_STARTED, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string; vehicleId?: string };
    const trip = await TripModel.findById(p.tripId).lean<{ vehicleId: string; guestId: string }>();
    const vehicleId = p.vehicleId ?? trip?.vehicleId;
    if (!vehicleId) return;
    await vehicleLifecycleService.transition({
      vehicleId,
      to: 'on_trip',
      actor: { userId: trip?.guestId, system: true },
      reason: 'Trip started (handover complete)',
      bookingId: p.bookingId,
      tripId: p.tripId,
      sourceType: 'trip',
      sourceId: p.tripId,
      idempotencyKey: `trip.started:${p.tripId}`,
    }).catch((err) => logger.warn({ err: (err as Error).message, tripId: p.tripId }, 'lifecycle on_trip failed'));
  });

  eventBus.subscribe(EVENTS.TRIP_COMPLETED, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string };
    const trip = await TripModel.findById(p.tripId).lean<{
      vehicleId: string;
      damageReports?: unknown[];
      incidents?: { status: string }[];
    }>();
    if (!trip?.vehicleId) return;
    // Return the car, then route it: straight back to service when it came back
    // clean, otherwise into inspection when there is damage or an open incident.
    const needsReview =
      (trip.damageReports?.length ?? 0) > 0 ||
      (trip.incidents ?? []).some((i) => i.status === 'open');
    const common = {
      vehicleId: trip.vehicleId,
      actor: { system: true },
      bookingId: p.bookingId,
      tripId: p.tripId,
      sourceType: 'trip',
      sourceId: p.tripId,
    } as const;
    try {
      await vehicleLifecycleService.transition({
        ...common,
        to: 'returned',
        reason: 'Trip completed (vehicle returned)',
        idempotencyKey: `trip.returned:${p.tripId}`,
      });
      await vehicleLifecycleService.transition({
        ...common,
        to: needsReview ? 'inspecting' : 'idle',
        reason: needsReview ? 'Post-trip review required (damage/incident on record)' : 'Returned clean — back in service',
        idempotencyKey: `trip.postreturn:${p.tripId}`,
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message, tripId: p.tripId }, 'lifecycle return failed');
    }
  });

  eventBus.subscribe(EVENTS.TRIP_CHECKED_IN, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string; method?: string };
    const trip = await TripModel.findById(p.tripId).lean<{ vehicleId: string }>();
    if (!trip?.vehicleId) return;
    await vehicleLifecycleService.record({
      vehicleId: trip.vehicleId,
      kind: 'trip.checked_in',
      summary: `Guest checked in (${p.method ?? 'contactless'}) — pre-trip inspection captured`,
      actor: { system: true },
      bookingId: p.bookingId,
      tripId: p.tripId,
      sourceType: 'trip',
      sourceId: p.tripId,
      idempotencyKey: `trip.checked_in:${p.tripId}`,
    }).catch(() => undefined);
  });

  eventBus.subscribe(EVENTS.TRIP_DAMAGE_REPORTED, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string; byUserId: string };
    const trip = await TripModel.findById(p.tripId).lean<{ vehicleId: string }>();
    if (!trip?.vehicleId) return;
    await vehicleLifecycleService.record({
      vehicleId: trip.vehicleId,
      kind: 'damage.reported',
      summary: 'Damage reported on the vehicle',
      actor: { userId: p.byUserId },
      bookingId: p.bookingId,
      tripId: p.tripId,
      sourceType: 'trip',
      sourceId: p.tripId,
    }).catch(() => undefined);
  });

  eventBus.subscribe(EVENTS.TRIP_INCIDENT_RAISED, async (e) => {
    const p = e.payload as { tripId: string; bookingId: string; byUserId: string; type: string };
    const trip = await TripModel.findById(p.tripId).lean<{ vehicleId: string }>();
    if (!trip?.vehicleId) return;
    await vehicleLifecycleService.record({
      vehicleId: trip.vehicleId,
      kind: 'incident.raised',
      summary: `Emergency reported on an active trip: ${p.type}`,
      actor: { userId: p.byUserId },
      reason: p.type,
      bookingId: p.bookingId,
      tripId: p.tripId,
      sourceType: 'trip',
      sourceId: p.tripId,
    }).catch(() => undefined);
  });

  logger.info('Event subscribers registered');
}

import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import { CurrentUser, Roles, type UserPrincipal } from '../common/auth-context.js';
import { badRequest } from '../common/errors.js';
import { dateKey, slotKey, text, uuid } from '../common/schemas.js';
import {
  cancelSchema,
  type CreateBookingInput,
  createBookingSchema,
  customerListSchema,
  idempotencyKey,
  type QuoteInput,
  quoteSchema,
  holdSchema,
  releaseHoldsSchema,
  type HoldInput,
  reviewSchema,
} from './bookings.schemas.js';
import { BookingsService } from './bookings.service.js';
import { SlotHoldsService } from './slot-holds.service.js';

const declineSchema = z.strictObject({ reason: text(300) });
/** New time for one service; the server re-checks availability, travel time and the 24h rule. */
const rescheduleSchema = z.strictObject({ date: dateKey, slot: slotKey });

@Roles('CUSTOMER', 'EXPERT')
@Controller('bookings')
export class BookingsController {
  constructor(
    private readonly bookings: BookingsService,
    private readonly holds: SlotHoldsService,
  ) {}

  /** She picked a time → it's hers for 10 minutes (then free for others; she picks again). */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('holds')
  hold(@CurrentUser() user: UserPrincipal, @Body({ schema: holdSchema }) body: HoldInput) {
    return this.holds.hold(user.id, body);
  }

  /** Service removed from the cart → its time is released right away. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('holds/release')
  @HttpCode(200)
  releaseHolds(@CurrentUser() user: UserPrincipal, @Body({ schema: releaseHoldsSchema }) body: z.infer<typeof releaseHoldsSchema>) {
    return this.holds.release(user.id, body.ids);
  }

  /** Price preview for the summary screen — same code path as the real booking. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('quote')
  @HttpCode(200)
  quote(@CurrentUser() user: UserPrincipal, @Body({ schema: quoteSchema }) body: QuoteInput) {
    return this.bookings.quote(user.id, body);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  create(
    @CurrentUser() user: UserPrincipal,
    @Body({ schema: createBookingSchema }) body: CreateBookingInput,
    @Headers('idempotency-key') rawKey: string | undefined,
  ) {
    const key = idempotencyKey.safeParse(rawKey);
    if (!key.success) throw badRequest('idempotency_key_required', 'Idempotency-Key header is required (16–64 chars)');
    return this.bookings.create(user.id, body, key.data);
  }

  @Get()
  list(@CurrentUser() user: UserPrincipal, @Query({ schema: customerListSchema }) q: z.infer<typeof customerListSchema>) {
    return this.bookings.listForCustomer(user.id, q.status, q.page, q.pageSize);
  }

  @Get(':id')
  get(@CurrentUser() user: UserPrincipal, @Param('id', { schema: uuid }) id: string) {
    return this.bookings.getForCustomer(user.id, id);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: UserPrincipal, @Param('id', { schema: uuid }) id: string, @Body({ schema: cancelSchema }) body: z.infer<typeof cancelSchema>) {
    return this.bookings.cancelByCustomer(user.id, id, body.reason);
  }

  /** Cancel one expert's service in a multi-expert booking; the rest of the booking goes ahead. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':id/items/:itemId/cancel')
  @HttpCode(200)
  cancelItem(
    @CurrentUser() user: UserPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Param('itemId', { schema: uuid }) itemId: string,
    @Body({ schema: cancelSchema }) body: z.infer<typeof cancelSchema>,
  ) {
    return this.bookings.cancelItemByCustomer(user.id, id, itemId, body.reason);
  }

  /** تغيير الموعد — one service, until RESCHEDULE_MIN_HOURS before it. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':id/items/:itemId/reschedule')
  @HttpCode(200)
  reschedule(
    @CurrentUser() user: UserPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Param('itemId', { schema: uuid }) itemId: string,
    @Body({ schema: rescheduleSchema }) body: z.infer<typeof rescheduleSchema>,
  ) {
    return this.bookings.rescheduleByCustomer(user.id, id, itemId, body.date, body.slot);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':id/items/:itemId/review')
  review(
    @CurrentUser() user: UserPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Param('itemId', { schema: uuid }) itemId: string,
    @Body({ schema: reviewSchema }) body: z.infer<typeof reviewSchema>,
  ) {
    return this.bookings.review(user.id, id, itemId, body.rating, body.text);
  }
}

const expertListSchema = z.object({
  status: z.enum(['upcoming', 'completed', 'cancelled']).default('upcoming'),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

@Roles('EXPERT')
@Controller('expert/bookings')
export class ExpertBookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Get()
  list(@CurrentUser() user: UserPrincipal, @Query({ schema: expertListSchema }) q: z.infer<typeof expertListSchema>) {
    return this.bookings.listForExpert(user.id, q.status, q.page, q.pageSize);
  }

  @Get(':itemId')
  get(@CurrentUser() user: UserPrincipal, @Param('itemId', { schema: uuid }) itemId: string) {
    return this.bookings.getForExpert(user.id, itemId);
  }

  /** Step 1: قبول الحجز. */
  @Post(':itemId/accept')
  @HttpCode(200)
  accept(@CurrentUser() user: UserPrincipal, @Param('itemId', { schema: uuid }) itemId: string) {
    return this.bookings.acceptByExpert(user.id, itemId);
  }

  /** Step 2: أنا في الطريق (opens a few hours before the appointment). */
  @Post(':itemId/depart')
  @HttpCode(200)
  depart(@CurrentUser() user: UserPrincipal, @Param('itemId', { schema: uuid }) itemId: string) {
    return this.bookings.departByExpert(user.id, itemId);
  }

  /** Step 3: تم تقديم الخدمة (after step 2). */
  @Post(':itemId/complete')
  @HttpCode(200)
  complete(@CurrentUser() user: UserPrincipal, @Param('itemId', { schema: uuid }) itemId: string) {
    return this.bookings.completeByExpert(user.id, itemId);
  }

  /** The expert can't make it (reason required — the customer sees it). Full refund of this service's deposit share. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':itemId/decline')
  @HttpCode(200)
  decline(
    @CurrentUser() user: UserPrincipal,
    @Param('itemId', { schema: uuid }) itemId: string,
    @Body({ schema: declineSchema }) body: z.infer<typeof declineSchema>,
  ) {
    return this.bookings.declineByExpert(user.id, itemId, body.reason);
  }
}


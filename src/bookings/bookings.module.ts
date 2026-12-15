import { Module } from '@nestjs/common';

import { AdminNavCountsController } from '../admin/nav-counts.admin.controller.js';
import { AdminBookingsController, AdminCouponsController } from './admin-bookings.controller.js';
import { BookingsController, ExpertBookingsController } from './bookings.controller.js';
import { BookingsService } from './bookings.service.js';
import { PricingService } from './pricing.service.js';
import { SlotHoldsService } from './slot-holds.service.js';

@Module({
  controllers: [BookingsController, ExpertBookingsController, AdminBookingsController, AdminCouponsController, AdminNavCountsController],
  providers: [BookingsService, PricingService, SlotHoldsService],
  exports: [BookingsService],
})
export class BookingsModule {}

import { Module } from '@nestjs/common';

import { AssistantModule } from '../assistant/assistant.module.js';
import { FilesModule } from '../files/files.module.js';
import { PaymentsModule } from '../payments/payments.module.js';

import { AdminAuditController, AdminUsersController } from './admins.admin.controller.js';
import { AdminBannersController } from './banners.admin.controller.js';
import { AdminCategoriesController } from './catalog.admin.controller.js';
import { AdminCommissionOffersController, AdminExpertExemptionsController } from './commission.admin.controller.js';
import { AdminCitiesController } from './cities.admin.controller.js';
import { AdminComplaintsController, AdminCustomersController, AdminReviewsController } from './customers.admin.controller.js';
import { AdminExpertsController, AdminJoinRequestsController } from './experts.admin.controller.js';
import { AdminInsightsController } from './insights.admin.controller.js';
import { AdminLoyaltyController } from './loyalty.admin.controller.js';
import { AdminNotificationsController } from './notifications.admin.controller.js';
import { AdminPenaltiesController } from './penalties.admin.controller.js';
import { AdminPhotosController } from './photos.admin.controller.js';
import { AdminReportsController } from './reports.admin.controller.js';
import { AdminCityStatsController, AdminDashboardController, AdminSettingsController } from './settings.admin.controller.js';

/** Admin dashboard API (audience "hawaa-admin"). Bookings, payments, withdrawals and coupons live in their own modules. */
@Module({
  imports: [FilesModule, AssistantModule, PaymentsModule],
  controllers: [
    AdminDashboardController,
    AdminInsightsController,
    AdminExpertsController,
    AdminPenaltiesController,
    AdminPhotosController,
    AdminReportsController,
    AdminJoinRequestsController,
    AdminCustomersController,
    AdminLoyaltyController,
    AdminNotificationsController,
    AdminComplaintsController,
    AdminReviewsController,
    AdminCitiesController,
    AdminCategoriesController,
    AdminCommissionOffersController,
    AdminExpertExemptionsController,
    AdminBannersController,
    AdminSettingsController,
    AdminCityStatsController,
    AdminUsersController,
    AdminAuditController,
  ],
})
export class AdminModule {}

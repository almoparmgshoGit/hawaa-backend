import { Module } from '@nestjs/common';

import { FilesModule } from '../files/files.module.js';
import { ExpertSelfService } from './expert-self.service.js';
import { ExpertsController, ExpertSelfController } from './experts.controller.js';
import { ExpertsService } from './experts.service.js';

@Module({
  imports: [FilesModule],
  controllers: [ExpertsController, ExpertSelfController],
  providers: [ExpertsService, ExpertSelfService],
  exports: [ExpertsService],
})
export class ExpertsModule {}

import { Module, Global } from '@nestjs/common';

import { FeatureController } from './controllers/FeatureController';
import { FeatureService } from './services/FeatureService';
import { ForecastAccessService } from './services/ForecastAccessService';

@Global()
@Module({
  providers: [FeatureService, ForecastAccessService],
  controllers: [FeatureController],
  exports: [FeatureService, ForecastAccessService],
})
export class FeatureModule {}

export { FeatureService, ForecastAccessService };
export { forecastPatch, type ForecastRecipient } from './services/ForecastAccessService';

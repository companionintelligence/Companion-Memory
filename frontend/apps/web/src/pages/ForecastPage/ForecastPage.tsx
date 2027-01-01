import { EmptyState, ErrorPage, forecastBuilt, LoadingPage, usePageTitle } from '@ci/common';
import { CloudSun } from '@ci/shadcn/icons';

import { type ForecastBucket, useForecastService, useWeekAheadService } from '@/api';
import { useFeatures } from '@/common/feature';
import { ForecastStrip, forecastFamily } from '@/components/ForecastStrip/ForecastStrip';
import { PageContent } from '@/components/layout';
import { WeekAhead } from '@/components/WeekAhead';
import { placeVisible } from '@/lib/forecastDisplay';

import { NextForecast } from './BranchialTree';
import { ForecastControls } from './ForecastControls';
import { CalibrationPanel, DivergenceHeatmapPanel, NextPlacesPanel } from './ForecastPanels';
import { FIRST_ISSUE_METHOD } from './heatmapModel';
import { OffScript } from './OffScript';
import { useForecastExtras } from './useForecastExtras';

const NO_BUCKETS: ForecastBucket[] = [];

export function ForecastPage() {
  usePageTitle('Forecast - Companion Memory');

  const { isFeatureEnabled } = useFeatures();
  const hbpeEnabled = isFeatureEnabled('hbpe');

  return (
    <PageContent className="md:pt-[max(0.75rem,env(safe-area-inset-top))]">
      {hbpeEnabled ? (
        <ForecastControls>
          <ForecastContent />
        </ForecastControls>
      ) : (
        <ForecastContent disabled />
      )}
    </PageContent>
  );
}

function ForecastContent({ disabled = false }: { disabled?: boolean }) {
  const hbpeEnabled = !disabled;
  const [{ data: forecast, loading, error, stalled }] = useForecastService();
  const { week, due } = useWeekAheadService();
  // Forecast and calibration arrive independently. A model switch must not
  // carry the previous family's agreement score or drift warning into the strip.
  const family = forecast && forecastBuilt(forecast) ? forecastFamily(forecast.modelVersion) : null;
  const extras = useForecastExtras(family);
  const places = extras.places.filter(placeVisible);
  const historyDays = family
    ? extras.historyDays
        .map((day) => ({ ...day, buckets: day.buckets.filter((slot) => slot.modelFamily === family) }))
        .filter((day) => day.buckets.length > 0)
    : [];
  const latest = extras.calibration?.latest;
  const compatible = latest?.scoringMethod == null || latest.scoringMethod === FIRST_ISSUE_METHOD;
  const score = family && forecastFamily(latest?.modelVersion) === family ? latest : null;

  return (
    <>
      {!hbpeEnabled ? (
        <div className="relative min-h-60 flex-1">
          <EmptyState icon={<CloudSun size={48} />} message="Forecast is off for this workspace." />
        </div>
      ) : loading && !forecast ? (
        <LoadingPage />
      ) : error && !forecast ? (
        <ErrorPage error={error} />
      ) : !forecast ? (
        // Reached only once hbpeEnabled is true and no error was thrown — the
        // resolver's try/catch (ForecastResolver.ts) swallows a real HBPE
        // failure and returns null either way. A genuinely untrained model
        // does not land here: it returns real data with
        // systemStatus: 'COLD_START' instead of a null forecast. So this is
        // always a failed/unreachable call, never "not started yet" — the
        // copy has to say that rather than point at Add → Predict.
        <div className="relative min-h-60 flex-1">
          <EmptyState
            icon={<CloudSun size={48} />}
            message="Couldn’t reach the forecasting service just now. Try again shortly."
          />
        </div>
      ) : (
        <div className="flex flex-col gap-6" data-testid="tomorrows-forecast">
          <div>
            <h2 className="text-2xl font-bold text-foreground">Tomorrow’s Forecast</h2>
            <ForecastStrip
              buckets={forecast.buckets}
              generatedAt={forecast.generatedAt}
              systemStatus={forecast.systemStatus}
              stalled={stalled}
              stillLearning={forecast.stillLearning}
              modelVersion={forecast.modelVersion}
              pipelineEtaSeconds={forecast.pipelineEtaSeconds}
              pipelineDetail={forecast.pipelineDetail}
            />
          </div>
          <NextForecast />
          <OffScript historyDays={historyDays} drift={compatible && Boolean(score?.driftFlag)} />
          <WeekAhead week={week} due={due} />
          {places.length > 0 ? <NextPlacesPanel places={places} /> : null}
          <div
            className="flex flex-col gap-6"
            style={{
              contentVisibility: 'auto',
              containIntrinsicSize: 'auto none auto 220px',
            }}
          >
            {family && extras.calibration ? <CalibrationPanel family={family} score={score ?? null} /> : null}
            {/* The starter prior names one class for every slot. Like the
                  strip, the heatmap's forecast row waits for a built forecast. */}
            <DivergenceHeatmapPanel
              family={family}
              historyDays={historyDays}
              buckets={forecastBuilt(forecast) ? forecast.buckets : NO_BUCKETS}
            />
          </div>
        </div>
      )}
    </>
  );
}

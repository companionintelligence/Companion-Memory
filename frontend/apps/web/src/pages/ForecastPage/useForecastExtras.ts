import { gql } from '@apollo/client';
import { useQuery } from '@apollo/client/react';

import type { GetForecastExtrasQuery, GetForecastExtrasQueryVariables } from '@/graphql/graphql';

const GET_FORECAST_EXTRAS = gql`
  query GetForecastExtras($modelFamily: String, $withHistory: Boolean!) {
    placeForecast(k: 5) {
      lat
      lng
      visits
      share
      label
      probability
      backoffLevel
    }
    predictionCalibration(limit: 14) {
      basis
      latest {
        l0Top1Acc
        ece
        driftFlag
        modelVersion
        nBuckets
        scoringMethod
        issuedDecisionCount
        issuedDecisionAgreement
      }
    }
    forecastHistory(days: 5, modelFamily: $modelFamily) @include(if: $withHistory) {
      date
      buckets {
        bucketIndex
        predictedL0 {
          label
          probability
        }
        actualL0
        modelFamily
        issuedL0
        decisionPolicy
      }
    }
  }
`;

export function useForecastExtras(modelFamily: string | null) {
  const { data, loading } = useQuery<GetForecastExtrasQuery, GetForecastExtrasQueryVariables>(
    GET_FORECAST_EXTRAS,
    {
      errorPolicy: 'all',
      variables: { modelFamily, withHistory: modelFamily != null },
    },
  );

  return {
    loading,
    places: data?.placeForecast ?? [],
    calibration: data?.predictionCalibration ?? null,
    historyDays: data?.forecastHistory ?? [],
  };
}

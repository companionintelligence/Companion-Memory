import { useEffect, useState } from 'react';

import { useQuery } from '@apollo/client/react';
import { useLocation } from 'react-router-dom';

import { useFeatures } from '@/common/feature';
import { GET_CONNECTIONS } from '@/components/connect/ConnectedAccountsSection';
import { useImportApi } from '@/pages/ImportPage/useImportApi';

import { useDevices } from './useDevices';

export interface SourceCounts {
  readonly connections: number;
  /** All import runs in the signed-in user's history. */
  readonly imports: number;
  /** An older server returned a full page and cannot report an exact count. */
  readonly importsLowerBound?: boolean;
  /** Browsers and machines that have registered with this appliance. */
  readonly devices: number;
  /**
   * Nothing has ever fed this appliance — no connection, no import, no device.
   *
   * Deliberately false until all counts have actually come back. A page that
   * renders its first-run state during the first paint and then swaps it for a
   * populated one flashes "you have nothing" at someone who has plenty.
   */
  readonly isFirstRun: boolean;
  readonly loading: boolean;
}

/**
 * Gather the counts for the three source tiles across GraphQL and REST.
 */
export function useSourceCounts(): SourceCounts {
  const { isFeatureEnabled } = useFeatures();
  const importEnabled = isFeatureEnabled('import.page');

  const api = useImportApi();
  const { data, loading: connectionsLoading } = useQuery(GET_CONNECTIONS);
  const { devices, loading: devicesLoading } = useDevices();

  const [imports, setImports] = useState<{ count: number; lowerBound: boolean } | null>(null);

  // `/sources/:half?` is ONE route, so crossing between paths does not remount
  // this page. Without a reason to re-ask, the count fetched on arrival would
  // outlive the thing it counts: run an import, cross back to the connect path,
  // and the tiles would still be in their "nothing has ever fed this appliance"
  // first-run state. Every crossing is a cheap, well-timed moment to re-ask.
  const { pathname } = useLocation();

  useEffect(() => {
    if (!importEnabled) {
      setImports({ count: 0, lowerBound: false });

      return;
    }

    if (!api.ready) {
      return;
    }

    let cancelled = false;

    void api
      .countRuns()
      .then((result) => {
        if (!cancelled) {
          setImports(result);
        }
      })
      .catch(() => {
        // An unreachable import API is not evidence that nothing was ever
        // imported, so this stays `null` and `isFirstRun` stays false: the
        // page shows its compact form rather than telling someone with a
        // decade of Takeout that they have nothing.
        if (!cancelled) {
          setImports(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [api, importEnabled, pathname]);

  const connections = data?.connections.totalCount ?? 0;
  const loading = connectionsLoading || devicesLoading || imports === null;

  return {
    connections,
    imports: imports?.count ?? 0,
    importsLowerBound: imports?.lowerBound ?? false,
    devices: devices.length,
    isFirstRun: !loading && connections === 0 && imports?.count === 0 && devices.length === 0,
    loading,
  };
}

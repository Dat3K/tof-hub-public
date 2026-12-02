'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import type { SiteVersionStatusData } from './types';
import { VERSION_STATUS_STRINGS } from './strings';
import { getSnapshotVersionStatusCached, getVersionStatusCached, _resetVersionStatusCache } from './loader';
import { createLocaleCopies } from '@tof-hub/i18n';

const DEFAULT_LOADING_STATE: SiteVersionStatusData = {
  state: 'loading',
  datasetVersion: null,
  globalVersion: null,
  isCurrent: null,
  updateAvailable: false,
  exportedAt: null,
  formattedExportDate: createLocaleCopies({ en: '—', ru: '—' }),
  sources: [],
  sourceBranch: createLocaleCopies({ en: '—', ru: '—' }),
  checkedAt: null,
  labels: VERSION_STATUS_STRINGS,
};

export function useVersionStatus(initialData?: Partial<SiteVersionStatusData>) {
  const [status, setStatus] = useState<SiteVersionStatusData>(() => {
    if (initialData && initialData.state) {
      return {
        ...DEFAULT_LOADING_STATE,
        ...initialData,
        labels: VERSION_STATUS_STRINGS,
      } as SiteVersionStatusData;
    }
    return DEFAULT_LOADING_STATE;
  });

  const [isLoading, setIsLoading] = useState<boolean>(!initialData?.state || initialData.state === 'loading');
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestId.current;
    setIsLoading(true);
    try {
      const snapshot = await getSnapshotVersionStatusCached();
      if (request !== requestId.current) return;
      setStatus(snapshot);
      const data = await getVersionStatusCached();
      if (request === requestId.current) setStatus(data);
    } catch {
      if (request === requestId.current) setStatus(previous => ({...previous, state: 'unavailable'}));
    } finally {
      if (request === requestId.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    // If already seeded with resolved data, avoid re-fetching
    if (initialData?.state && initialData.state !== 'loading') {
      return;
    }
    void load();
    return () => { requestId.current++; };
  }, [load, initialData?.state]);

  const reload = useCallback(async () => {
    _resetVersionStatusCache();
    await load();
  }, [load]);

  return {
    status,
    isLoading,
    isCurrent: status.isCurrent,
    updateAvailable: status.updateAvailable,
    reload,
  };
}

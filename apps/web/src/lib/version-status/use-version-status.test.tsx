import {act, cleanup, renderHook, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {getSnapshotVersionStatusCached, getVersionStatusCached, _resetVersionStatusCache} from './loader';
import {useVersionStatus} from './use-version-status';

const manifest = {gameVersion:'6.5.14',snapshot:{version:'6.5.14',exportedAt:'2026-11-25T17:55:58.546Z',sources:[]}};

beforeEach(() => _resetVersionStatusCache());
afterEach(() => {cleanup();vi.unstubAllGlobals();});

it('shows static version and date while the comparison is pending, retaining them when it fails', async () => {
  let release!: () => void;
  const pending = new Promise<Response>(resolve => {release = () => resolve(new Response(null,{status:503}));});
  const fetcher = vi.fn((url:string) => url.endsWith('/release-manifest.json')
    ? Promise.resolve(Response.json(manifest))
    : url.startsWith('/api/') ? pending : Promise.resolve(new Response(null,{status:503})));
  vi.stubGlobal('fetch',fetcher);
  const {result} = renderHook(() => useVersionStatus());
  await waitFor(() => expect(result.current.status.datasetVersion).toBe('6.5.14'));
  expect(result.current.status.formattedExportDate.en).toContain('25 Nov 2026');
  expect(result.current.isLoading).toBe(true);
  expect(result.current.isCurrent).toBeNull();
  await act(async () => release());
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.status.datasetVersion).toBe('6.5.14');
  expect(result.current.status.exportedAt).toBe(manifest.snapshot.exportedAt);
  expect(result.current.status.state).toBe('unavailable');
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/release-manifest.json'))).toHaveLength(1);
});

it('keeps known snapshot provenance when comparison data cannot be parsed', async () => {
  vi.stubGlobal('fetch',vi.fn((url:string) => Promise.resolve(Response.json(
    url.endsWith('/release-manifest.json') ? manifest : {invalid:true},
  ))));
  const snapshot = await getSnapshotVersionStatusCached();
  const compared = await getVersionStatusCached();
  expect(snapshot.datasetVersion).toBe('6.5.14');
  expect(compared.datasetVersion).toBe(snapshot.datasetVersion);
  expect(compared.exportedAt).toBe(snapshot.exportedAt);
  expect(compared.isCurrent).toBeNull();
});

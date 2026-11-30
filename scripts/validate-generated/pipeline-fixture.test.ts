import { describe, it, expect } from 'vitest';
import { REPRESENTATIVE_FIXTURE_ASSETS } from './pipeline-fixture';
import { resolveGameAsset, gameAssetSources } from '@tof-hub/game-assets';

describe('Pipeline Fixture Proof & Safety Verification', () => {
  it('correctly resolves and normalizes all 7 representative asset paths', () => {
    expect(REPRESENTATIVE_FIXTURE_ASSETS).toHaveLength(7);

    for (const item of REPRESENTATIVE_FIXTURE_ASSETS) {
      const webpRes = resolveGameAsset(item.sourceAssetPath, 'webp');
      const pngRes = resolveGameAsset(item.sourceAssetPath, 'png');
      const sources = gameAssetSources(item.sourceAssetPath);

      expect(webpRes.url).toBe(item.resolvedWebpUrl);
      expect(webpRes.isFallback).toBe(false);

      expect(pngRes.url).toBe(item.resolvedPngUrl);
      expect(pngRes.isFallback).toBe(false);

      expect(sources.webp).toBe(item.resolvedWebpUrl);
      expect(sources.png).toBe(item.resolvedPngUrl);
    }
  });
});

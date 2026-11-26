import fs from 'node:fs';
import path from 'node:path';
import { withGameLocalizationSource } from '../../../scripts/game-processors/processors/game-source-reader';
import { normalizeGameData } from '../../../scripts/lib/pipeline-api.cjs';

/** Separate process gives each culture its own JS thread, heap and normalizer caches. */
async function main(rawDir: string, workDir: string, localizationFile: string, locale: string): Promise<void> {
  const publicDir = path.join(workDir, 'public');
  const gameData = path.join(publicDir, 'game-data');
  await withGameLocalizationSource(localizationFile, () => normalizeGameData({
    legacySourceDir: path.join(workDir, 'stage'),
    rawSourceDir: rawDir,
    publicOutputDir: gameData,
    normalizedOutputDir: path.join(workDir, 'normalized'),
    stagingDir: path.join(workDir, 'normalized-staging'),
    emitCoreAndOverlays: false,
    emitChangelogBaselines: false,
    localeProjection: true,
  }), locale);
  // The generator entrypoints also read these catalogs by their legacy paths.
  for (const file of ['comp.json', 'tools/data/catalog.json']) {
    const target = path.join(publicDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(gameData, file), target);
  }
}

if (require.main === module) {
  const [rawDir, workDir, localizationFile, locale] = process.argv.slice(2);
  main(rawDir, workDir, localizationFile, locale).catch(error => {
    console.error(`[PIPELINE] Locale ${locale} normalization failed:`, error);
    process.exitCode = 1;
  });
}

# Raid ranking snapshot selection

`packages/game-domain/src/encounters/raid-rankings.ts` selects a complete
region/season snapshot for presentation instead of merging rows from different
observations. A board marked `raw.snapshotPolicy: "latest"` can replace an older
nonempty board with a newer empty response. Legacy partial empty observations
without that explicit policy retain their existing selection behavior.

`scripts/lib/raid-rankings.cjs` preserves the explicit policy on imported boards.
No season, region, time conversion or game value is inferred by this change.
Coverage: `packages/game-domain/src/encounters/raid-rankings.test.ts`.

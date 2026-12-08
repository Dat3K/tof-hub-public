# Taiwan S16 observation — 2026-12-08

The maintained raid dataset was updated with a 24-team Taiwan S16 observation,
received 2026-12-08 08:57:01 UTC from Taiwan Live resource version 6.5.3.
The game screenshot explicitly displays S16; the first three exact durations
are 48.426, 63.808 and 94.771 seconds. This is a partial observation, not proof
of complete pagination or final seasonal results.

Region was corroborated by participant RoleID origin servers in the official
server catalog. A numeric backend label does not establish geography and the
rank-key suffix does not establish the season. Missing original gear fields are
unrelated to these raid observations.

Public self-hosting consumes its own normalized `RaidRankingDatasetSchema`
JSON, without the private collector. To generate the Handbook and runtime
shards from an authorized normalized snapshot, set `TOF_RAID_RANKINGS_FILE`
to that file and run the existing `scripts/generators/build-handbook.cjs`
with `--raid-rankings-only`, then repeat with `--check`. Generated game data
and private packet captures are not published in the public source repository.

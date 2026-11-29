-- Keep the non-empty gear predicate in the index so ranking counts can use an
-- index-only scan instead of fetching the large gear_ids arrays from the heap.
-- One statement: CONCURRENTLY must run outside a migration transaction block.
CREATE INDEX CONCURRENTLY "player_scores_nonempty_count_idx"
ON "player_scores" ("track", "region", "player_id")
WHERE NOT ("gear_ids" = ARRAY[]::TEXT[]);

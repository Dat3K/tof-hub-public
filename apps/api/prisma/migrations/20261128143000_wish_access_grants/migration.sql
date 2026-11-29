BEGIN;
-- Private authoritative grants. Neither table belongs in logical publication.
CREATE TABLE wish_access_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  ready BOOLEAN NOT NULL DEFAULT false,
  source_sha256 TEXT,
  imported_profiles INTEGER NOT NULL DEFAULT 0 CHECK (imported_profiles>=0),
  initialized_at TIMESTAMPTZ(3)
);
INSERT INTO wish_access_state(singleton) VALUES(true);
CREATE TABLE wish_access_grants (
  profile_id TEXT PRIMARY KEY CHECK (profile_id ~ '^import-[a-f0-9]{32}$'),
  grants JSONB NOT NULL CHECK (jsonb_typeof(grants)='object'),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
COMMIT;

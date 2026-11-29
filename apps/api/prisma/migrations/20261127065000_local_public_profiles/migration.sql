BEGIN;
-- Signed capture text must remain byte-for-byte intact. These read-only views
-- expose already-public saved profiles from the node's selected Core replica.
CREATE VIEW ranking_read.build_profiles AS SELECT * FROM public.build_profiles;
CREATE VIEW ranking_read.mmo_build_profiles AS SELECT * FROM public.mmo_build_profiles;
COMMIT;

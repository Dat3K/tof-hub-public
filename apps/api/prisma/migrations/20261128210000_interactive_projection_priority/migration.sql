BEGIN;
-- Return only event IDs, never job identities, payloads or requester metadata.
-- The replica asks Core for urgency without copying the private queue ledger.
CREATE FUNCTION pending_interactive_projection_events()
RETURNS TABLE(id UUID) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT e.id FROM public.core_projection_events e
  WHERE EXISTS(SELECT 1 FROM public.queue_projection_requirements r
    JOIN public.queue_jobs j ON j.id=r.job_id
    WHERE r.event_id=e.id AND j.kind IN ('build-import','build-profile')
      AND j.state IN ('processing','projecting'))
  ORDER BY e.sequence LIMIT 20
$$;
REVOKE ALL ON FUNCTION pending_interactive_projection_events() FROM PUBLIC;
COMMIT;

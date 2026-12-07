-- A workspace deletion cascades through both incident records and memberships.
-- Check their cross-links after the cascade completes.
ALTER TABLE incidents
  ALTER CONSTRAINT incidents_organization_id_reporter_id_fkey DEFERRABLE INITIALLY DEFERRED,
  ALTER CONSTRAINT incidents_organization_id_assignee_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE incident_comments
  ALTER CONSTRAINT incident_comments_organization_id_author_id_fkey DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE incident_events
  ALTER CONSTRAINT incident_events_organization_id_actor_id_fkey DEFERRABLE INITIALLY DEFERRED;

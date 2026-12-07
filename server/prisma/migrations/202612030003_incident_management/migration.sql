CREATE TYPE incident_status AS ENUM ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');
CREATE TYPE incident_priority AS ENUM ('P1', 'P2', 'P3', 'P4');
CREATE TYPE incident_category AS ENUM ('ACCESS', 'HARDWARE', 'SOFTWARE', 'NETWORK', 'OTHER');
CREATE TYPE incident_visibility AS ENUM ('PUBLIC', 'INTERNAL');
CREATE TYPE incident_event_type AS ENUM ('CREATED', 'DETAILS_CHANGED', 'CLASSIFICATION_CHANGED',
  'ASSIGNMENT_CHANGED', 'STATUS_CHANGED', 'COMMENT_ADDED', 'INTERNAL_NOTE_ADDED');

CREATE TABLE incident_counters (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  next_number integer NOT NULL CHECK (next_number > 0)
);
CREATE TABLE incidents (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  title text NOT NULL,
  description text NOT NULL,
  reporter_id uuid NOT NULL,
  assignee_id uuid,
  priority incident_priority NOT NULL DEFAULT 'P3',
  category incident_category NOT NULL DEFAULT 'OTHER',
  status incident_status NOT NULL DEFAULT 'OPEN',
  resolution text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, number),
  FOREIGN KEY (organization_id, reporter_id) REFERENCES memberships(organization_id, user_id) ON UPDATE CASCADE,
  FOREIGN KEY (organization_id, assignee_id) REFERENCES memberships(organization_id, user_id) ON UPDATE CASCADE,
  CHECK (status NOT IN ('RESOLVED', 'CLOSED') OR (resolution IS NOT NULL AND length(btrim(resolution)) > 0))
);
CREATE INDEX incidents_organization_id_reporter_id_number_idx ON incidents(organization_id, reporter_id, number);

CREATE TABLE incident_comments (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  author_id uuid NOT NULL,
  body text NOT NULL,
  visibility incident_visibility NOT NULL DEFAULT 'PUBLIC',
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id, incident_id) REFERENCES incidents(organization_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (organization_id, author_id) REFERENCES memberships(organization_id, user_id) ON UPDATE CASCADE
);
CREATE INDEX incident_comments_org_incident_cursor_idx ON incident_comments(organization_id, incident_id, created_at, id);

CREATE TABLE incident_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  type incident_event_type NOT NULL,
  visibility incident_visibility NOT NULL,
  details jsonb NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id, incident_id) REFERENCES incidents(organization_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (organization_id, actor_id) REFERENCES memberships(organization_id, user_id) ON UPDATE CASCADE
);
CREATE INDEX incident_events_org_incident_cursor_idx ON incident_events(organization_id, incident_id, created_at, id);

-- Policies derive the role from the caller's own active membership.
CREATE FUNCTION incident_workspace() RETURNS uuid LANGUAGE sql STABLE
  SET search_path = pg_catalog, public AS $$
  SELECT NULLIF(current_setting('resolveiq.workspace_id', true), '')::uuid
$$;
CREATE FUNCTION incident_actor() RETURNS uuid LANGUAGE sql STABLE
  SET search_path = pg_catalog, public AS $$
  SELECT NULLIF(current_setting('resolveiq.user_id', true), '')::uuid
$$;
CREATE FUNCTION incident_role() RETURNS public.workspace_role LANGUAGE sql STABLE
  SET search_path = pg_catalog, public AS $$
  SELECT m.role FROM public.memberships m
  WHERE m.organization_id = public.incident_workspace()
    AND m.user_id = public.incident_actor() AND m.active
$$;
REVOKE ALL ON FUNCTION incident_workspace(), incident_actor(), incident_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION incident_workspace(), incident_actor(), incident_role() TO resolveiq_app;

ALTER TABLE incident_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_counters FORCE ROW LEVEL SECURITY;
ALTER TABLE incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE incidents FORCE ROW LEVEL SECURITY;
ALTER TABLE incident_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_comments FORCE ROW LEVEL SECURITY;
ALTER TABLE incident_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_events FORCE ROW LEVEL SECURITY;

CREATE POLICY counter_scope ON incident_counters USING (
  organization_id = incident_workspace() AND incident_role() IS NOT NULL
) WITH CHECK (
  organization_id = incident_workspace() AND incident_role() IS NOT NULL
);
CREATE POLICY incident_read ON incidents FOR SELECT USING (
  organization_id = incident_workspace()
    AND (incident_role() IN ('ADMIN', 'AGENT') OR (incident_role() = 'REPORTER' AND reporter_id = incident_actor()))
);
CREATE POLICY incident_insert ON incidents FOR INSERT WITH CHECK (
  organization_id = incident_workspace() AND incident_role() IS NOT NULL AND reporter_id = incident_actor()
    AND status = 'OPEN' AND priority = 'P3' AND category = 'OTHER' AND assignee_id IS NULL
    AND resolution IS NULL AND version = 1
);
CREATE POLICY incident_update ON incidents FOR UPDATE USING (
  organization_id = incident_workspace() AND incident_role() IN ('ADMIN', 'AGENT')
) WITH CHECK (
  organization_id = incident_workspace() AND incident_role() IN ('ADMIN', 'AGENT')
);
CREATE POLICY comment_read ON incident_comments FOR SELECT USING (
  organization_id = incident_workspace()
    AND (visibility = 'PUBLIC' OR incident_role() IN ('ADMIN', 'AGENT'))
    AND EXISTS (SELECT 1 FROM incidents i WHERE i.organization_id = incident_comments.organization_id AND i.id = incident_comments.incident_id)
);
CREATE POLICY comment_insert ON incident_comments FOR INSERT WITH CHECK (
  organization_id = incident_workspace() AND author_id = incident_actor()
    AND (visibility = 'PUBLIC' OR incident_role() IN ('ADMIN', 'AGENT'))
    AND EXISTS (SELECT 1 FROM incidents i WHERE i.organization_id = incident_comments.organization_id AND i.id = incident_comments.incident_id)
);
CREATE POLICY event_read ON incident_events FOR SELECT USING (
  organization_id = incident_workspace()
    AND (visibility = 'PUBLIC' OR incident_role() IN ('ADMIN', 'AGENT'))
    AND EXISTS (SELECT 1 FROM incidents i WHERE i.organization_id = incident_events.organization_id AND i.id = incident_events.incident_id)
);
CREATE POLICY event_insert ON incident_events FOR INSERT WITH CHECK (
  organization_id = incident_workspace() AND actor_id = incident_actor()
    AND (incident_role() IN ('ADMIN', 'AGENT') OR (visibility = 'PUBLIC' AND type IN ('CREATED', 'COMMENT_ADDED')))
    AND EXISTS (SELECT 1 FROM incidents i WHERE i.organization_id = incident_events.organization_id AND i.id = incident_events.incident_id)
);
ALTER TABLE incident_events ADD CHECK (
  (visibility = 'PUBLIC' AND type IN ('CREATED', 'COMMENT_ADDED', 'STATUS_CHANGED')) OR
  (visibility = 'INTERNAL' AND type IN ('DETAILS_CHANGED', 'CLASSIFICATION_CHANGED', 'ASSIGNMENT_CHANGED', 'INTERNAL_NOTE_ADDED'))
);
GRANT SELECT, INSERT, UPDATE (next_number) ON incident_counters TO resolveiq_app;
GRANT SELECT, INSERT ON incidents TO resolveiq_app;
GRANT UPDATE (title, description, assignee_id, priority, category, status, resolution, version, updated_at) ON incidents TO resolveiq_app;
GRANT SELECT, INSERT ON incident_comments, incident_events TO resolveiq_app;

-- FORCE RLS still applies to the function owner. These extra read policies are
-- only for the migration role that owns this tightly scoped projection.
CREATE POLICY incident_roster_owner_memberships ON memberships FOR SELECT TO CURRENT_USER
  USING (organization_id = public.incident_workspace());
CREATE POLICY incident_roster_owner_users ON users FOR SELECT TO CURRENT_USER
  USING (EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.organization_id = public.incident_workspace() AND m.user_id = users.id
      AND m.active AND m.role IN ('ADMIN', 'AGENT')
  ));

CREATE FUNCTION incident_assignees() RETURNS TABLE (id uuid, display_name text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public AS $$
  SELECT u.id, u.display_name
  FROM public.memberships m JOIN public.users u ON u.id = m.user_id
  WHERE m.organization_id = public.incident_workspace()
    AND m.active AND m.role IN ('ADMIN', 'AGENT')
    AND public.incident_role() IN ('ADMIN', 'AGENT')
  ORDER BY u.display_name, u.id
$$;
REVOKE ALL ON FUNCTION incident_assignees() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION incident_assignees() TO resolveiq_app;

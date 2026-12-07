CREATE TABLE organizations (
  id uuid PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE workspace_settings (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  time_zone text NOT NULL DEFAULT 'UTC'
);

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE workspace_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_settings FORCE ROW LEVEL SECURITY;

-- Missing or cleared transaction context matches no workspace.
CREATE POLICY organization_scope ON organizations
  USING (id = NULLIF(current_setting('resolveiq.workspace_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('resolveiq.workspace_id', true), '')::uuid);

CREATE POLICY settings_scope ON workspace_settings
  USING (organization_id = NULLIF(current_setting('resolveiq.workspace_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('resolveiq.workspace_id', true), '')::uuid);

GRANT USAGE ON SCHEMA public TO resolveiq_app;
GRANT SELECT ON organizations TO resolveiq_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_settings TO resolveiq_app;

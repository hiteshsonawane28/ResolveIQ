CREATE TYPE workspace_role AS ENUM ('ADMIN', 'AGENT', 'REPORTER');

CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_hash text NOT NULL
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE INDEX sessions_user_id_idx ON sessions(user_id);

CREATE TABLE memberships (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  role workspace_role NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (organization_id, user_id)
);

CREATE INDEX memberships_user_id_idx ON memberships(user_id);

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

CREATE POLICY users_read ON users FOR SELECT USING (
  id = NULLIF(current_setting('resolveiq.user_id', true), '')::uuid
  OR email = NULLIF(current_setting('resolveiq.email', true), '')
);
CREATE POLICY users_register ON users FOR INSERT WITH CHECK (
  email = NULLIF(current_setting('resolveiq.email', true), '')
);
-- The migration login can remove local integration-test identities by their scoped ID.
CREATE POLICY users_owner_delete ON users FOR DELETE USING (
  id = NULLIF(current_setting('resolveiq.user_id', true), '')::uuid
);

CREATE POLICY session_owner ON sessions USING (
  user_id = NULLIF(current_setting('resolveiq.user_id', true), '')::uuid
) WITH CHECK (
  user_id = NULLIF(current_setting('resolveiq.user_id', true), '')::uuid
);

CREATE POLICY memberships_read ON memberships FOR SELECT USING (
  user_id = NULLIF(current_setting('resolveiq.user_id', true), '')::uuid
);
CREATE POLICY memberships_create ON memberships FOR INSERT WITH CHECK (
  organization_id = NULLIF(current_setting('resolveiq.workspace_id', true), '')::uuid
);

GRANT SELECT, INSERT ON users TO resolveiq_app;
GRANT SELECT, INSERT ON sessions TO resolveiq_app;
GRANT UPDATE (revoked_at) ON sessions TO resolveiq_app;
GRANT SELECT, INSERT ON memberships TO resolveiq_app;
GRANT INSERT ON organizations TO resolveiq_app;

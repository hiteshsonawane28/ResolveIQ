BEGIN;

SET LOCAL search_path = pg_catalog, pg_temp;
DO $guard$
DECLARE
  sensitive constant text[] := ARRAY['session_replication_role','allow_system_table_mods','dynamic_library_path',
    'session_preload_libraries','shared_preload_libraries','archive_command','restore_command'];
  -- PostgreSQL 18 pg_proc.dat input types, including defaulted arguments.
  restricted constant oid[] := ARRAY[
    'pg_catalog.pg_read_file(text)'::regprocedure::oid,
    'pg_catalog.pg_read_file(text,bool)'::regprocedure::oid,
    'pg_catalog.pg_read_file(text,int8,int8)'::regprocedure::oid,
    'pg_catalog.pg_read_file(text,int8,int8,bool)'::regprocedure::oid,
    'pg_catalog.pg_read_binary_file(text)'::regprocedure::oid,
    'pg_catalog.pg_read_binary_file(text,bool)'::regprocedure::oid,
    'pg_catalog.pg_read_binary_file(text,int8,int8)'::regprocedure::oid,
    'pg_catalog.pg_read_binary_file(text,int8,int8,bool)'::regprocedure::oid,
    'pg_catalog.pg_stat_file(text)'::regprocedure::oid,
    'pg_catalog.pg_stat_file(text,bool)'::regprocedure::oid,
    'pg_catalog.pg_ls_dir(text)'::regprocedure::oid,
    'pg_catalog.pg_ls_dir(text,bool,bool)'::regprocedure::oid,
    'pg_catalog.lo_import(text)'::regprocedure::oid,
    'pg_catalog.lo_import(text,oid)'::regprocedure::oid,
    'pg_catalog.lo_export(oid,text)'::regprocedure::oid,
    'pg_catalog.pg_reload_conf()'::regprocedure::oid,
    'pg_catalog.pg_rotate_logfile()'::regprocedure::oid,
    'pg_catalog.pg_switch_wal()'::regprocedure::oid,
    'pg_catalog.pg_wal_replay_pause()'::regprocedure::oid,
    'pg_catalog.pg_wal_replay_resume()'::regprocedure::oid,
    'pg_catalog.pg_promote(bool,int4)'::regprocedure::oid];
  gated constant oid[] := ARRAY[
    'pg_catalog.pg_cancel_backend(int4)'::regprocedure::oid,
    'pg_catalog.pg_terminate_backend(int4,int8)'::regprocedure::oid,
    'pg_catalog.pg_create_physical_replication_slot(name,bool,bool)'::regprocedure::oid,
    'pg_catalog.pg_create_logical_replication_slot(name,name,bool,bool,bool)'::regprocedure::oid,
    'pg_catalog.pg_drop_replication_slot(name)'::regprocedure::oid,
    'pg_catalog.pg_replication_slot_advance(name,pg_lsn)'::regprocedure::oid];
  principal oid;
  setting_name text;
  routine oid;
  managed_owner oid; -- NULL keeps the strict non-hosted profile.
BEGIN
  IF current_setting('server_version_num')::integer / 10000 IS DISTINCT FROM 18 THEN
    RAISE EXCEPTION 'Replay policy requires PostgreSQL 18';
  END IF;
  IF current_user <> 'resolveiq_migrate' OR session_user <> 'resolveiq_migrate' THEN
    RAISE EXCEPTION 'Replay migration requires the dedicated migration login';
  END IF;
  IF (SELECT count(*) FROM pg_roles
      WHERE rolname IN ('resolveiq_migrate', 'resolveiq_app')
        AND rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) <> 2 THEN
    RAISE EXCEPTION 'Missing or privileged replay principal';
  END IF;
  -- The hosted launcher pins the direct TLS endpoint and deployment IDs.
  -- SQL checks the independently observed catalog identity, not client GUCs.
  IF current_database() = 'neondb' THEN
    SELECT owner_role.oid INTO STRICT managed_owner
    FROM pg_database d
    JOIN pg_roles owner_role ON owner_role.oid = d.datdba
    JOIN pg_roles provider ON provider.rolname = 'neon_superuser'
    JOIN pg_namespace pub ON pub.nspname = 'public'
    JOIN pg_namespace sys ON sys.nspname = 'pg_catalog'
    WHERE d.datname = current_database()
      AND owner_role.oid = 16393 AND owner_role.rolname = 'neondb_owner'
      AND NOT owner_role.rolsuper AND NOT provider.rolcanlogin
      AND sys.nspowner = 10 AND pg_get_userbyid(sys.nspowner) = 'cloud_admin'
      AND pub.nspowner = 'pg_database_owner'::regrole
      AND EXISTS (SELECT FROM pg_auth_members m
        WHERE m.member = owner_role.oid AND m.roleid = provider.oid
          AND NOT m.admin_option AND m.inherit_option AND m.set_option);

    -- Exactly one observed ADMIN-only edge per login. Reject additional
    -- grantors, other members and effective access through alternate paths.
    IF (SELECT count(*) FROM pg_auth_members m
        WHERE m.roleid IN ('resolveiq_app'::regrole, 'resolveiq_migrate'::regrole)) <> 2 THEN
      RAISE EXCEPTION 'Unexpected Neon reverse membership inventory';
    END IF;
    FOREACH principal IN ARRAY ARRAY['resolveiq_app'::regrole::oid, 'resolveiq_migrate'::regrole::oid] LOOP
      IF NOT EXISTS (SELECT FROM pg_auth_members m
          WHERE m.roleid = principal AND m.member = managed_owner
            AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option)
        OR pg_has_role(managed_owner, principal, 'SET') IS DISTINCT FROM false
        OR pg_has_role(managed_owner, principal, 'USAGE') IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'Expected only Neon owner administration of each login';
      END IF;
    END LOOP;
  END IF;

  -- Dedicated logins: no explicit membership, even a currently dormant
  -- grant. MEMBER checks transitive reachability, not effective USAGE or SET.
  IF EXISTS (
    SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
    WHERE r.rolname IN ('resolveiq_app','resolveiq_migrate')
      AND (m.admin_option OR m.set_option OR m.inherit_option)
  ) OR EXISTS (
    SELECT FROM pg_roles p CROSS JOIN pg_roles r
    WHERE p.rolname IN ('resolveiq_app','resolveiq_migrate') AND r.oid <> p.oid
      AND pg_has_role(p.oid, r.oid, 'MEMBER')
      AND NOT (p.rolname = 'resolveiq_migrate' AND r.rolname = 'pg_database_owner'
        AND p.oid = (SELECT datdba FROM pg_database WHERE datname = current_database()))
  ) OR EXISTS (
    SELECT FROM pg_roles r WHERE NOT r.rolsuper AND r.oid IS DISTINCT FROM managed_owner
      AND r.rolname NOT IN ('resolveiq_app', 'resolveiq_migrate')
      AND (pg_has_role(r.oid, 'resolveiq_migrate', 'MEMBER')
        OR pg_has_role(r.oid, 'resolveiq_app', 'MEMBER'))
  ) THEN
    RAISE EXCEPTION 'Unapproved replay role membership or administration path';
  END IF;

  -- Only the verified managed profile adds a database owner. The existing
  -- schema and database privilege restrictions still apply to both logins.
  IF NOT EXISTS (
    SELECT FROM pg_database d
    JOIN pg_namespace pub ON pub.nspname = 'public'
    JOIN pg_namespace sys ON sys.nspname = 'pg_catalog'
    JOIN pg_roles root ON root.oid = sys.nspowner
    WHERE d.datname = current_database() AND root.oid = 10 AND root.rolsuper
      AND (d.datdba IN (root.oid, 'resolveiq_migrate'::regrole) OR d.datdba = managed_owner)
      AND pub.nspowner IN (root.oid, 'resolveiq_migrate'::regrole, 'pg_database_owner'::regrole)
      AND (d.datdba = 'resolveiq_migrate'::regrole
           OR NOT has_database_privilege('resolveiq_migrate', d.oid, 'CREATE'))
      AND NOT has_database_privilege('resolveiq_app', d.oid, 'CREATE')
      AND NOT has_database_privilege('resolveiq_app', d.oid,
        'CONNECT WITH GRANT OPTION, TEMPORARY WITH GRANT OPTION')
  ) OR NOT has_schema_privilege('resolveiq_migrate', 'public', 'USAGE')
    OR NOT has_schema_privilege('resolveiq_migrate', 'public', 'CREATE')
    OR NOT has_schema_privilege('resolveiq_app', 'public', 'USAGE')
    OR has_schema_privilege('resolveiq_app', 'public', 'USAGE WITH GRANT OPTION, CREATE')
    OR EXISTS (
      SELECT FROM pg_roles p WHERE p.rolname IN ('resolveiq_app','resolveiq_migrate')
        AND has_schema_privilege(p.oid,'pg_catalog','CREATE, USAGE WITH GRANT OPTION')
    ) THEN
    RAISE EXCEPTION 'Unapproved database, schema or server configuration authority';
  END IF;
  -- A denied grant alone does not establish that the parameter exists.
  -- Only these three PG18 library settings may lack a visible context.
  FOREACH setting_name IN ARRAY sensitive LOOP
    IF pg_catalog.pg_settings_get_flags(setting_name) IS NULL
      OR COALESCE((SELECT context IS NOT NULL AND context <> 'user'
                   FROM pg_catalog.pg_settings WHERE name = setting_name),
                  setting_name IN ('dynamic_library_path','session_preload_libraries','shared_preload_libraries'))
         IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Missing or unexpected protected setting: %', setting_name;
    END IF;
    FOREACH principal IN ARRAY ARRAY['resolveiq_app'::regrole::oid, 'resolveiq_migrate'::regrole::oid] LOOP
      IF has_parameter_privilege(principal, setting_name, 'SET') IS DISTINCT FROM false
        OR has_parameter_privilege(principal, setting_name, 'ALTER SYSTEM') IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'Unapproved protected setting privilege: %', setting_name;
      END IF;
    END LOOP;
  END LOOP;

  -- regprocedure resolution fails on any missing identity. Require the
  -- complete set for those names before allowing any PUBLIC exception.
  IF (SELECT count(*) FROM pg_proc WHERE oid = ANY(restricted || gated)) <> 27
    OR EXISTS (
      SELECT FROM pg_proc extra JOIN pg_proc approved ON approved.proname = extra.proname
      WHERE approved.oid = ANY(restricted || gated)
        AND extra.pronamespace = 'pg_catalog'::regnamespace
        AND NOT (extra.oid = ANY(restricted || gated))
    ) THEN
    RAISE EXCEPTION 'Unexpected administrative routine inventory';
  END IF;
  FOREACH routine IN ARRAY (restricted || gated) LOOP
    IF NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace
        AND oid = routine AND prokind = 'f') THEN
      RAISE EXCEPTION 'Required administrative function missing: %', routine;
    END IF;
    FOREACH principal IN ARRAY ARRAY['resolveiq_app'::regrole::oid, 'resolveiq_migrate'::regrole::oid] LOOP
      IF EXISTS (
        SELECT FROM pg_proc f WHERE f.oid = routine
          AND (f.proowner <> 10 OR f.prosecdef
            OR has_function_privilege(principal,f.oid,'EXECUTE WITH GRANT OPTION') IS DISTINCT FROM false
            OR (routine = ANY(restricted)
              AND has_function_privilege(principal,f.oid,'EXECUTE') IS DISTINCT FROM false)
            OR EXISTS (
              SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a
              WHERE a.privilege_type = 'EXECUTE' AND CASE WHEN a.grantee = 0
                THEN routine = ANY(restricted) OR a.is_grantable
                ELSE pg_has_role(principal,a.grantee,'USAGE') IS DISTINCT FROM false END))
      ) THEN
        RAISE EXCEPTION 'Unsafe administrative routine configuration: %', routine;
      END IF;
    END LOOP;
  END LOOP;
END;
$guard$;

-- Global security metadata. No tenant context or direct runtime table access.
CREATE TABLE public.origin_replay_reservations (
  nonce bytea PRIMARY KEY CHECK (octet_length(nonce) = 32),
  issued_at_ms bigint NOT NULL CHECK (issued_at_ms BETWEEN 1000000000000 AND 9999999999999),
  reserved_at timestamptz(6) NOT NULL,
  retain_until timestamptz(6) NOT NULL CHECK (retain_until >= reserved_at + interval '60 seconds')
);
CREATE INDEX origin_replay_expiry_idx ON public.origin_replay_reservations (retain_until, nonce);

CREATE TABLE public.origin_replay_state (
  singleton boolean PRIMARY KEY CHECK (singleton),
  reject_through_ms bigint NOT NULL CHECK (reject_through_ms BETWEEN 0 AND 9999999999999),
  updated_at timestamptz(6) NOT NULL
);
INSERT INTO public.origin_replay_state VALUES (true, 0, clock_timestamp());
REVOKE ALL ON public.origin_replay_reservations, public.origin_replay_state FROM PUBLIC, resolveiq_app;

CREATE FUNCTION public.reserve_origin_nonce(nonce_bytes bytea, signed_ms bigint)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  floor_ms bigint;
  observed timestamptz;
  now_ms bigint;
BEGIN
  IF nonce_bytes IS NULL OR octet_length(nonce_bytes) <> 32 OR signed_ms IS NULL
     OR signed_ms NOT BETWEEN 1000000000000 AND 9999999999999 THEN
    RETURN false;
  END IF;
  SELECT reject_through_ms INTO STRICT floor_ms
    FROM public.origin_replay_state WHERE singleton FOR SHARE;
  IF floor_ms IS NULL OR floor_ms NOT BETWEEN 0 AND 9999999999999 THEN
    RAISE EXCEPTION 'Invalid replay state';
  END IF;
  observed := clock_timestamp();
  now_ms := floor(extract(epoch FROM observed) * 1000)::bigint;
  IF signed_ms <= floor_ms OR signed_ms NOT BETWEEN now_ms - 30000 AND now_ms + 30000 THEN
    RETURN false;
  END IF;
  INSERT INTO public.origin_replay_reservations (nonce, issued_at_ms, reserved_at, retain_until)
    VALUES (nonce_bytes, signed_ms, observed,
            greatest(observed, to_timestamp((signed_ms + 30000) / 1000.0)) + interval '60 seconds')
    ON CONFLICT (nonce) DO NOTHING;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION public.prune_origin_nonces()
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  floor_ms bigint;
  observed timestamptz;
  removed integer;
BEGIN
  -- A reservation holds FOR SHARE until commit. Never wait for it or another pruner.
  BEGIN
    SELECT reject_through_ms INTO STRICT floor_ms
      FROM public.origin_replay_state WHERE singleton FOR UPDATE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RETURN -1; -- busy, distinct from a completed empty batch
  END;
  IF floor_ms IS NULL OR floor_ms NOT BETWEEN 0 AND 9999999999999 THEN
    RAISE EXCEPTION 'Invalid replay state';
  END IF;
  observed := clock_timestamp();
  floor_ms := greatest(floor_ms, floor(extract(epoch FROM observed) * 1000)::bigint - 90001);
  UPDATE public.origin_replay_state SET reject_through_ms = floor_ms, updated_at = observed WHERE singleton;
  WITH expired AS (
    SELECT nonce FROM public.origin_replay_reservations
    WHERE retain_until < observed AND issued_at_ms <= floor_ms
    ORDER BY retain_until, nonce LIMIT 500 FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.origin_replay_reservations r USING expired e WHERE r.nonce = e.nonce;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_origin_nonce(bytea, bigint), public.prune_origin_nonces() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reserve_origin_nonce(bytea, bigint), public.prune_origin_nonces() TO resolveiq_app;

-- Fail before commit on unexpected ownership, default grants or inherited access.
DO $guard$
DECLARE
  owner_id oid := 'resolveiq_migrate'::regrole;
  app_id oid := 'resolveiq_app'::regrole;
  obj oid;
BEGIN
  FOREACH obj IN ARRAY ARRAY['public.origin_replay_state'::regclass::oid,
                             'public.origin_replay_reservations'::regclass::oid] LOOP
    IF NOT EXISTS (SELECT FROM pg_class WHERE oid = obj AND relowner = owner_id AND relkind = 'r')
       OR EXISTS (SELECT FROM pg_class c,
         LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
         WHERE c.oid = obj AND a.grantee <> owner_id)
       OR EXISTS (SELECT FROM pg_attribute col, LATERAL aclexplode(col.attacl) a
         WHERE col.attrelid = obj AND a.grantee <> owner_id)
       OR EXISTS (SELECT FROM pg_roles r WHERE (r.oid = app_id OR pg_has_role(app_id, r.oid, 'MEMBER'))
         AND (has_table_privilege(r.oid, obj, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
           OR has_any_column_privilege(r.oid, obj, 'SELECT, INSERT, UPDATE, REFERENCES'))) THEN
      RAISE EXCEPTION 'Replay table ownership or privilege check failed';
    END IF;
  END LOOP;
  FOREACH obj IN ARRAY ARRAY['public.reserve_origin_nonce(bytea,bigint)'::regprocedure::oid,
                             'public.prune_origin_nonces()'::regprocedure::oid] LOOP
    IF NOT EXISTS (SELECT FROM pg_proc WHERE oid = obj AND proowner = owner_id AND prosecdef
         AND proconfig = ARRAY['search_path=pg_catalog, pg_temp'])
       OR NOT has_function_privilege(app_id, obj, 'EXECUTE')
       OR has_function_privilege(app_id, obj, 'EXECUTE WITH GRANT OPTION')
       OR EXISTS (SELECT FROM pg_proc p,
         LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
         WHERE p.oid = obj AND a.grantee NOT IN (owner_id, app_id)) THEN
      RAISE EXCEPTION 'Replay function ownership, configuration or privilege check failed';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
      AND proname IN ('reserve_origin_nonce', 'prune_origin_nonces')) <> 2 THEN
    RAISE EXCEPTION 'Unexpected replay function overload';
  END IF;
END;
$guard$;

COMMIT;

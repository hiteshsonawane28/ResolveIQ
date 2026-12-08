BEGIN;

CREATE TYPE public.embedding_backfill_state AS ENUM ('OPEN', 'COMPLETED', 'CANCELLED', 'EXPIRED');
CREATE TYPE public.embedding_backfill_item_state AS ENUM ('REVIEW', 'APPROVED', 'NEEDS_REVIEW', 'CURRENT', 'REFRESHED', 'FAILED', 'SKIPPED');

CREATE TABLE public.embedding_backfill_jobs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  created_by uuid NOT NULL,
  embedding_model text NOT NULL CHECK (length(btrim(embedding_model)) BETWEEN 1 AND 128),
  input_format_version integer NOT NULL CHECK (input_format_version > 0),
  state public.embedding_backfill_state NOT NULL DEFAULT 'OPEN',
  watermark integer NOT NULL CHECK (watermark >= 0),
  cursor integer NOT NULL CHECK (cursor BETWEEN 0 AND watermark),
  scanned integer NOT NULL DEFAULT 0 CHECK (scanned BETWEEN 0 AND 250),
  lease_token uuid,
  lease_expires_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT embedding_backfill_jobs_scope_key UNIQUE (organization_id, id),
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL) AND (state = 'OPEN' OR lease_token IS NULL))
);

CREATE UNIQUE INDEX embedding_backfill_jobs_one_open ON public.embedding_backfill_jobs (organization_id) WHERE state = 'OPEN';

CREATE TABLE public.embedding_backfill_items (
  organization_id uuid NOT NULL,
  job_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  state public.embedding_backfill_item_state NOT NULL DEFAULT 'REVIEW',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  next_attempt_at timestamptz(3),
  failure_code text CHECK (failure_code IN ('PROVIDER_UNAVAILABLE', 'INVALID_RESPONSE')),
  PRIMARY KEY (organization_id, job_id, incident_id),
  CONSTRAINT embedding_backfill_items_job_fkey FOREIGN KEY (organization_id, job_id)
    REFERENCES public.embedding_backfill_jobs (organization_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT embedding_backfill_items_incident_fkey FOREIGN KEY (organization_id, incident_id)
    REFERENCES public.incidents (organization_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  CHECK (next_attempt_at IS NULL OR (state = 'APPROVED' AND attempts BETWEEN 1 AND 2))
);

CREATE INDEX embedding_backfill_items_incident_idx ON public.embedding_backfill_items (organization_id, incident_id);

ALTER TABLE public.embedding_backfill_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.embedding_backfill_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.embedding_backfill_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.embedding_backfill_items FORCE ROW LEVEL SECURITY;

CREATE POLICY embedding_backfill_jobs_read ON public.embedding_backfill_jobs FOR SELECT TO resolveiq_app
  USING (organization_id = public.incident_workspace() AND public.incident_role() = 'ADMIN');
CREATE POLICY embedding_backfill_jobs_insert ON public.embedding_backfill_jobs FOR INSERT TO resolveiq_app
  WITH CHECK (organization_id = public.incident_workspace() AND public.incident_role() = 'ADMIN' AND created_by = public.incident_actor());
CREATE POLICY embedding_backfill_jobs_update ON public.embedding_backfill_jobs FOR UPDATE TO resolveiq_app
  USING (organization_id = public.incident_workspace() AND public.incident_role() = 'ADMIN')
  WITH CHECK (organization_id = public.incident_workspace() AND public.incident_role() = 'ADMIN');

CREATE POLICY embedding_backfill_items_read ON public.embedding_backfill_items FOR SELECT TO resolveiq_app
  USING (organization_id = public.incident_workspace() AND public.incident_role() = 'ADMIN');
CREATE POLICY embedding_backfill_items_insert ON public.embedding_backfill_items FOR INSERT TO resolveiq_app
  WITH CHECK (organization_id = public.incident_workspace() AND public.incident_role() = 'ADMIN');
CREATE POLICY embedding_backfill_items_update ON public.embedding_backfill_items FOR UPDATE TO resolveiq_app
  USING (organization_id = public.incident_workspace() AND public.incident_role() = 'ADMIN')
  WITH CHECK (organization_id = public.incident_workspace() AND public.incident_role() = 'ADMIN');

REVOKE ALL ON public.embedding_backfill_jobs, public.embedding_backfill_items FROM PUBLIC;
GRANT SELECT, INSERT ON public.embedding_backfill_jobs, public.embedding_backfill_items TO resolveiq_app;
GRANT UPDATE (state, cursor, scanned, lease_token, lease_expires_at, updated_at) ON public.embedding_backfill_jobs TO resolveiq_app;
GRANT UPDATE (fingerprint, state, attempts, next_attempt_at, failure_code) ON public.embedding_backfill_items TO resolveiq_app;

COMMIT;

BEGIN;

CREATE TABLE public.incident_embeddings (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  embedding real[] NOT NULL,
  embedding_model text NOT NULL CHECK (length(btrim(embedding_model)) BETWEEN 1 AND 128),
  input_format_version integer NOT NULL CHECK (input_format_version > 0),
  source_text_fingerprint text NOT NULL CHECK (source_text_fingerprint ~ '^[0-9a-f]{64}$'),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT incident_embeddings_scope_model_format_key
    UNIQUE (organization_id, incident_id, embedding_model, input_format_version),
  CONSTRAINT incident_embeddings_incident_fkey
    FOREIGN KEY (organization_id, incident_id)
    REFERENCES public.incidents(organization_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT incident_embeddings_valid_vector CHECK (
    CASE WHEN array_ndims(embedding) = 1 AND array_lower(embedding, 1) = 1
      AND cardinality(embedding) = 768 THEN
        array_position(embedding, NULL::real) IS NULL
        AND NOT (embedding && ARRAY['NaN'::real, 'Infinity'::real, '-Infinity'::real])
        AND embedding <> array_fill(0::real, ARRAY[768])
    ELSE false END
  )
);

ALTER TABLE public.incident_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.incident_embeddings FORCE ROW LEVEL SECURITY;

CREATE POLICY incident_embedding_read ON public.incident_embeddings FOR SELECT TO resolveiq_app
  USING (organization_id = public.incident_workspace() AND public.incident_role() IN ('ADMIN', 'AGENT'));
CREATE POLICY incident_embedding_insert ON public.incident_embeddings FOR INSERT TO resolveiq_app
  WITH CHECK (organization_id = public.incident_workspace() AND public.incident_role() IN ('ADMIN', 'AGENT'));
CREATE POLICY incident_embedding_update ON public.incident_embeddings FOR UPDATE TO resolveiq_app
  USING (organization_id = public.incident_workspace() AND public.incident_role() IN ('ADMIN', 'AGENT'))
  WITH CHECK (organization_id = public.incident_workspace() AND public.incident_role() IN ('ADMIN', 'AGENT'));

REVOKE ALL ON public.incident_embeddings FROM PUBLIC;
GRANT SELECT, INSERT ON public.incident_embeddings TO resolveiq_app;
GRANT UPDATE (embedding, source_text_fingerprint, updated_at) ON public.incident_embeddings TO resolveiq_app;

COMMIT;

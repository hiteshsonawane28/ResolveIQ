BEGIN;

CREATE TYPE ai_triage_kind AS ENUM ('CATEGORY', 'PRIORITY');
CREATE TYPE ai_triage_decision AS ENUM ('ACCEPTED', 'EDITED_ACCEPTED', 'REJECTED');

CREATE TABLE incident_ai_recommendations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  requester_id uuid NOT NULL,
  kind ai_triage_kind NOT NULL,
  suggestion jsonb NOT NULL CHECK (jsonb_typeof(suggestion) = 'object'),
  model text NOT NULL,
  prompt_version text NOT NULL,
  source_version integer NOT NULL CHECK (source_version > 0),
  source_fingerprint text NOT NULL CHECK (source_fingerprint ~ '^[a-f0-9]{64}$'),
  source_category incident_category NOT NULL,
  source_priority incident_priority NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ai_rec_scope_kind_key UNIQUE (organization_id, incident_id, id, kind),
  CONSTRAINT ai_rec_source_kind_key UNIQUE (organization_id, incident_id, source_version, kind),
  CONSTRAINT ai_rec_incident_fkey FOREIGN KEY (organization_id, incident_id)
    REFERENCES incidents(organization_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT ai_rec_requester_fkey FOREIGN KEY (organization_id, requester_id)
    REFERENCES memberships(organization_id, user_id) ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX ai_rec_timeline_idx ON incident_ai_recommendations(organization_id, incident_id, created_at, id);

CREATE TABLE incident_ai_reviews (
  recommendation_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  incident_id uuid NOT NULL,
  kind ai_triage_kind NOT NULL,
  reviewer_id uuid NOT NULL,
  decision ai_triage_decision NOT NULL,
  accepted_category incident_category,
  accepted_priority incident_priority,
  reviewed_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ai_review_scope_kind_key UNIQUE (organization_id, incident_id, recommendation_id, kind),
  CONSTRAINT ai_review_recommendation_fkey FOREIGN KEY (organization_id, incident_id, recommendation_id, kind)
    REFERENCES incident_ai_recommendations(organization_id, incident_id, id, kind) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT ai_review_reviewer_fkey FOREIGN KEY (organization_id, reviewer_id)
    REFERENCES memberships(organization_id, user_id) ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED,
  CHECK (
    (decision = 'REJECTED' AND accepted_category IS NULL AND accepted_priority IS NULL)
    OR (decision <> 'REJECTED' AND kind = 'CATEGORY' AND accepted_category IS NOT NULL AND accepted_priority IS NULL)
    OR (decision <> 'REJECTED' AND kind = 'PRIORITY' AND accepted_category IS NULL AND accepted_priority IS NOT NULL)
  )
);

ALTER TABLE incident_ai_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_ai_recommendations FORCE ROW LEVEL SECURITY;
ALTER TABLE incident_ai_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_ai_reviews FORCE ROW LEVEL SECURITY;

CREATE POLICY ai_recommendation_read ON incident_ai_recommendations FOR SELECT TO resolveiq_app
  USING (organization_id = incident_workspace() AND incident_role() IN ('ADMIN', 'AGENT'));
CREATE POLICY ai_recommendation_insert ON incident_ai_recommendations FOR INSERT TO resolveiq_app
  WITH CHECK (organization_id = incident_workspace() AND incident_role() IN ('ADMIN', 'AGENT') AND requester_id = incident_actor());
CREATE POLICY ai_review_read ON incident_ai_reviews FOR SELECT TO resolveiq_app
  USING (organization_id = incident_workspace() AND incident_role() IN ('ADMIN', 'AGENT'));
CREATE POLICY ai_review_insert ON incident_ai_reviews FOR INSERT TO resolveiq_app
  WITH CHECK (organization_id = incident_workspace() AND incident_role() IN ('ADMIN', 'AGENT') AND reviewer_id = incident_actor());

GRANT SELECT, INSERT ON incident_ai_recommendations, incident_ai_reviews TO resolveiq_app;

COMMIT;

-- Operator observation retries are append-only interventions on the observing
-- stage; semantic-exception stages keep their original meaning.
ALTER TABLE run_interventions
  DROP CHECK run_interventions_chk_1,
  ADD CONSTRAINT run_interventions_stage CHECK (stage IN ('planning', 'verification', 'observing'));
-- Renewal events are ordered by insertion (seq), not by created_at: now() is the transaction start, so a decision whose
-- transaction began first but inserted second (after the per-subscription lock) sorted before the one it followed.
-- Rows inserted before this migration get seq in table order; renewal_events is new in this release, so none exist yet.
ALTER TABLE "renewal_events" ALTER COLUMN "created_at" SET DEFAULT clock_timestamp();--> statement-breakpoint
ALTER TABLE "renewal_events" ADD COLUMN "seq" bigint NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "renewal_events_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);

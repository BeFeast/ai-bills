-- One correction per charge: two corrections naming the same superseded charge would both count.
-- Charges are new (Renewals PR 1), so no stored row can violate this.
CREATE UNIQUE INDEX IF NOT EXISTS "journal_records_supersedes_idx" ON "journal_records" ("tenant_id", ("record"->>'supersedes')) WHERE "record"->>'kind' = 'charge' AND "record"->>'supersedes' IS NOT NULL;

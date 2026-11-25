-- Index on "messageTimestamp" (declared in the schema as @@index([messageTimestamp])). Used by
-- message-retention cleanups (delete older than N months) and timestamp-filtered chat queries.
--
-- Idempotent (IF NOT EXISTS). On a large production table, create it beforehand with
-- CREATE INDEX CONCURRENTLY (no write lock); this migration then does nothing.

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Message_messageTimestamp_idx" ON "Message"("messageTimestamp");

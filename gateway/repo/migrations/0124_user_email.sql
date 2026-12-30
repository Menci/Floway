-- Optional email per user, unique (case-insensitive) among active accounts.
-- Soft-deleted users release their email so a recreated account can reuse it.
ALTER TABLE users ADD COLUMN email TEXT COLLATE NOCASE;
CREATE UNIQUE INDEX idx_users_email_active ON users(email) WHERE deleted_at IS NULL AND email IS NOT NULL;

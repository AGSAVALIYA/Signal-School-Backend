-- A phone on a bad network can lose the answer to "refresh my session" and ask again with the same token. rotated_at
-- marks tokens that were replaced by a refresh (not by logout, password change or reset), so only those may be used
-- once more within the grace period.
ALTER TABLE refresh_tokens ADD COLUMN rotated_at TIMESTAMPTZ;

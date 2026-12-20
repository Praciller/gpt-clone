-- Only the fact that an image was used is retained. Regeneration needs a fresh upload.
ALTER TABLE messages ADD COLUMN had_image BOOLEAN NOT NULL DEFAULT FALSE;

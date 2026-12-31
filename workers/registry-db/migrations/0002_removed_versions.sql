-- When a file was taken down. The row stays: `/v1/changes` counts by row, and
-- the number of a deleted last row would go to the next version.
ALTER TABLE versions ADD COLUMN removed_at INTEGER;

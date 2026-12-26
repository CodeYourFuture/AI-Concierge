-- Up Migration

-- Notion FAQ sync (#42). Each answer toggle on the Trainee FAQ and Volunteer FAQ pages is one chunk.
-- Its source row is the page, so a chunk's page is chunks.source_id -> sources.notion_page_id.

ALTER TABLE chunks
	-- The toggle's Notion block id: the answer's stable identity across syncs.
	ADD COLUMN notion_block_id  text,
	-- The newest last_edited_time of the toggle and every block inside it.
	ADD COLUMN last_edited_time timestamptz,
	-- sha256 of what is stored and embedded (question, section, body, audience). Unchanged hash: no re-embedding (#15).
	ADD COLUMN content_hash     text,
	-- When the answer was removed, emptied or unshared in Notion. Null while active.
	ADD COLUMN retired_at       timestamptz;

-- Nulls don't clash, so website chunks without a block id are unaffected.
CREATE UNIQUE INDEX chunks_notion_block_id_key ON chunks (notion_block_id);

ALTER TABLE sync_runs
	ADD COLUMN mode text NOT NULL DEFAULT 'full' CHECK (mode IN ('incremental', 'full'));

-- Problems with one answer, such as an empty toggle, are reported with the toggle's block id.
ALTER TABLE sync_page_errors
	ADD COLUMN notion_block_id text;

-- concierge_app's table grants already cover the new columns.

-- Down Migration

ALTER TABLE sync_page_errors DROP COLUMN IF EXISTS notion_block_id;
ALTER TABLE sync_runs DROP COLUMN IF EXISTS mode;
DROP INDEX IF EXISTS chunks_notion_block_id_key;
ALTER TABLE chunks
	DROP COLUMN IF EXISTS retired_at,
	DROP COLUMN IF EXISTS content_hash,
	DROP COLUMN IF EXISTS last_edited_time,
	DROP COLUMN IF EXISTS notion_block_id;

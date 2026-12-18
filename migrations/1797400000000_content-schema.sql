-- Up Migration

-- Knowledge-base content and sync bookkeeping (#12).
-- Embeddings are added with #15, once the embedding model and its vector size are chosen.

CREATE TABLE sources (
	id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	kind             text NOT NULL CHECK (kind IN ('notion', 'website')),
	url              text NOT NULL UNIQUE,
	title            text NOT NULL,
	audience         text NOT NULL CHECK (audience IN ('trainee', 'volunteer', 'all')),
	content_hash     text,
	fetched_at       timestamptz,
	review_by        date,
	-- Notion fields: null for website sources.
	notion_page_id   text UNIQUE,
	last_edited_time timestamptz,
	-- 'retired' when the page is removed from Notion; rows are kept for audit.
	status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
	created_at       timestamptz NOT NULL DEFAULT now(),
	updated_at       timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT sources_notion_needs_page_id CHECK (kind <> 'notion' OR notion_page_id IS NOT NULL)
);

CREATE TABLE chunks (
	id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	source_id  bigint NOT NULL REFERENCES sources (id) ON DELETE CASCADE,
	section    text,
	question   text,
	body       text NOT NULL,
	audience   text NOT NULL CHECK (audience IN ('trainee', 'volunteer', 'all')),
	programme  text,
	language   text NOT NULL DEFAULT 'en',
	-- Kept in step with the text by Postgres; question words rank above section, section above body.
	tsv        tsvector GENERATED ALWAYS AS (
		setweight(to_tsvector('english', coalesce(question, '')), 'A') ||
		setweight(to_tsvector('english', coalesce(section, '')), 'B') ||
		setweight(to_tsvector('english', body), 'C')
	) STORED,
	version    integer NOT NULL DEFAULT 1,
	-- Changed or removed content is deactivated rather than deleted.
	active     boolean NOT NULL DEFAULT true,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX chunks_tsv_idx ON chunks USING gin (tsv);
CREATE INDEX chunks_audience_active_idx ON chunks (audience, active);
CREATE INDEX chunks_source_id_idx ON chunks (source_id);

CREATE TABLE sync_runs (
	id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	started_at   timestamptz NOT NULL DEFAULT now(),
	finished_at  timestamptz,
	status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
	source_count integer NOT NULL DEFAULT 0,
	chunk_count  integer NOT NULL DEFAULT 0,
	error        text
);

CREATE INDEX sync_runs_started_at_idx ON sync_runs (started_at DESC);

-- One row per Notion page that failed in a run, so one bad page does not hide the rest.
CREATE TABLE sync_page_errors (
	id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	sync_run_id    bigint NOT NULL REFERENCES sync_runs (id) ON DELETE CASCADE,
	notion_page_id text NOT NULL,
	error          text NOT NULL,
	created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sync_page_errors_sync_run_id_idx ON sync_page_errors (sync_run_id);

-- Least-privilege role for the running app. It cannot log in; a login user is
-- made a member of it (see README). It can read and write rows but cannot
-- delete them, change the schema or create objects.
DO $$
BEGIN
	IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'concierge_app') THEN
		CREATE ROLE concierge_app NOLOGIN;
	END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO concierge_app;
GRANT SELECT, INSERT, UPDATE ON sources, chunks, sync_runs TO concierge_app;
GRANT SELECT, INSERT ON sync_page_errors TO concierge_app;
GRANT SELECT ON pgmigrations TO concierge_app;

-- Down Migration

DROP TABLE IF EXISTS sync_page_errors;
DROP TABLE IF EXISTS sync_runs;
DROP TABLE IF EXISTS chunks;
DROP TABLE IF EXISTS sources;

DO $$
BEGIN
	IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'concierge_app') THEN
		REVOKE ALL ON pgmigrations FROM concierge_app;
		REVOKE ALL ON SCHEMA public FROM concierge_app;
		DROP ROLE concierge_app;
	END IF;
END
$$;

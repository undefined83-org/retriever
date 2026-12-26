-- Do not require CREATE EXTENSION privilege when infrastructure preinstalled it.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector;
  END IF;
END $$;
CREATE TABLE principal (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL UNIQUE,
 token_sha256 text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now(), disabled_at timestamptz
);
CREATE TABLE collection (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL UNIQUE, description text NOT NULL DEFAULT '');
CREATE TABLE "grant" (
 principal_id uuid REFERENCES principal(id), collection_id uuid REFERENCES collection(id),
 role text NOT NULL CHECK (role IN ('read','write')), PRIMARY KEY(principal_id, collection_id)
);
CREATE TABLE source (
 id text PRIMARY KEY, collection_id uuid NOT NULL REFERENCES collection(id),
 kind text NOT NULL CHECK(kind IN ('text','markdown','pdf','url')), title text NOT NULL, origin text NOT NULL,
 external_key text, current_version integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 UNIQUE(collection_id, external_key)
);
CREATE UNIQUE INDEX source_identity ON source(collection_id,origin,title) WHERE external_key IS NULL;
CREATE TABLE source_version (
 source_id text REFERENCES source(id), version integer NOT NULL,
 content_sha256 text NOT NULL, bytes integer NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now(),
 parser text NOT NULL, parser_version text NOT NULL, chunker_version text NOT NULL,
 embedding_model text NOT NULL, embedding_version text NOT NULL,
 status text NOT NULL CHECK(status IN ('pending','ready','failed')), error text,
 PRIMARY KEY(source_id,version)
);
CREATE TABLE source_content (
 source_id text NOT NULL, version integer NOT NULL,
 -- PDF stores extracted pages, never raw bytes. Each page has independent offsets.
 pages jsonb NOT NULL, format text NOT NULL CHECK(format IN ('text','markdown','pdf')),
 PRIMARY KEY(source_id,version), FOREIGN KEY(source_id,version) REFERENCES source_version(source_id,version) ON DELETE CASCADE
);
CREATE TABLE job (
 id text PRIMARY KEY, source_id text NOT NULL REFERENCES source(id),
 kind text NOT NULL CHECK(kind IN ('ingest','refresh','reindex','delete')),
 status text NOT NULL CHECK(status IN ('queued','running','succeeded','failed')),
 attempts integer NOT NULL DEFAULT 0, error_code text, error_message text, retryable boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz,
 principal_id uuid NOT NULL REFERENCES principal(id),
 version integer, payload jsonb, deduplicated boolean NOT NULL DEFAULT false,
 next_attempt_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz
);
CREATE INDEX job_queue ON job(next_attempt_at,created_at) WHERE status IN ('queued','running');
CREATE TABLE chunk (
 id bigserial PRIMARY KEY, source_id text NOT NULL, version integer NOT NULL, ordinal integer NOT NULL,
 text text NOT NULL, heading_path text[] NOT NULL DEFAULT '{}', page integer,
 char_start integer NOT NULL, char_end integer NOT NULL,
 tsv tsvector GENERATED ALWAYS AS (to_tsvector('english',text)) STORED, embedding vector(384) NOT NULL,
 UNIQUE(source_id,version,ordinal), FOREIGN KEY(source_id,version) REFERENCES source_version(source_id,version) ON DELETE CASCADE
);
CREATE INDEX chunk_embedding ON chunk USING hnsw (embedding vector_cosine_ops);
CREATE INDEX chunk_tsv ON chunk USING gin(tsv);

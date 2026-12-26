-- Weighted keyword index (retriever#25): the page title weighs A, the heading path B and the chunk
-- text C, so a query word in a title or heading ranks the chunk above one that only mentions it.
-- `chunk.tsv` stays as it was: the reported keyword score and the low-confidence flag still read it.
-- The weighted vector lives in its own table, so this migration never locks `chunk` against
-- reads: the foreign key and triggers take SHARE ROW EXCLUSIVE (writes wait, searches do not), and
-- the backfill writes only the new table, never chunk's HNSW index. Triggers keep it current, so
-- the previous release's inserts during a rollout are indexed too: a chunk takes its source's
-- title on insert, and a title change re-indexes the source's chunks (the worker inserts chunks
-- before it sets a new title, in the same transaction).
-- The runner already waits at most 300ms for a lock; the backfill of ~4,000 rows takes seconds.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '120s';
-- Locks in the order the application takes them (source, then chunk), so a concurrent delete never
-- waits in a cycle with this migration. SHARE ROW EXCLUSIVE lets reads through.
LOCK TABLE source, chunk IN SHARE ROW EXCLUSIVE MODE;
-- `||` numbers the right vector's positions after the left's, so a filler lexeme no query can contain
-- (chr(1)) separates the fields: a quoted phrase never spans the title and the text.
CREATE FUNCTION chunk_weighted_tsv(title text, heading_path text[], body text) RETURNS tsvector
 LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
 SELECT setweight(to_tsvector('english'::regconfig, coalesce(title, '')), 'A')
  || (quote_literal(chr(1)) || ':1')::tsvector
  || setweight(to_tsvector('english'::regconfig, array_to_string(heading_path, ' ')), 'B')
  || (quote_literal(chr(1)) || ':1')::tsvector
  || setweight(to_tsvector('english'::regconfig, body), 'C') $f$;
CREATE TABLE chunk_lexeme (
 chunk_id bigint PRIMARY KEY REFERENCES chunk(id) ON DELETE CASCADE,
 tsv_weighted tsvector NOT NULL
);
CREATE FUNCTION chunk_lexeme_set() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO chunk_lexeme(chunk_id, tsv_weighted)
  VALUES (NEW.id, chunk_weighted_tsv(
   (SELECT title FROM source WHERE id = NEW.source_id), NEW.heading_path, NEW.text))
  ON CONFLICT (chunk_id) DO UPDATE SET tsv_weighted = EXCLUDED.tsv_weighted;
 RETURN NULL;
END $$;
CREATE TRIGGER chunk_lexeme_set AFTER INSERT OR UPDATE OF source_id, heading_path, text ON chunk
 FOR EACH ROW EXECUTE FUNCTION chunk_lexeme_set();
CREATE FUNCTION source_title_lexeme() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE chunk_lexeme l SET tsv_weighted = chunk_weighted_tsv(NEW.title, ch.heading_path, ch.text)
  FROM chunk ch WHERE ch.source_id = NEW.id AND l.chunk_id = ch.id;
 RETURN NULL;
END $$;
CREATE TRIGGER source_title_lexeme AFTER UPDATE OF title ON source
 FOR EACH ROW WHEN (OLD.title IS DISTINCT FROM NEW.title) EXECUTE FUNCTION source_title_lexeme();
INSERT INTO chunk_lexeme(chunk_id, tsv_weighted)
 SELECT ch.id, chunk_weighted_tsv(s.title, ch.heading_path, ch.text)
 FROM chunk ch JOIN source s ON s.id = ch.source_id;
CREATE INDEX chunk_lexeme_tsv ON chunk_lexeme USING gin(tsv_weighted);

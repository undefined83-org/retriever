-- Run only after the release that reads chunk_lexeme has stopped serving.
-- The runner already waits at most 300ms for a lock; the backfill of ~4,000 rows takes seconds.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '120s';
DROP TRIGGER source_title_lexeme ON source;
DROP FUNCTION source_title_lexeme();
DROP TRIGGER chunk_lexeme_set ON chunk;
DROP FUNCTION chunk_lexeme_set();
DROP TABLE chunk_lexeme;
DROP FUNCTION chunk_weighted_tsv(text, text[], text);

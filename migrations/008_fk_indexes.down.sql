-- migrate:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS job_principal_id;
DROP INDEX CONCURRENTLY IF EXISTS grant_collection_id;

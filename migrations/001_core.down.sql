DO $$ BEGIN
 IF current_setting('retriever.drop_all_data', true) IS DISTINCT FROM 'on' THEN
   RAISE EXCEPTION 'Core rollback requires explicit --drop-all-data';
 END IF;
END $$;
DROP TABLE chunk, job, source_content, source_version, source, "grant", collection, principal;
-- vector is infrastructure-owned and may be shared. Keep the extension.

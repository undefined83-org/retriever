-- Removes only what 003 added; no product data is touched.
DELETE FROM "grant" WHERE principal_id = (SELECT id FROM principal WHERE name = '__retriever_docs_site__');
DELETE FROM principal WHERE name = '__retriever_docs_site__';
DROP TABLE auth_login_state;
DROP TABLE auth_session;

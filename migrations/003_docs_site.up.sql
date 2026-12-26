-- Docs site (retriever#3): the operator's browser sessions and one-time sign-in states
-- (@retriever/auth), and the disabled principal whose read grant scopes what the site shows.
CREATE TABLE auth_session (
 id text PRIMARY KEY, data jsonb NOT NULL,
 created_at timestamptz NOT NULL, last_seen_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE TABLE auth_login_state (state_hash text PRIMARY KEY, expires_at timestamptz NOT NULL);
CREATE INDEX auth_login_state_expiry ON auth_login_state (expires_at);
-- No usable token: its hash is of random bytes nobody holds, and it is disabled.
-- A principal already using the name stops the migration rather than being adopted.
INSERT INTO principal(name, token_sha256, disabled_at)
VALUES ('__retriever_docs_site__', encode(sha256(convert_to(gen_random_uuid()::text || clock_timestamp()::text, 'UTF8')), 'hex'), now());

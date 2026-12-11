-- Extensions and the application role.
-- The role running migrations owns every object. `af_app` is the login the API and workers use:
-- it reads, inserts alerts and calls the functions in 0003/0004; it never updates attempt,
-- outcome or counter columns. Its password is set by migrate.ts from AF_APP_PASSWORD.

CREATE EXTENSION IF NOT EXISTS postgis;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'af_app') THEN
    CREATE ROLE af_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

-- PostgreSQL grants EXECUTE on new functions to PUBLIC. Here only explicit grants count.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO af_app;

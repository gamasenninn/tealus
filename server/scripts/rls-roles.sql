-- #673 #674 RLS 用の口座を 3 つ作る (docs/17 §3.1・§8-3)。表の持ち主 (または全権の口座) で、psql から流す:
--   psql -v app_password='…' -v system_password='…' -v agent_password='…' -f server/scripts/rls-roles.sql
-- ★ 口座は pg_dump に入らない。バックアップから戻した DB・二重化の写しでも、これをもう一度流す
-- ★ 何度流してもよい (在ればパスワードだけ入れ直す)
-- ★ 表の権限はここでは渡さない。.env に DB_OWNER_USER を置いて migrate を流すと渡る (migrate.mts の grantTo・grantAgentRole)
--   本体用 (tealus_app)            : RLS が効く。利用者の要求を扱う
--   人のいない仕事用 (tealus_system): RLS を素通りする (BYPASSRLS)。表を作る・消すはできない
--   agent-server 用 (tealus_agent)  : RLS を素通りするが、読めるのは agent-server が使う 9 表・書けるのは agent_contexts だけ (12-02 小野さん A)

-- ★ パスワードを画面に出さない (set_config は値を返すので、出力を捨てる)
\o /dev/null
SELECT set_config('rls.app_password', :'app_password', false);
SELECT set_config('rls.system_password', :'system_password', false);
SELECT set_config('rls.agent_password', :'agent_password', false);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tealus_app') THEN
    CREATE ROLE tealus_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tealus_system') THEN
    CREATE ROLE tealus_system LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tealus_agent') THEN
    CREATE ROLE tealus_agent LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  EXECUTE format('ALTER ROLE tealus_app PASSWORD %L', current_setting('rls.app_password'));
  EXECUTE format('ALTER ROLE tealus_system PASSWORD %L', current_setting('rls.system_password'));
  EXECUTE format('ALTER ROLE tealus_agent PASSWORD %L', current_setting('rls.agent_password'));
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO tealus_app, tealus_system, tealus_agent', current_database());
  GRANT USAGE ON SCHEMA public TO tealus_app, tealus_system, tealus_agent;
END $$;

SELECT set_config('rls.app_password', '', false);
SELECT set_config('rls.system_password', '', false);
SELECT set_config('rls.agent_password', '', false);
\o

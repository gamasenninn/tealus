-- #673 RLS を効かせる (docs/17、2026-12-02)。部屋に入っていない人には DB が行を見せない・書かせない。
-- ★ この決まりが効くのは、本体が RLS を素通りしない口座 (docs/17 §3.1 の本体用) で、利用者を伝えて (RLS_CONTEXT=1) 動くときだけ。
--   表の持ち主・全権の口座には効かないので、今までどおり 1 つの口座で動かしている所では、このファイルを流しても何も変わらない
-- ★ 001 の決まり (messages_select・messages_insert・room_members_select) は外して張り直す。
--   001 のままでは効かせた瞬間に止まる (room_members の決まりが自分の表を引いて繰り返す・メンバーを足す決まりが無い)
-- ★ 決まりの中の関数は SECURITY DEFINER (表の持ち主として読む = 決まりの中で room_members を引いても繰り返さない)。
--   search_path は pg_catalog, public, pg_temp に固定 (一時の表で騙されないように、§3.6)
-- ★ 速さ: 「自分の部屋」は app_my_room_ids() で 1 回の問い合わせにつき 1 回だけ作る。行ごとに関数を呼ぶ形は 2 万件で 1 ms → 133 ms (§3.5)
-- ★ くり返し出た型 (docs/05・docs/17 §6): ON CONFLICT DO NOTHING と INSERT ... RETURNING は「読む決まり」も要る・
--   1 つの文で複数の行を入れると決まりは文の始まりの状態で確かめる

-- ─── 決まりの中で使う関数 ───
-- 今の利用者 (本体が要求ごとに set_config で載せる)。無い・空なら NULL = 誰でもない
CREATE OR REPLACE FUNCTION app_current_user() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION app_current_role() RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT role FROM users WHERE id = app_current_user() $$;

CREATE OR REPLACE FUNCTION app_current_is_bot() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT COALESCE((SELECT is_bot FROM users WHERE id = app_current_user()), false) $$;

-- 自分が入っている部屋 (1 回の問い合わせにつき 1 回だけ作る)
CREATE OR REPLACE FUNCTION app_my_room_ids() RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT COALESCE(array_agg(room_id), '{}') FROM room_members WHERE user_id = app_current_user() $$;

CREATE OR REPLACE FUNCTION app_is_announcement_room(p_room uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT COALESCE((SELECT is_announcement FROM rooms WHERE id = p_room), false) $$;

-- 自分が作った部屋で、まだ誰もいないか (部屋を作った直後に自分を入れる)。他人の作った空の部屋には入れない (§4.1)
CREATE OR REPLACE FUNCTION app_room_is_mine_and_empty(p_room uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT NOT EXISTS (SELECT 1 FROM room_members WHERE room_id = p_room)
           AND EXISTS (SELECT 1 FROM rooms WHERE id = p_room AND created_by = app_current_user()) $$;

-- 投稿が自分の部屋のものか (投稿にぶら下がる表の書き込み用)
CREATE OR REPLACE FUNCTION app_message_in_my_rooms(p_msg uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT EXISTS (SELECT 1 FROM messages m WHERE m.id = p_msg AND m.room_id IN (SELECT unnest(app_my_room_ids()))) $$;

-- 投稿を直すときに送り主は変えられない (WITH CHECK は前の行を見られないので引き金で止める)。人のいない仕事の口座 (利用者なし) は止めない (§4.1)
CREATE OR REPLACE FUNCTION app_keep_sender() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF NEW.sender_id IS DISTINCT FROM OLD.sender_id AND app_current_user() IS NOT NULL THEN
    RAISE EXCEPTION 'new row violates row-level security policy: sender_id は変えられません';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS messages_keep_sender ON messages;
CREATE TRIGGER messages_keep_sender BEFORE UPDATE OF sender_id ON messages
  FOR EACH ROW EXECUTE FUNCTION app_keep_sender();

-- 関数は PUBLIC から呼べなくする (本体用・人のいない仕事用には migrate が EXECUTE を渡す)
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname LIKE 'app\_%' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f.sig);
  END LOOP;
END $$;

-- 一時の表を作る権限を PUBLIC から外す (§3.6。DB の持ち主でなければ外せないので、そのときは知らせるだけ)
DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'REVOKE TEMPORARY できませんでした (DB の持ち主で流してください)';
END $$;

-- ─── messages ───
DROP POLICY IF EXISTS messages_select ON messages;
DROP POLICY IF EXISTS messages_insert ON messages;
DROP POLICY IF EXISTS messages_read ON messages;
DROP POLICY IF EXISTS messages_ins ON messages;
DROP POLICY IF EXISTS messages_upd ON messages;
DROP POLICY IF EXISTS messages_del ON messages;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
-- 読む: 自分の部屋 / 自分が送ったもの (退会の知らせを書いた直後に読み返す) / システム管理者 / お知らせの部屋の公開済み (ゲスト以外)
CREATE POLICY messages_read ON messages FOR SELECT USING (
  room_id IN (SELECT unnest(app_my_room_ids()))
  OR sender_id = (SELECT app_current_user())
  OR (SELECT app_current_role()) = 'admin'
  OR (is_published AND (SELECT app_current_role()) IS DISTINCT FROM 'guest' AND app_is_announcement_room(room_id))
);
-- 足す: 自分の部屋に自分の名前で。直す・消す: 自分の部屋 (誰が直せるかはコード)。システム管理者は例外
CREATE POLICY messages_ins ON messages FOR INSERT WITH CHECK (
  (room_id IN (SELECT unnest(app_my_room_ids())) AND sender_id = (SELECT app_current_user()))
  OR (SELECT app_current_role()) = 'admin'
);
CREATE POLICY messages_upd ON messages FOR UPDATE
  USING (room_id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin')
  WITH CHECK (room_id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin');
CREATE POLICY messages_del ON messages FOR DELETE
  USING (room_id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin');

-- ─── room_members ───
DROP POLICY IF EXISTS room_members_select ON room_members;
DROP POLICY IF EXISTS room_members_read ON room_members;
DROP POLICY IF EXISTS room_members_ins ON room_members;
DROP POLICY IF EXISTS room_members_upd ON room_members;
DROP POLICY IF EXISTS room_members_del ON room_members;
ALTER TABLE room_members ENABLE ROW LEVEL SECURITY;
-- 読む: 同じ部屋の人 / 自分の行 (入る瞬間の ON CONFLICT は新しい行を読む決まりで確かめる) / システム管理者
CREATE POLICY room_members_read ON room_members FOR SELECT USING (
  room_id IN (SELECT unnest(app_my_room_ids()))
  OR user_id = (SELECT app_current_user())
  OR (SELECT app_current_role()) = 'admin'
);
-- 足す: その部屋のメンバーが招く / 自分が作った空の部屋に自分 / 機械が自分で入る (人が ID だけで入るのは DB でも止める)
CREATE POLICY room_members_ins ON room_members FOR INSERT WITH CHECK (
  room_id IN (SELECT unnest(app_my_room_ids()))
  OR (user_id = (SELECT app_current_user()) AND (app_room_is_mine_and_empty(room_id) OR (SELECT app_current_is_bot())))
  OR (SELECT app_current_role()) = 'admin'
);
-- 役割を変える: その部屋のメンバー (部屋の管理者かはコード)。外す: その部屋のメンバーか自分の行 (退会)
CREATE POLICY room_members_upd ON room_members FOR UPDATE
  USING (room_id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin')
  WITH CHECK (room_id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin');
CREATE POLICY room_members_del ON room_members FOR DELETE
  USING (room_id IN (SELECT unnest(app_my_room_ids())) OR user_id = (SELECT app_current_user()) OR (SELECT app_current_role()) = 'admin');

-- ─── 投稿にぶら下がる 6 表: 見える投稿のものだけ読める (messages の決まりに任せる)・自分の部屋の投稿にだけ書ける ───
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['voice_transcriptions', 'message_edits', 'message_media', 'link_previews', 'message_tags', 'line_message_links'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_read', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_write', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (EXISTS (SELECT 1 FROM messages m WHERE m.id = message_id))', t || '_read', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL
      USING (app_message_in_my_rooms(message_id) OR (SELECT app_current_role()) = 'admin')
      WITH CHECK (app_message_in_my_rooms(message_id) OR (SELECT app_current_role()) = 'admin')$p$, t || '_write', t);
  END LOOP;
END $$;

-- リアクション: 見える投稿のものだけ読める。付け外しは自分の名前で・自分の部屋の投稿にだけ
ALTER TABLE message_reactions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS message_reactions_read ON message_reactions;
DROP POLICY IF EXISTS message_reactions_write ON message_reactions;
CREATE POLICY message_reactions_read ON message_reactions FOR SELECT USING (EXISTS (SELECT 1 FROM messages m WHERE m.id = message_id));
CREATE POLICY message_reactions_write ON message_reactions FOR ALL
  USING (user_id = (SELECT app_current_user()) AND app_message_in_my_rooms(message_id))
  WITH CHECK (user_id = (SELECT app_current_user()) AND app_message_in_my_rooms(message_id));

-- 消した投稿の控え (決めごと 5): 見る・戻すのはシステム管理者だけ。書くのは人のいない仕事の口座だけ (利用者の口座には足す決まりが無い)
ALTER TABLE deleted_message_contents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dmc_read ON deleted_message_contents;
DROP POLICY IF EXISTS dmc_upd ON deleted_message_contents;
DROP POLICY IF EXISTS dmc_del ON deleted_message_contents;
CREATE POLICY dmc_read ON deleted_message_contents FOR SELECT USING ((SELECT app_current_role()) = 'admin');
CREATE POLICY dmc_upd ON deleted_message_contents FOR UPDATE USING ((SELECT app_current_role()) = 'admin');
CREATE POLICY dmc_del ON deleted_message_contents FOR DELETE USING ((SELECT app_current_role()) = 'admin');

-- タグ (部屋ごと): 自分の部屋のものだけ
ALTER TABLE tags ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tags_all ON tags;
CREATE POLICY tags_all ON tags FOR ALL
  USING (room_id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin')
  WITH CHECK (room_id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin');

-- 既読の位置: 読むのは自分の部屋の分 (「既読 N」を数える) と自分の行。書くのは自分の行だけ
ALTER TABLE room_read_cursors ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rrc_read ON room_read_cursors;
DROP POLICY IF EXISTS rrc_write ON room_read_cursors;
CREATE POLICY rrc_read ON room_read_cursors FOR SELECT
  USING (room_id IN (SELECT unnest(app_my_room_ids())) OR user_id = (SELECT app_current_user()) OR (SELECT app_current_role()) = 'admin');
CREATE POLICY rrc_write ON room_read_cursors FOR ALL
  USING (user_id = (SELECT app_current_user()) OR (SELECT app_current_role()) = 'admin')
  WITH CHECK (user_id = (SELECT app_current_user()) OR (SELECT app_current_role()) = 'admin');

-- タスク (docs/16): 自分のもの・共有されたもの (その部屋にいるとき) が読める。書くのは自分のもの。
--   機械 (AI の班) は頼んだ人のタスクを書くので通す (決めごと 8 = 機械の柵はコードと #564 の印)
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tasks_read ON tasks;
DROP POLICY IF EXISTS tasks_write ON tasks;
CREATE POLICY tasks_read ON tasks FOR SELECT USING (
  owner_id = (SELECT app_current_user())
  OR (shared AND room_id IN (SELECT unnest(app_my_room_ids())))
  OR (SELECT app_current_is_bot())
  OR (SELECT app_current_role()) = 'admin'
);
CREATE POLICY tasks_write ON tasks FOR ALL
  USING (owner_id = (SELECT app_current_user()) OR (SELECT app_current_is_bot()) OR (SELECT app_current_role()) = 'admin')
  WITH CHECK (owner_id = (SELECT app_current_user()) OR (SELECT app_current_is_bot()) OR (SELECT app_current_role()) = 'admin');

-- ─── 人ごとの表: 自分の行だけ ───
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['prompt_pins', 'push_subscriptions', 'heartbeats', 'user_stamp_usage'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_own', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL
      USING (user_id = (SELECT app_current_user()) OR (SELECT app_current_role()) = 'admin')
      WITH CHECK (user_id = (SELECT app_current_user()) OR (SELECT app_current_role()) = 'admin')$p$, t || '_own', t);
  END LOOP;
END $$;

-- ─── 部屋 ───
-- 読む: 自分の部屋 / お知らせの部屋 (ゲスト以外) / 自分が作った部屋 (作った直後の INSERT ... RETURNING を読むため) / 機械 (部屋の ID で入る前に確かめる)
-- 作る: 自分の名前で / 直す・消す: その部屋のメンバー (部屋の管理者かはコード)
ALTER TABLE rooms ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rooms_read ON rooms;
DROP POLICY IF EXISTS rooms_ins ON rooms;
DROP POLICY IF EXISTS rooms_upd ON rooms;
DROP POLICY IF EXISTS rooms_del ON rooms;
CREATE POLICY rooms_read ON rooms FOR SELECT USING (
  id IN (SELECT unnest(app_my_room_ids()))
  OR (is_announcement AND (SELECT app_current_role()) IS DISTINCT FROM 'guest')
  OR created_by = (SELECT app_current_user())
  OR (SELECT app_current_is_bot())
  OR (SELECT app_current_role()) = 'admin'
);
CREATE POLICY rooms_ins ON rooms FOR INSERT WITH CHECK (created_by = (SELECT app_current_user()) OR (SELECT app_current_role()) = 'admin');
CREATE POLICY rooms_upd ON rooms FOR UPDATE
  USING (id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin')
  WITH CHECK (id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin');
CREATE POLICY rooms_del ON rooms FOR DELETE USING (id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin');

-- ─── 部屋にぶら下がる設定: その部屋のメンバーかシステム管理者 ───
--   ★ 全部の部屋に共通の webhook (room_id が空) は「自分の部屋」に入らない。送るのは人のいない仕事の口座 (docs/17 §3.4)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['webhooks', 'agent_contexts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_room', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL
      USING (room_id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin')
      WITH CHECK (room_id IN (SELECT unnest(app_my_room_ids())) OR (SELECT app_current_role()) = 'admin')$p$, t || '_room', t);
  END LOOP;
END $$;

-- 鍵を付けない表 (docs/17 §4): users・stamps・stamp_packs・portal_links・dictionary_terms・dictionary_aliases・organon_sync_runs・removed_media・schema_migrations

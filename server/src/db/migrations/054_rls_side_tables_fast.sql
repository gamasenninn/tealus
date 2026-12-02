-- #674 RLS: 投稿にぶら下がる表の「書く」決まりを、読むときに効かない形に直す (docs/17 §3.5)。
-- ★ 053 は書く決まりを FOR ALL で張っていた。FOR ALL は SELECT にも OR で効くので、読むたびに全部の行で
--   app_message_in_my_rooms(message_id) (行ごとの関数) を呼んでいた。テストの大きさでは見えず、
--   2026-12-02 に本番の写し (投稿 4.9 万・添付 4 万) で測って見つけた:
--     添付の数え上げ 1.7 ms → 6,175 ms / 1 部屋の文字起こし 6.6 ms → 2,893 ms / 検索の候補 370 ms → 3,263 ms
--   直したあと: 24 ms / 26 ms / 270 ms (一般の人。見える行が少ないので素通りより速い)
-- ★ 書く決まりは INSERT / UPDATE / DELETE に分け、「自分の部屋の投稿か」を 1 回の問い合わせにつき 1 回だけ作る形にする
-- ★ 読む決まり (見える投稿のものだけ) は 053 のまま

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['voice_transcriptions', 'message_edits', 'message_media', 'link_previews', 'message_tags', 'line_message_links'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_write', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_ins', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_upd', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_del', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR INSERT
      WITH CHECK (message_id IN (SELECT id FROM messages WHERE room_id IN (SELECT unnest(app_my_room_ids()))) OR (SELECT app_current_role()) = 'admin')$p$, t || '_ins', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR UPDATE
      USING (message_id IN (SELECT id FROM messages WHERE room_id IN (SELECT unnest(app_my_room_ids()))) OR (SELECT app_current_role()) = 'admin')
      WITH CHECK (message_id IN (SELECT id FROM messages WHERE room_id IN (SELECT unnest(app_my_room_ids()))) OR (SELECT app_current_role()) = 'admin')$p$, t || '_upd', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR DELETE
      USING (message_id IN (SELECT id FROM messages WHERE room_id IN (SELECT unnest(app_my_room_ids()))) OR (SELECT app_current_role()) = 'admin')$p$, t || '_del', t);
  END LOOP;
END $$;

-- リアクション: 付け外しは自分の名前で・自分の部屋の投稿にだけ (読むのは 053 の message_reactions_read)
DROP POLICY IF EXISTS message_reactions_write ON message_reactions;
DROP POLICY IF EXISTS message_reactions_ins ON message_reactions;
DROP POLICY IF EXISTS message_reactions_upd ON message_reactions;
DROP POLICY IF EXISTS message_reactions_del ON message_reactions;
CREATE POLICY message_reactions_ins ON message_reactions FOR INSERT
  WITH CHECK (user_id = (SELECT app_current_user()) AND message_id IN (SELECT id FROM messages WHERE room_id IN (SELECT unnest(app_my_room_ids()))));
CREATE POLICY message_reactions_upd ON message_reactions FOR UPDATE
  USING (user_id = (SELECT app_current_user()) AND message_id IN (SELECT id FROM messages WHERE room_id IN (SELECT unnest(app_my_room_ids()))))
  WITH CHECK (user_id = (SELECT app_current_user()) AND message_id IN (SELECT id FROM messages WHERE room_id IN (SELECT unnest(app_my_room_ids()))));
CREATE POLICY message_reactions_del ON message_reactions FOR DELETE
  USING (user_id = (SELECT app_current_user()) AND message_id IN (SELECT id FROM messages WHERE room_id IN (SELECT unnest(app_my_room_ids()))));

-- 行ごとの関数はもう使わない
DROP FUNCTION IF EXISTS app_message_in_my_rooms(uuid);

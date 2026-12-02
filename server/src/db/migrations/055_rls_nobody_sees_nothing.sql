-- #674 RLS: 誰でもない (本体用の口座で利用者が無い = 認証の前の口) には、公開済みのお知らせも見せない。
-- ★ 053 は「ゲストでない」を `app_current_role() IS DISTINCT FROM 'guest'` と書いていたので、役割が無い (利用者なし = NULL) も通っていた。
--   2026-12-02 本番の切り替えの途中、本体用の口座で利用者を載せずに数えると、公開済みのお知らせ 381 件が見えた (docs/17 §3.3 の「閉じる側」に反する)。
--   認証の前の口はお知らせを読まないので、実際に漏れた所は無い
-- ★ 社員 (admin / user) に限る形に直す。ゲスト・利用者なしは見えない

DROP POLICY IF EXISTS messages_read ON messages;
CREATE POLICY messages_read ON messages FOR SELECT USING (
  room_id IN (SELECT unnest(app_my_room_ids()))
  OR sender_id = (SELECT app_current_user())
  OR (SELECT app_current_role()) = 'admin'
  OR (is_published AND (SELECT app_current_role()) IN ('admin', 'user') AND app_is_announcement_room(room_id))
);

DROP POLICY IF EXISTS rooms_read ON rooms;
CREATE POLICY rooms_read ON rooms FOR SELECT USING (
  id IN (SELECT unnest(app_my_room_ids()))
  OR (is_announcement AND (SELECT app_current_role()) IN ('admin', 'user'))
  OR created_by = (SELECT app_current_user())
  OR (SELECT app_current_is_bot())
  OR (SELECT app_current_role()) = 'admin'
);

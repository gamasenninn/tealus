-- 12-13 フォーム 9 (小野さん判断 A): 管理者がパスワードを入れ直したら、それより前にログインした端末は入り直しにする。
-- ★ 以前は鍵 (JWT) が期限 (最長 30 日) まで使えたので、入れ直しても古い端末は使い続けられた (止めるには無効化しかなかった)。
-- ★ 鍵の「最初にログインした時刻」(auth_at、無ければ iat) がこの時刻より前なら断る (middleware/auth.mts・socket/index.mts)。
--   NULL (入れ直したことが無い) は今までどおり
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

-- 057 モニター画面に出さない部屋 (docs/19 §4.2、#693、2026-12-17)
-- ★ 既定は false (出す)。1 対 1 (type = 'direct') はこの列によらず常に出さない (db/queries/monitorScope.mts)
-- ★ 切り替えは今の部屋の設定の口 (PUT /api/rooms/:id) に乗せる = 切り替えられるのは部屋の管理者と Tealus の管理者 (新しい権限の決まりは作らない)
-- ★ チャットでは今までどおり見える。モニターだけの話
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS hide_from_monitor boolean NOT NULL DEFAULT false;

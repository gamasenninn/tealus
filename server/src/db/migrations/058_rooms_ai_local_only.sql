-- 058 「外に出さない」部屋 (docs/18 §4.9・§8 未決 20、#692、2026-12-18 小野さん「A でよい」)
-- ★ 既定は false (今までどおり外の AI が答える)。true の部屋はアシスタントが手元の AI (LH) で答え、外の AI には渡さない
-- ★ 切り替えは部屋の設定の口 (PUT /api/rooms/:id)。付け外しできるのは Tealus のシステム管理者だけ (services/roomUpdate.mts)
-- ★ 256GB の Mac が届くまで、どの部屋にも付けない (12-18 の決まり)。12-22 に repo へ入れた (v0.16.0)
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS ai_local_only boolean NOT NULL DEFAULT false;

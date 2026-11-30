-- 052 タスクの共有 (docs/16 §7.1、2026-11-30 利用者と議論して決めた)
-- ★ タスクごとに「部屋の人に共有する」。見えるのはタスクの部屋のメンバーで、見るだけ (済みにするのは持ち主)
-- ★ 持ち主は変わらない。見える人が増えるだけ
-- ★ 足すだけ (既定 false なので、前の版のまま動いていても壊れない)
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS shared BOOLEAN NOT NULL DEFAULT false;

-- 共有されたものは「部屋ごと」に引く
CREATE INDEX IF NOT EXISTS idx_tasks_shared_room ON tasks (room_id) WHERE shared;

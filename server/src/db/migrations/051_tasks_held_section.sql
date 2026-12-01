-- 051 保留を区分にする (docs/16 §8-7、2026-11-28 02:56 利用者が決定)
-- ★ 状態 (status) の 'held' はあったが、画面から入れる口が無く使われていなかった。保留は区分の 5 つ目 (部屋の中のいちばん最後) にする
-- ★ held_at = 保留にした時刻 (画面に「保留 11/28〜」)。区分を保留に入れたときに入り、出したら消える
-- ★ 前の版のまま動いていても壊れない順: 列を足す → 区分の決まり (CHECK) を外す → 状態の held を区分へ移す → 決まりを入れ直す
-- ★★ 2026-12-01 (v0.14.0 を出す前に v0.13.0 から上げる道をなぞって見つけた): 以前は区分の決まりを外す前に移していたので、
--   状態 held のタスクが 1 件でもある DB では「tasks_section_check に反する」で止まった (本家の DB には held が無く通っていた)。
--   すでに 051 を流した DB は流し直さない (台帳はファイル名で見る)。中身は同じ結果になる
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS held_at TIMESTAMPTZ;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_section_check;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check;

UPDATE tasks SET section = 'held', status = 'open', held_at = COALESCE(held_at, updated_at) WHERE status = 'held';

ALTER TABLE tasks ADD CONSTRAINT tasks_section_check CHECK (section IN ('decide', 'do', 'waiting', 'later', 'held'));
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check CHECK (status IN ('open', 'done'));

/**
 * タスク一覧 (docs/16、#661)。会話から AI がまとめた「自分のやること」を 1 枚で見る。
 * ★ 部屋の見出し → 区分 (決める / 手を動かす / 待ち / 今日でなくてよい) → 1 件 1 行
 * ★ 済みにするのは本人 (□)。AI の「済んだようです」は印で、押せば済み (docs/16 §4.3)
 * ★ 印刷は「いま画面で絞っているもの」をそのまま (2026-11-26 利用者の案)。印刷用の見た目は TaskPage.css の @media print
 * ★ マルチトークの右の帯 (§5.1) では embedded: 「戻る」「印刷」を出さず、「元の会話」は画面を移らずに onOpenSource へ渡す (パネルで開く)
 * ★ 説明をたたむ (11-28 利用者の案): 見出しの切り替えで全部たたむ / 出す (端末で覚える)。たたんでいる間は題名を押すとその 1 件だけ開く (覚えない)。
 *   期限・保留の印と「AI: 済んだようです」はたたんでも出す。印刷は画面のとおり
 * ★ 保留 (11-28、§8-7): 区分の 5 つ目で部屋の最後。題名だけ薄く・「保留 11/28〜」・見出しの残りの数に入れない (隠しはしない)
 * ★ 期限 (タスク 33、§8-6): 題の後ろに〆月/日・期限切れ / 今日までは字で (印刷で色が落ちても読める)。並べ替えない。各行の「直す」で題・ひとこと・区分・期限
 * ★ 部屋 (11-28 採用者の知らせ): 上で部屋を絞っているときに足したら、その部屋に入れる。「直す」で部屋も変えられる (選べるのは自分が入っている部屋)。
 *   「元の会話」は元の投稿のある部屋 (source_room_id) へ飛ぶので、部屋を変えてもつなぎは残す (改善ループ 138。最初は外していた)
 *   絞っている部屋のタスクが表示から消えても (済み・保留へ切り替え)、絞りの選択肢には残す (見えない絞りで足すと見失う)
 * ★ 共有 (11-30、docs/16 §7.1): 「直す」で「部屋の人に共有する」(部屋なしでは付けられない)。他人が共有したものは
 *   自分の一覧に混ぜず、下に「共有されたもの」として持ち主の名前つきで出す (見るだけ・印刷しない)。
 *   絞りの「共有」を選ぶと共有されたものだけを出し、そのときは印刷にも出る (§8-8 の 4「絞りで選べば出せる」)
 * ★ 部屋のアプリ (12-05、§5.2): `/tasks?room=<ID>` か `?room=here` で開くと、最初からその部屋で絞る。「戻る」を出さず、
 *   見出しの数はその部屋の分。枠の中では「元の会話」を外側の画面で開く。見える範囲の決まりは変えない (絞りの初めの値が違うだけ)
 */
import { useLocalToday, notifyTasksChanged } from '../../hooks/useLocalToday';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, RefreshCw, Printer, Plus, ChevronsDownUp, ChevronsUpDown, ChevronRight } from 'lucide-react';
import { api } from '../../services/api';
import type { Task, TaskSection } from '../../types';
import { dueState, dueLabel, countOverdue } from '../../utils/taskDue';
import './TaskPage.css';
import { roomDisplayName } from '../../utils/roomName';
import { sourceTarget, type SourceTarget } from '../../utils/taskSource';
import { roomFromParam, isFramed, sourceUrlForParent } from '../../utils/taskRoomParam';
import { useConfirm } from '../../stores/confirmStore';
import { useAuthStore } from '../../stores/authStore';
import { isGuest } from '../../utils/permissions';

const SECTIONS: { key: TaskSection; label: string }[] = [
  { key: 'decide', label: '決める' },
  { key: 'do', label: '手を動かす' },
  { key: 'waiting', label: '待ち' },
  { key: 'later', label: '今日でなくてよい' },
  { key: 'held', label: '保留' },
];
/** 絞りの「共有」: 他人が共有したものだけを出す (本体へは status として送らない) */
const SHARED = 'shared';
const STATUS_FILTERS: { key: string | undefined; label: string }[] = [
  { key: undefined, label: '残り' },
  { key: 'done', label: '済み' },
  { key: 'held', label: '保留' },
  { key: 'all', label: 'すべて' },
  { key: SHARED, label: '共有' },
];
const NO_ROOM = '__none__';
/** 部屋のアプリとして開いているとき、見えている間に引き直す間隔 */
const APP_REFRESH_MS = 30_000;
const FOLD_KEY = 'taskNotesFolded';
const readFolded = () => { try { return localStorage.getItem(FOLD_KEY) === '1'; } catch { return false; } };
const writeFolded = (v: boolean) => { try { localStorage.setItem(FOLD_KEY, v ? '1' : '0'); } catch { /* 覚えられなくても画面は動く */ } };

interface Group { key: string; name: string; tasks: Task[] }
interface Draft { title: string; note: string; section: TaskSection; due: string; room: string; shared: boolean }
interface RoomOption { id: string; name: string }

/** 作った日 (月/日)。番号は会社全体の通し番号なので、いつのものかは横に添える (docs/16 §8-5、11-26 利用者) */
const madeOn = (iso: string) => { const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()}`; };

/** 本体が返した順 (部屋名 → 部屋なしは最後 → 区分 → 並び) のまま、部屋ごとに束ねる */
function groupByRoom(tasks: Task[]): Group[] {
  const groups: Group[] = [];
  for (const t of tasks) {
    const key = t.room_id ?? NO_ROOM;
    let g = groups.find((x) => x.key === key);
    if (!g) { g = { key, name: t.room_id ? (t.room_name ?? '(入っていない部屋)') : '部屋なし', tasks: [] }; groups.push(g); }
    g.tasks.push(t);
  }
  return groups;
}

interface TaskPageProps {
  /** docs/16 §5.1 マルチトークの右の帯の中 */
  embedded?: boolean;
  /** 帯の「元の会話」: 画面を移らずに、部屋と発言を渡す (マルチトークがパネルで開く) */
  onOpenSource?: (src: { id: string; name: string; msgId: string }) => void;
}

/**
 * ★ 改善ループ 153: お客様 (guest) には一覧も足す欄も出さず、案内 1 枚だけ (引きにも行かない)。
 *   部屋のアプリに置いたタスクをお客様が開くと、赤字「お客様の口座ではタスクを使えません」の下に
 *   「残っているタスクはありません」と「足す」が並び、30 秒ごとに断られる引き直しを続けていた
 */
function TaskPage(props: TaskPageProps = {}) {
  const user = useAuthStore((s) => s.user);
  if (isGuest(user)) return <div className="task-page"><div className="task-empty">タスクは社員用の機能です。</div></div>;
  return <TaskPageInner {...props} />;
}

function TaskPageInner({ embedded = false, onOpenSource }: TaskPageProps = {}) {
  const navigate = useNavigate();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [status, setStatus] = useState<string | undefined>(undefined);
  // 部屋のアプリとして開いたときの部屋 (§5.2)。マルチトークの帯 (embedded) は URL を見ない
  const [params] = useSearchParams();
  const [appRoom] = useState(() => (embedded ? '' : roomFromParam(params.get('room'))));
  const [room, setRoom] = useState(appRoom);
  const [roomLabel, setRoomLabel] = useState('');
  const [loading, setLoading] = useState(true);
  // 印刷の「〜時点」は引けた時刻 (改善ループ 141。以前は最後に描き直した時刻で、中身と食い違った)
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newNote, setNewNote] = useState('');
  const [newDue, setNewDue] = useState('');
  const [addMore, setAddMore] = useState(false);
  // ★ 12-05 タスク 119: 足す先の部屋 ('' = 部屋なし) と、欄を出している見出し (null = 下の「足す」)
  const [newRoom, setNewRoom] = useState('');
  const [addAt, setAddAt] = useState<string | null>(null);
  const addingRef = useRef(false);
  const fetchSeq = useRef(0);
  const [newSection, setNewSection] = useState<TaskSection>('do');
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>({ title: '', note: '', section: 'do', due: '', room: '', shared: false });
  const [sharedTasks, setSharedTasks] = useState<Task[]>([]);
  const viewShared = status === SHARED;
  const [myRooms, setMyRooms] = useState<RoomOption[] | null>(null);
  const [folded, setFolded] = useState(readFolded);
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const toggleFolded = () => { const v = !folded; setFolded(v); writeFolded(v); setOpened(new Set()); };
  const toggleOpened = (id: string) => setOpened((o) => { const n = new Set(o); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  /** 自分の一覧と共有されたものを一緒に引く。共有の口が無い前の本体なら、共有されたものは空にする */
  const fetchBoth = useCallback(async (s: string | undefined) => {
    // ★ 改善ループ 149: 絞りを続けて押したとき、遅れて届いた前の絞りの答えで上書きしない
    //   (「残り」を選んでいるのに済みの一覧が並ぶことがあった)。いちばん新しい頼みの答えだけを使う
    const seq = ++fetchSeq.current;
    const [own, shared] = await Promise.all([
      api.listTasks(s && s !== SHARED ? { status: s } : {}),
      api.listSharedTasks().catch(() => ({ tasks: [] as Task[] })),
    ]);
    if (seq !== fetchSeq.current) return false;
    setTasks(own.tasks || []);
    setSharedTasks(shared.tasks || []);
    return true;   // この答えを使った (捨てたときは false。呼ぶ側は「読み終えた」扱いにしない)
  }, []);

  // 引いて並べる。初めの読み込みと「引き直す」の違いは、どちらの「読んでいます」を出すかだけ (リファクタリングループ 10 で 2 つの写しを 1 つに)
  const fetchWith = useCallback(async (s: string | undefined, setBusy: (b: boolean) => void) => {
    setBusy(true);
    const mine = fetchSeq.current + 1;   // この頼みの番号 (fetchBoth が進める)
    try {
      if (await fetchBoth(s)) { setLoadedAt(new Date()); setError(''); }
    } catch (err) {
      if (mine === fetchSeq.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      // ★ 改善ループ 152: 後から出した頼みがまだ走っているなら、「読んでいます」はその頼みが消す
      //   (捨てた答えで消すと、新しい絞りの印の下に前の一覧が一瞬出た)
      if (mine === fetchSeq.current) setBusy(false);
    }
  }, [fetchBoth]);

  useEffect(() => { fetchWith(status, setLoading); }, [fetchWith, status]);

  // タスク 32: AI が足したものは開き直さないと出なかった。今の絞りのまま引き直し、引いている間も一覧は消さない
  // ★ 改善ループ 153: 引き直しで残りの数が変わったら、メニューの「残り」の数にも知らせる。以前は AI が足した分・別の端末で
  //   済みにした分がメニューに出ず、この画面の見出しと数が違って見えた (人がこの窓で足す・済みにしたときだけ知らせていた)
  const refetched = useRef(false);
  const lastOpen = useRef<number | null>(null);
  useEffect(() => {
    if (status !== undefined) { refetched.current = false; return; }   // 残り以外の絞りでは数えない。印も下ろす (戻した瞬間に余分な合図が飛んだ。157)
    const n = tasks.filter((t) => t.status !== 'done' && t.section !== 'held').length;
    if (refetched.current && lastOpen.current !== null && lastOpen.current !== n) notifyTasksChanged();
    refetched.current = false;
    lastOpen.current = n;
  }, [tasks, status]);
  const reload = () => { refetched.current = true; return fetchWith(status, setReloading); };

  // ★ 改善ループ 151 (docs/16 §5.2): 開いたままでも新しくする。画面が表に戻ったときと、部屋のアプリとして開いているときは
  //   見えている間 30 秒ごとに、静かに引き直す (「読んでいます」を出さない)。以前は開いたとき・絞りを変えたとき・「読み直す」だけで、
  //   部屋で AI に「タスクに足して」と頼んでも、すぐ下の枠には出なかった。
  //   「直す」「足す」を開いている間は引かない (打っている途中の中身を動かさない)
  const quietRef = useRef<() => void>(() => {});
  quietRef.current = () => {
    if (document.visibilityState !== 'visible' || editing !== null || adding || loading || reloading) return;
    refetched.current = true;
    void fetchBoth(status).then((used) => { if (used) { setLoadedAt(new Date()); setError(''); } }).catch(() => { /* 次の回でまた引く。出ている一覧はそのまま */ });
  };
  useEffect(() => {
    const onVisible = () => quietRef.current();
    document.addEventListener('visibilitychange', onVisible);
    const timer = appRoom ? setInterval(() => quietRef.current(), APP_REFRESH_MS) : null;
    return () => { document.removeEventListener('visibilitychange', onVisible); if (timer) clearInterval(timer); };
  }, [appRoom]);

  const rooms = useMemo(() => {
    const list = groupByRoom(viewShared ? sharedTasks : tasks).map((g) => ({ key: g.key, name: g.name }));
    if (!room || list.some((r) => r.key === room)) return list;
    // 絞っている部屋が表示に無いとき (済みへ切り替えた・部屋のアプリでまだタスクが無い) も選択肢に残す
    const name = roomLabel || myRooms?.find((r) => r.id === room)?.name || 'この部屋';
    return [...list, { key: room, name }];
  }, [tasks, sharedTasks, viewShared, room, roomLabel, myRooms]);
  // 足す先: 部屋を 1 つに絞っているときはその部屋 (「部屋なし」・全部のときは部屋なし)
  const addRoom = room && room !== NO_ROOM ? rooms.find((r) => r.key === room) ?? null : null;
  const byRoom = useCallback((list: Task[]) => (room ? list.filter((t) => (t.room_id ?? NO_ROOM) === room) : list), [room]);
  const shown = useMemo(() => (viewShared ? [] : groupByRoom(byRoom(tasks))), [tasks, byRoom, viewShared]);
  // 共有されたもの: 自分の一覧の下 (見るだけ・印刷しない)。絞りの「共有」ではこれだけを出し、印刷にも出す
  const sharedShown = useMemo(() => groupByRoom(byRoom(sharedTasks)), [sharedTasks, byRoom]);

  // 欄を出す見出し。その見出しが表示から消えていたら (絞りを変えた・引き直しで無くなった) 下に出す (開いたままの欄を見失わない)
  const bandAdd = adding && addAt !== null && !viewShared && shown.some((g) => g.key === addAt) ? addAt : null;

  const setDone = async (t: Task, done: boolean) => {
    const next = done ? 'done' : 'open';
    // ★ 改善ループ 152: 走っている引き直しの答えは捨てる (番号を進める)。静かな引き直しの最中に □ を押すと、
    //   押す前の答えが後から届いて、押したばかりの済みが元に戻って見えた
    fetchSeq.current++;
    setLoading(false); setReloading(false);
    setTasks((ts) => ts.map((x) => (x.id === t.id ? { ...x, status: next, ai_suggests_done: done ? false : x.ai_suggests_done } : x)));
    try {
      await api.updateTask(t.id, { status: next });
      notifyTasksChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      fetchWith(status, setLoading);
    }
  };

  /** 足す欄を閉じて、中身を空に戻す (次に開いたとき、前のひとこと・期限が残らない) */
  const closeAdd = () => { setNewTitle(''); setNewNote(''); setNewDue(''); setAddMore(false); setAdding(false); setAddAt(null); };
  const add = async () => {
    const title = newTitle.trim();
    if (!title) return;
    // ★ 改善ループ 149: 足している間は 2 回目を受けない (「追加」を続けて押すと同じタスクが 2 件でき、通し番号も 2 つ使った)
    if (addingRef.current) return;
    addingRef.current = true;
    try {
      // ひとことと期限は、入れたときだけ送る (「くわしく」を開かなければ今までと同じ中身)
      const note = newNote.trim();
      const addedTo = newRoom || NO_ROOM;
      await api.addTask({ title, section: newSection, room_id: newRoom || null, ...(note ? { note } : {}), ...(newDue ? { due_date: newDue } : {}) });
      // ★ 157: 部屋で絞ったまま、足す先に別の部屋を選んで足すと、足したものが絞りの外で見えなかった → 絞りを足した先に合わせる
      //   (部屋のアプリは足す先を選べないので変わらない)
      if (!appRoom && room && room !== addedTo) { setRoom(addedTo); setRoomLabel(addedTo === NO_ROOM ? '' : newRoomName); }
      closeAdd();
      notifyTasksChanged();
      // ★ 改善ループ 153: 絞りが「済み」などのまま足すと、足したもの (残りに入る) が見えず、欄が閉じるだけだった → 残りに戻す
      if (status !== undefined) setStatus(undefined);
      else fetchWith(status, setLoading);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      addingRef.current = false;
    }
  };

  /** 自分の部屋の一覧 (「直す」の選択肢・部屋のアプリの部屋の名前)。引くのは 1 回だけ */
  const loadMyRooms = useCallback(() => {
    api.getRooms()
      .then((d) => setMyRooms((d.rooms || []).map((r) => ({ id: r.id, name: roomDisplayName(r, '1 対 1') }))))
      // ★ 157: 失敗のときは「まだ引いていない」のままにする (次に「直す」「足す」を開いたとき引き直す)。空の一覧を入れると
      //   「どの部屋にも入っていない」と読まれ、見出しの「＋」が全部消え、足す先が黙って部屋なしに変わった
      .catch((err) => { setError(err instanceof Error ? err.message : String(err)); });
  }, []);
  // 部屋のアプリ: まだタスクの無い部屋でも名前を出せるように、最初に引いておく
  useEffect(() => { if (appRoom) loadMyRooms(); }, [appRoom, loadMyRooms]);

  /** 足す欄を開く。at = 部屋の見出しの「＋」から開いたときのその見出し (無ければ下の「足す」)。足す先は開くたびに決め直す (前の部屋を引きずらない) */
  const openAdd = (at: string | null) => {
    if (addingRef.current) return;   // 追加を送っている間は開き直さない (終わった時点で、打ち始めた中身ごと閉じていた。改善ループ 153)
    setNewRoom(at === null ? (addRoom ? addRoom.key : '') : at === NO_ROOM ? '' : at);
    setAddAt(at);
    setAdding(true);
    if (myRooms === null) loadMyRooms();   // 足す先の選択肢 (「直す」と同じ一覧)。引くのは 1 回だけ
  };
  // 足す先の選択肢: 自分が入っている部屋。引けるまでは、タスクのある部屋だけを出しておく (選んだ部屋が消えて見えないように)
  // ★ 改善ループ 153: 一覧が引けたあとは、もう入っていない部屋 (抜けた部屋のタスクが残っている) を足す先に出さない (本体が 403 で断る)
  const addRoomOptions: RoomOption[] = myRooms ?? rooms.filter((r) => r.key !== NO_ROOM).map((r) => ({ id: r.key, name: r.name }));
  // 足す欄を開いたあとに部屋の一覧が届き、選んでいた部屋がもう入っていない部屋だったら、部屋なしに戻す
  //   (選びは「部屋なし」に見えるのに、抜けた部屋へ送って断られた。改善ループ 154)
  useEffect(() => {
    if (!appRoom && myRooms && newRoom && !myRooms.some((m) => m.id === newRoom)) setNewRoom('');
  }, [appRoom, myRooms, newRoom]);
  const canAddTo = (key: string) => key === NO_ROOM || myRooms === null || myRooms.some((m) => m.id === key);
  const newRoomName = newRoom ? addRoomOptions.find((r) => r.id === newRoom)?.name ?? '' : '';

  const startEdit = (t: Task) => {
    setDraft({ title: t.title, note: t.note ?? '', section: t.section, due: t.due_date ?? '', room: t.room_id ?? '', shared: !!t.shared });
    setEditing(t.id);
    // 部屋の選択肢は、はじめて「直す」を開いたときに 1 回だけ引く
    if (myRooms === null) loadMyRooms();
  };
  /** 「直す」の部屋の選択肢。今の部屋が一覧に無くても (抜けた部屋など) 残す */
  const roomOptions = (t: Task): RoomOption[] => {
    const list = myRooms ?? [];
    return t.room_id && !list.some((r) => r.id === t.room_id) ? [...list, { id: t.room_id, name: t.room_name ?? '(入っていない部屋)' }] : list;
  };

  // タスク 33 「直す」: 題・ひとこと・区分・期限をその場で。期限は空 (null) にもできる
  const saveEdit = async (t: Task) => {
    const title = draft.title.trim();
    if (!title) return;
    const fields: Parameters<typeof api.updateTask>[1] = { title, note: draft.note.trim() || null, section: draft.section, due_date: draft.due || null };
    if (draft.room !== (t.room_id ?? '')) fields.room_id = draft.room || null;
    // 共有は部屋があるときだけ (部屋を外すと本体が共有も外す)
    const sharedNext = !!draft.room && draft.shared;
    if (sharedNext !== !!t.shared) fields.shared = sharedNext;
    try {
      const res = await api.updateTask(t.id, fields);
      fetchSeq.current++; setLoading(false); setReloading(false);   // 保存の前に出ていた引き直しの答えで、直した中身を上書きしない (改善ループ 152)
      setTasks((ts) => ts.map((x) => (x.id === t.id ? { ...x, ...fields, ...(res?.task ?? {}) } as Task : x)));
      setEditing(null);
      setError('');
      notifyTasksChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // ★ 消す (12-05 小野さん判断、docs/16 §4.1)。「直す」の中から、確かめてから。間違えて足したもの・重なったものを片づける手段が無かった
  //   (済みにするしかなかった)。消せるのは自分のタスクだけ (本体が確かめる)。AI は消せない (§4.2)
  const confirm = useConfirm();
  const remove = async (t: Task) => {
    const ok = await confirm({ body: `「${t.title}」を消しますか? 元には戻せません。`, okLabel: '消す', danger: true });
    if (!ok) return;
    try {
      await api.deleteTask(t.id);
      fetchSeq.current++; setLoading(false); setReloading(false);
      setTasks((ts) => ts.filter((x) => x.id !== t.id));
      setEditing(null);
      setError('');
      notifyTasksChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // 保留は数えない (時間稼ぎが効くように。一覧には出す)
  // 部屋のアプリでは、いま絞っている部屋の分だけを数える (ふつうの画面は今までどおり全部)
  const counted = appRoom ? byRoom(tasks) : tasks;
  const remaining = counted.filter((t) => t.status !== 'done' && t.section !== 'held').length;
  const today = useLocalToday();   // ★ 改善ループ 141: 開きっぱなしで 0 時を越しても印が前の日のままにならない
  const overdue = countOverdue(counted, today);

  // 「元の会話」へ飛ぶ。行き先の決まりは utils/taskSource (自分の一覧と共有されたもので同じ)
  const openSource = (src: SourceTarget) => {
    if (embedded && onOpenSource) onOpenSource({ id: src.roomId, name: src.name, msgId: src.msgId });
    // 部屋のアプリの枠の中で画面を移ると、枠の中に Tealus がもう 1 つ出る。1 つ外側の画面で開く
    // (いちばん外で開くと、マルチトークではパネルを並べた画面ごと置き換わった。改善ループ 148)
    else if (isFramed()) window.open(sourceUrlForParent(src.roomId, src.msgId), '_parent');
    else navigate(`/rooms/${src.roomId}?msg=${src.msgId}`);
  };
  /** 共有されたもの (見るだけ)。□ は出さず、済み / まだを字で。持ち主の名前を添える */
  // ★ 足す欄 (12-05 タスク 119)。下の「足す」からも、部屋の見出しの「＋」からも同じ欄を出す (出す場所だけが違う)
  const addForm = () => (
    <div className="task-add-form">
      {!appRoom && (
        <label className="task-add-room-pick">足す先
          <select aria-label="足す先の部屋" value={newRoom} onChange={(e) => setNewRoom(e.target.value)}>
            <option value="">部屋なし</option>
            {addRoomOptions.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </label>
      )}
      {/* 部屋のアプリは選びを出さないので、足す先を字で見せる */}
      {appRoom && newRoomName && <p className="task-add-room">{`# ${newRoomName} に足します`}</p>}
      <input placeholder="やること" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
      <select aria-label="区分" value={newSection} onChange={(e) => setNewSection(e.target.value as TaskSection)}>
        {SECTIONS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
      </select>
      <button className="task-add-ok" onClick={add}>追加</button>
      <button className="task-add-cancel" onClick={closeAdd}>やめる</button>
      {/* ★ 12-05 小野さん判断: 足すときに、ひとことと期限も入れられる。ふだんは 1 行のまま、「くわしく」を押したときだけ出す */}
      {addMore ? (
        <div className="task-add-more">
          <input placeholder="ひとこと (メモ)" value={newNote} onChange={(e) => setNewNote(e.target.value)} />
          <label>期限<input type="date" aria-label="期限" value={newDue} onChange={(e) => setNewDue(e.target.value)} /></label>
        </div>
      ) : (
        <button type="button" className="task-add-more-open" onClick={() => setAddMore(true)}>くわしく</button>
      )}
    </div>
  );

  const renderShared = (groups: Group[]) => groups.map((g) => (
    <section key={`shared-${g.key}`} className="task-group shared" role="region" aria-label={`共有: ${g.name}`}>
      <h2 className="task-group-title"><span>{`# ${g.name}`}</span><span className="task-group-count">{g.tasks.length} 件</span></h2>
      {g.tasks.map((t) => { const src = sourceTarget(t); return (
        <div key={t.id} className={`task-item shared-item ${t.status === 'done' ? 'done' : ''}`}>
          <span className={`task-shared-state ${t.status === 'done' ? 'done' : ''}`}>{t.status === 'done' ? '済み' : 'まだ'}</span>
          <div className="task-body">
            <div className="task-title">
              <span className="task-no">{t.number}</span>
              <span className="task-title-text">{t.title}</span>
              <span className="task-owner">{t.owner_name ?? ''}</span>
              {t.due_date && <span className="task-due">{dueLabel(t.due_date)}</span>}
              {dueState(t, today) === 'overdue' && <span className="task-due-flag overdue">期限切れ</span>}
              {dueState(t, today) === 'today' && <span className="task-due-flag today">今日まで</span>}
              {t.status === 'done' && t.done_at && <span className="task-done-on">{madeOn(t.done_at)} 済</span>}
            </div>
            {(t.note || src) && (
              <div className="task-note">
                {t.note}
                {src && <button className="task-source no-print" onClick={() => openSource(src)}>元の会話 ›</button>}
              </div>
            )}
          </div>
        </div>
      ); })}
    </section>
  ));

  return (
    <div className={embedded ? 'task-page embedded' : 'task-page'}>
      <header className="task-header no-print">
        {!embedded && !appRoom && !isFramed() && <button className="task-back" onClick={() => (window.history.length > 1 ? navigate(-1) : navigate('/talk'))} aria-label="戻る"><ArrowLeft size={22} /></button>}
        <h1>タスク{status === undefined && <span className="task-count">{remaining}</span>}
          {overdue > 0 && <span className="task-overdue-count" aria-label={`期限切れ ${overdue} 件`}>{overdue}</span>}
        </h1>
        <button className="task-fold" onClick={toggleFolded} aria-label={folded ? '説明を出す' : '説明をたたむ'} title={folded ? '説明を出す' : '説明をたたむ'}>
          {folded ? <ChevronsUpDown size={18} /> : <ChevronsDownUp size={18} />}
        </button>
        <button className={`task-reload ${reloading ? 'spinning' : ''}`} onClick={reload} disabled={reloading || loading} aria-label="読み直す" title="読み直す"><RefreshCw size={18} /></button>
        {!embedded && <button className="task-print" onClick={() => window.print()}><Printer size={18} /> 印刷</button>}
      </header>

      <h1 className="task-print-title print-only">
        {viewShared ? '共有されたタスク' : 'タスク'} <span>{(loadedAt ?? new Date()).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })} 時点</span>
      </h1>

      <div className="task-filters no-print">
        {STATUS_FILTERS.map((f) => (
          <button key={f.label} className={`task-chip ${status === f.key ? 'active' : ''}`} onClick={() => setStatus(f.key)}>{f.label}</button>
        ))}
        <label className="task-room-filter">
          <span className="sr-only">部屋</span>
          <select aria-label="部屋" value={room} onChange={(e) => { setRoom(e.target.value); setRoomLabel(e.target.selectedOptions[0]?.textContent ?? ''); }}>
            <option value="">部屋: すべて</option>
            {rooms.map((r) => <option key={r.key} value={r.key}>{r.name}</option>)}
          </select>
        </label>
      </div>

      {error && <div className="task-error no-print">{error}</div>}

      {loading ? (
        <div className="task-empty">読み込み中...</div>
      ) : viewShared ? (
        sharedShown.length === 0 ? (error ? null : <div className="task-empty">共有されたタスクはありません</div>) : renderShared(sharedShown)
      ) : shown.length === 0 ? (
        // 読み込みに失敗したとき (上に赤字) は「ありません」を出さない (失敗と空を同じ画面にしない。改善ループ 153)
        error ? null : <div className="task-empty">{status === undefined ? '残っているタスクはありません' : 'タスクはありません'}</div>
      ) : (
        shown.map((g) => (
          <section key={g.key} className="task-group" role="region" aria-label={g.name}>
            <h2 className="task-group-title"><span>{g.key === NO_ROOM ? g.name : `# ${g.name}`}</span>
              <span className="task-group-right">
                <span className="task-group-count">{g.tasks.length} 件</span>
                {/* ★ 12-05 タスク 119: 見出しの右端の小さい「＋」。その部屋に足す (目立たせない・印刷に出さない・部屋のアプリでは出さない) */}
                {!appRoom && canAddTo(g.key) && <button type="button" className="task-group-add no-print" aria-label={`${g.name} に追加`} onClick={() => openAdd(g.key)}>＋</button>}
              </span>
            </h2>
            {bandAdd === g.key && <div className="task-add task-add-inline no-print">{addForm()}</div>}
            {SECTIONS.filter((s) => g.tasks.some((t) => t.section === s.key)).map((s) => (
              <div key={s.key} className="task-section">
                <div className={`task-section-label sec-${s.key}`}>{s.label}</div>
                {g.tasks.filter((t) => t.section === s.key).map((t) => (
                  <div key={t.id} className={`task-item ${t.status === 'done' ? 'done' : ''} ${t.section === 'held' ? 'held' : ''}`}>
                    <input
                      type="checkbox"
                      className="task-check"
                      aria-label={t.title}
                      checked={t.status === 'done'}
                      onChange={(e) => setDone(t, e.target.checked)}
                    />
                    {editing === t.id ? (
                    <form className="task-edit-form no-print" aria-label="直す" onSubmit={(e) => { e.preventDefault(); saveEdit(t); }}>
                      <label>題<input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label>
                      <label>ひとこと<textarea rows={2} value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} /></label>
                      <div className="task-edit-row">
                        <label>区分
                          <select value={draft.section} onChange={(e) => setDraft({ ...draft, section: e.target.value as TaskSection })}>
                            {SECTIONS.map((s2) => <option key={s2.key} value={s2.key}>{s2.label}</option>)}
                          </select>
                        </label>
                        <label>期限<input type="date" value={draft.due} onChange={(e) => setDraft({ ...draft, due: e.target.value })} /></label>
                        <button type="button" className="task-edit-clear" onClick={() => setDraft({ ...draft, due: '' })}>期限なし</button>
                      </div>
                      <div className="task-edit-row">
                        <label>部屋
                          <select value={draft.room} onChange={(e) => setDraft({ ...draft, room: e.target.value })}>
                            <option value="">部屋なし</option>
                            {roomOptions(t).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                          </select>
                        </label>
                        <label className="task-edit-share">
                          <input type="checkbox" checked={!!draft.room && draft.shared} disabled={!draft.room}
                            onChange={(e) => setDraft({ ...draft, shared: e.target.checked })} />
                          部屋の人に共有する{!draft.room && ' (部屋を選ぶと共有できます)'}
                        </label>
                      </div>

                      <div className="task-edit-row">
                        <button type="submit" className="task-edit-save" disabled={!draft.title.trim()}>保存</button>
                        <button type="button" className="task-edit-cancel" onClick={() => setEditing(null)}>やめる</button>
                        <button type="button" className="task-edit-delete" onClick={() => remove(t)}>消す</button>
                      </div>
                    </form>
                    ) : (
                    (() => {
                    // 「元の会話」の行き先 (元の部屋に持ち主がいなければ出さない。改善ループ 147) は utils/taskSource
                    const src = sourceTarget(t);
                    const hasNote = !!(t.note || src);
                    const noteShown = hasNote && (!folded || opened.has(t.id));
                    return (
                    <div className="task-body">
                      <div className="task-title">
                        {folded && hasNote && (
                          <button className={`task-note-toggle no-print ${noteShown ? 'open' : ''}`} onClick={() => toggleOpened(t.id)}
                            aria-expanded={noteShown} aria-label={`${noteShown ? '説明を閉じる' : '説明を開く'}: ${t.title}`}>
                            <ChevronRight size={16} />
                          </button>
                        )}
                        <span className="task-no">{t.number}</span>
                        <span className="task-date">{madeOn(t.created_at)}</span>
                        <span className="task-title-text">{t.title}</span>
                        {t.due_date && <span className="task-due">{dueLabel(t.due_date)}</span>}
                        {dueState(t, today) === 'overdue' && <span className="task-due-flag overdue">期限切れ</span>}
                        {dueState(t, today) === 'today' && <span className="task-due-flag today">今日まで</span>}
                        {t.section === 'held' && t.held_at && t.status !== 'done' && <span className="task-held">保留 {madeOn(t.held_at)}〜</span>}
                        {t.shared && <span className="task-shared-badge" title="部屋の人に共有しています">共有</span>}
                      </div>
                      {noteShown && (
                        <div className="task-note">
                          {t.note}
                          {src && <button className="task-source no-print" onClick={() => openSource(src)}>元の会話 ›</button>}
                        </div>
                      )}
                      {t.ai_suggests_done && t.status !== 'done' && (
                        <button className="task-ai-done" onClick={() => setDone(t, true)}>AI: 済んだようです ✓</button>
                      )}
                    </div>
                    );
                    })()
                    )}
                    {editing !== t.id && <button className="task-edit no-print" onClick={() => startEdit(t)}>直す</button>}
                  </div>
                ))}
              </div>
            ))}
          </section>
        ))
      )}

      {!loading && !viewShared && sharedShown.length > 0 && (
        <div className="task-shared-block no-print">
          <h2 className="task-shared-heading">共有されたもの</h2>
          {renderShared(sharedShown)}
        </div>
      )}

      {!viewShared && <div className="task-add no-print">
        {adding && bandAdd === null ? (
          addForm()
        ) : (
          <button className="task-add-open" onClick={() => openAdd(null)}><Plus size={18} /> 足す</button>
        )}
        <p className="task-hint">AI が会話からまとめて足します。手でも足せます。</p>
      </div>}
    </div>
  );
}

export default TaskPage;

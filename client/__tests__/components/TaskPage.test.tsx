/**
 * タスク一覧の画面 (docs/16、#661)。部屋の見出し → 区分 → 1 件 1 行。□で済み・AI の「済んだようです」は押せば済み。
 * ★ 印刷は「いま画面で絞っているもの」をそのまま (2026-11-26 利用者の案)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Task } from '../../src/types';

const base: Omit<Task, 'id' | 'number' | 'title' | 'section' | 'room_id' | 'room_name'> = {
  owner_id: 'u1', note: null, status: 'open', source_message_ids: [], ai_suggests_done: false,
  created_by: 'u1', done_at: null, done_by: null, sort_order: 0, due_date: null, created_at: '2026-11-26T00:00:00Z', updated_at: '2026-11-26T00:00:00Z',
};
const TASKS: Task[] = [
  { ...base, id: 't1', number: 1, title: 'ビルドしてよいか', section: 'decide', room_id: 'r1', room_name: '開発', note: 'よければ一言', source_message_ids: ['m1'] },
  { ...base, id: 't2', number: 5, title: 'タスクを登録', section: 'do', room_id: 'r1', room_name: '開発', ai_suggests_done: true },
  { ...base, id: 't3', number: 3, title: '返事を待つ', section: 'waiting', room_id: 'r2', room_name: '業務' },
  { ...base, id: 't4', number: 12, title: '個人のこと', section: 'do', room_id: null, room_name: null },
];

const api = vi.hoisted(() => ({
  listTasks: vi.fn(),
  listSharedTasks: vi.fn(),
  updateTask: vi.fn(async () => ({ task: {} })),
  deleteTask: vi.fn(async () => ({})),
  addTask: vi.fn(async () => ({ task: {} })),
  getRooms: vi.fn(async () => ({ rooms: [
    { id: 'r1', type: 'group', name: '開発' }, { id: 'r2', type: 'group', name: '業務' }, { id: 'r3', type: 'group', name: '検査' },
    { id: 'r4', type: 'direct', name: null, partner_display_name: '田中' },
  ] })),
}));
vi.mock('../../src/services/api', () => ({ api }));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => navigate }));

import TaskPage from '../../src/components/tasks/TaskPage';

const renderPage = () => render(<MemoryRouter><TaskPage /></MemoryRouter>);

describe('TaskPage', () => {
  beforeEach(() => {
    // ★ 2027-01-01 年が変わって 3 本落ちた: 日付は今年なら「月/日」、違う年なら「年/月/日」(utils/taskDue)。既定の「今日」を 2026-11-30 に留める
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 30, 10, 0));
    api.listTasks.mockReset().mockResolvedValue({ tasks: TASKS });
    api.listSharedTasks.mockReset().mockResolvedValue({ tasks: [] });
    api.updateTask.mockClear(); api.addTask.mockClear(); navigate.mockClear();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('部屋の見出し → 区分 → 1 件。部屋なしは最後に「部屋なし」', async () => {
    renderPage();
    await screen.findByText('ビルドしてよいか');
    const groups = screen.getAllByRole('region').map((g) => g.getAttribute('aria-label'));
    expect(groups).toEqual(['開発', '業務', '部屋なし']);
    const dev = within(screen.getByRole('region', { name: '開発' }));
    expect(dev.getByText('決める')).toBeTruthy();
    expect(dev.getByText('手を動かす')).toBeTruthy();
    expect(dev.getByText('よければ一言')).toBeTruthy();
  });

  it('★ 各行に番号 (会社全体の通し番号。並びの位置ではない)', async () => {
    renderPage();
    await screen.findByText('ビルドしてよいか');
    const nos = Array.from(document.querySelectorAll('.task-no')).map((e) => e.textContent);
    expect(nos).toEqual(['1', '5', '3', '12']);
  });

  it('★ 番号の横に作った日 (月/日)。番号に日付を入れない代わり (docs/16 §8-5)', async () => {
    api.listTasks.mockResolvedValue({ tasks: [{ ...TASKS[0], created_at: new Date(2026, 10, 3, 9, 0).toISOString() }] });
    renderPage();
    await screen.findByText('ビルドしてよいか');
    expect(document.querySelector('.task-date')?.textContent).toBe('11/3');
  });

  it('□ を押すと済みにする', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'ビルドしてよいか' }));
    await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('t1', { status: 'done' }));
  });

  it('AI の「済んだようです」は印として出て、押せば済み', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /済んだようです/ }));
    await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('t2', { status: 'done' }));
    await waitFor(() => expect(screen.queryAllByRole('button', { name: /済んだようです/ })).toHaveLength(0));
  });

  it('元の会話へ: その投稿の位置で部屋を開く', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /元の会話/ }));
    expect(navigate).toHaveBeenCalledWith('/rooms/r1?msg=m1');
  });

  it('★ 改善ループ 147: 元の部屋に持ち主がいない (source_room_id が null で返る) なら「元の会話」を出さない (タスクの部屋へ落として別の部屋を開いていた)', async () => {
    api.listTasks.mockResolvedValue({ tasks: [{ ...TASKS[0], source_room_id: null, source_room_name: null }] });
    renderPage();
    await screen.findByText('ビルドしてよいか');
    expect(screen.queryByRole('button', { name: /元の会話/ })).toBeNull();
  });

  it('絞り: 「済み」で status=done を読み直す。部屋で絞ると見出しはその部屋だけ', async () => {
    renderPage();
    await screen.findByText('ビルドしてよいか');
    fireEvent.click(screen.getByRole('button', { name: '済み' }));
    await waitFor(() => expect(api.listTasks).toHaveBeenLastCalledWith({ status: 'done' }));
    fireEvent.click(screen.getByRole('button', { name: '残り' }));
    await screen.findByText('ビルドしてよいか');
    fireEvent.change(screen.getByLabelText('部屋'), { target: { value: 'r2' } });
    expect(screen.getAllByRole('region').map((g) => g.getAttribute('aria-label'))).toEqual(['業務']);
  });

  it('★ 印刷は、いま画面で絞っているものをそのまま (window.print)', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    renderPage();
    await screen.findByText('ビルドしてよいか');
    fireEvent.click(screen.getByRole('button', { name: /印刷/ }));
    expect(print).toHaveBeenCalled();
  });

  it('手で足せる (題と区分)', async () => {
    renderPage();
    await screen.findByText('ビルドしてよいか');
    fireEvent.click(screen.getByRole('button', { name: /足す/ }));
    fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: '見積りを出す' } });
    fireEvent.change(screen.getByLabelText('区分'), { target: { value: 'decide' } });
    fireEvent.click(screen.getByRole('button', { name: '追加' }));
    await waitFor(() => expect(api.addTask).toHaveBeenCalledWith({ title: '見積りを出す', section: 'decide', room_id: null }));
  });

  it('★ タスク 32 読み直すボタン: 今の絞り (状態) のまま引き直し、引いている間も一覧は消さない', async () => {
    renderPage();
    await screen.findByText('ビルドしてよいか');
    fireEvent.click(screen.getByRole('button', { name: '済み' }));
    await waitFor(() => expect(api.listTasks).toHaveBeenLastCalledWith({ status: 'done' }));
    let release: (v: { tasks: Task[] }) => void = () => {};
    api.listTasks.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    const n = api.listTasks.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '読み直す' }));
    expect(api.listTasks).toHaveBeenCalledTimes(n + 1);
    expect(api.listTasks).toHaveBeenLastCalledWith({ status: 'done' });
    expect(screen.queryByText('読み込み中...')).toBeNull();
    expect(screen.getByText('ビルドしてよいか')).toBeTruthy();
    expect((screen.getByRole('button', { name: '読み直す' }) as HTMLButtonElement).disabled).toBe(true);
    release({ tasks: [{ ...TASKS[0], title: 'AI が足した' }] });
    await screen.findByText('AI が足した');
    expect((screen.getByRole('button', { name: '読み直す' }) as HTMLButtonElement).disabled).toBe(false);
  });

  describe('★ タスク 33 期限 (docs/16 §5・§8-6)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 10, 30, 10, 0));   // 今日 = 2026-11-30 (端末の暦)
      api.listTasks.mockResolvedValue({ tasks: [
        { ...TASKS[0], due_date: '2026-11-29' },
        { ...TASKS[1], due_date: '2026-11-30' },
        { ...TASKS[2], due_date: '2026-12-05' },
        { ...TASKS[3], due_date: '2026-11-01', status: 'done' },
      ] });
    });
    afterEach(() => vi.useRealTimers());

    const row = (title: string) => screen.getByText(title).closest('.task-item') as HTMLElement;

    it('題の後ろに「〆月/日」。期限切れ・今日までは字で出す (印刷で色が落ちても読める)。済みには出さない', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      expect(within(row('ビルドしてよいか')).getByText('〆11/29')).toBeTruthy();
      expect(within(row('ビルドしてよいか')).getByText('期限切れ').className).toContain('overdue');
      expect(within(row('タスクを登録')).getByText('今日まで').className).toContain('today');
      expect(within(row('返事を待つ')).getByText('〆12/5')).toBeTruthy();
      expect(within(row('返事を待つ')).queryByText(/期限切れ|今日まで/)).toBeNull();
      expect(within(row('個人のこと')).getByText('〆11/1')).toBeTruthy();
      expect(within(row('個人のこと')).queryByText('期限切れ')).toBeNull();
    });

    it('見出しの数字の横に、期限切れの件数を赤で', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      expect(screen.getByLabelText('期限切れ 1 件').textContent).toBe('1');
    });

    it('期限切れが無ければ赤い数字は出さない', async () => {
      api.listTasks.mockResolvedValue({ tasks: [{ ...TASKS[0], due_date: '2026-12-01' }] });
      renderPage();
      await screen.findByText('ビルドしてよいか');
      expect(screen.queryByLabelText(/期限切れ \d+ 件/)).toBeNull();
    });

    it('★ 並びは本体が返した順のまま (期限で並べ替えない)', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      const nos = Array.from(document.querySelectorAll('.task-no')).map((e) => e.textContent);
      expect(nos).toEqual(['1', '5', '3', '12']);
    });

    it('★ 各行の「直す」で題・ひとこと・区分・期限を変える。「直す」は印刷に出さない', async () => {
      api.updateTask.mockImplementationOnce((async (id: string, f: Partial<Task>) => ({ task: { ...TASKS[0], ...f, id } })) as never);
      renderPage();
      await screen.findByText('ビルドしてよいか');
      const edit = within(row('ビルドしてよいか')).getByRole('button', { name: '直す' });
      expect(edit.className).toContain('no-print');
      fireEvent.click(edit);
      const form = within(screen.getByRole('form', { name: '直す' }));
      expect((form.getByLabelText('期限') as HTMLInputElement).value).toBe('2026-11-29');
      fireEvent.change(form.getByLabelText('題'), { target: { value: 'ビルドの可否' } });
      fireEvent.change(form.getByLabelText('ひとこと'), { target: { value: '' } });
      fireEvent.change(form.getByLabelText('区分'), { target: { value: 'waiting' } });
      fireEvent.change(form.getByLabelText('期限'), { target: { value: '2026-12-10' } });
      fireEvent.click(form.getByRole('button', { name: '保存' }));
      await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('t1', { title: 'ビルドの可否', note: null, section: 'waiting', due_date: '2026-12-10' }));
      expect(await screen.findByText('〆12/10')).toBeTruthy();
      expect(screen.queryByRole('form', { name: '直す' })).toBeNull();
    });

    it('期限は空にできる (「期限なし」→ null で送る)', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(within(row('ビルドしてよいか')).getByRole('button', { name: '直す' }));
      const form = within(screen.getByRole('form', { name: '直す' }));
      fireEvent.click(form.getByRole('button', { name: '期限なし' }));
      expect((form.getByLabelText('期限') as HTMLInputElement).value).toBe('');
      fireEvent.click(form.getByRole('button', { name: '保存' }));
      await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('t1', expect.objectContaining({ due_date: null })));
    });

    it('題を空にしては保存しない。「やめる」で何も送らずに戻る', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(within(row('ビルドしてよいか')).getByRole('button', { name: '直す' }));
      const form = within(screen.getByRole('form', { name: '直す' }));
      fireEvent.change(form.getByLabelText('題'), { target: { value: '  ' } });
      expect((form.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(form.getByRole('button', { name: 'やめる' }));
      expect(screen.queryByRole('form', { name: '直す' })).toBeNull();
      expect(api.updateTask).not.toHaveBeenCalled();
      expect(screen.getByText('ビルドしてよいか')).toBeTruthy();
    });
  });

  it('0 件なら「残っているタスクはありません」', async () => {
    api.listTasks.mockResolvedValue({ tasks: [] });
    renderPage();
    expect(await screen.findByText('残っているタスクはありません')).toBeTruthy();
  });
  /** docs/16 §8-7 (11-28): 保留は区分の 5 つ目。部屋の最後・題名だけ薄く・「保留 11/28〜」・残りの数に入れない */
  describe('保留 (区分 held)', () => {
    const HELD: Task = { ...base, id: 'th', number: 11, title: '班の作り方', section: 'held', room_id: 'r1', room_name: '開発', held_at: '2026-11-28T00:10:00Z' } as Task;

    it('★★ 部屋の中のいちばん最後に「保留」の見出しで並び、題の後ろに「保留 11/28〜」', async () => {
      api.listTasks.mockResolvedValue({ tasks: [...TASKS.slice(0, 2), HELD, ...TASKS.slice(2)] });
      renderPage();
      await screen.findByText('班の作り方');
      const dev = screen.getByRole('region', { name: '開発' });
      const labels = Array.from(dev.querySelectorAll('.task-section-label')).map((e) => e.textContent);
      expect(labels).toEqual(['決める', '手を動かす', '保留']);
      expect(within(dev).getByText('保留 11/28〜')).toBeTruthy();
    });

    it('★★ 見出しの残りの数に入れない (時間稼ぎが効くように)。隠しはしない', async () => {
      api.listTasks.mockResolvedValue({ tasks: [...TASKS, HELD] });
      renderPage();
      await screen.findByText('班の作り方');
      expect(document.querySelector('.task-count')?.textContent).toBe('4');
    });

    it('★ 題名だけ薄くする印 (held)。済みの取り消し線とは別', async () => {
      api.listTasks.mockResolvedValue({ tasks: [HELD] });
      renderPage();
      await screen.findByText('班の作り方');
      const item = document.querySelector('.task-item');
      expect(item?.classList.contains('held')).toBe(true);
      expect(item?.classList.contains('done')).toBe(false);
    });

    it('★ 「直す」の区分に「保留」がある。選んで保存すると section: held を送る', async () => {
      renderPage();
      await screen.findByText('個人のこと');
      fireEvent.click(screen.getAllByRole('button', { name: '直す' })[3]);
      const form = screen.getByRole('form', { name: '直す' });
      const select = within(form).getByLabelText('区分');
      expect(Array.from((select as HTMLSelectElement).options).map((o) => o.textContent)).toContain('保留');
      fireEvent.change(select, { target: { value: 'held' } });
      fireEvent.click(within(form).getByRole('button', { name: '保存' }));
      await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('t4', expect.objectContaining({ section: 'held' })));
    });
  });

  /** 11-28 利用者の案: 何回も見ていると説明は知っているので、題名の一覧を多く見たい。説明をたためる */
  describe('説明をたたむ', () => {
    beforeEach(() => { try { localStorage.removeItem('taskNotesFolded'); } catch { /* */ } });

    it('★ 最初は今どおり説明が出ている', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      expect(screen.getByText('よければ一言')).toBeTruthy();
      expect(screen.getByRole('button', { name: '説明をたたむ' })).toBeTruthy();
    });

    it('★★ 「説明をたたむ」で全部の説明が消え、題名・期限の印・「AI: 済んだようです」は残る。押し直すと全部出る', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getByRole('button', { name: '説明をたたむ' }));
      expect(screen.queryByText('よければ一言')).toBeNull();
      expect(screen.queryByRole('button', { name: /元の会話/ })).toBeNull();
      expect(screen.getByText('ビルドしてよいか')).toBeTruthy();
      expect(screen.getByRole('button', { name: /済んだようです/ })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '説明を出す' }));
      expect(screen.getByText('よければ一言')).toBeTruthy();
    });

    it('★ たたんでいるとき、説明のあるタスクには印。題名を押すとその 1 件だけ開き、もう一度で閉じる', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getByRole('button', { name: '説明をたたむ' }));
      const toggles = screen.getAllByRole('button', { name: /説明を開く/ });
      expect(toggles).toHaveLength(1); // 説明 (または元の会話) があるのは t1 だけ
      fireEvent.click(toggles[0]);
      expect(screen.getByText('よければ一言')).toBeTruthy();
      expect(screen.getByRole('button', { name: /元の会話/ })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /説明を閉じる/ }));
      expect(screen.queryByText('よければ一言')).toBeNull();
    });

    it('★ 選んだ方はその端末で覚えておく (開き直してもたたんだまま)', async () => {
      const first = renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getByRole('button', { name: '説明をたたむ' }));
      first.unmount();
      renderPage();
      await screen.findByText('ビルドしてよいか');
      expect(screen.queryByText('よければ一言')).toBeNull();
      expect(screen.getByRole('button', { name: '説明を出す' })).toBeTruthy();
    });

    it('覚えておく場所が使えなくても画面は出る (開いた状態)', async () => {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
      renderPage();
      await screen.findByText('ビルドしてよいか');
      expect(screen.getByText('よければ一言')).toBeTruthy();
    });
  });

  /** docs/16 §5.1 マルチトークの右の帯に置くとき */
  describe('★ 部屋 (11-28 採用者の知らせ: 部屋を選んで足しても「部屋なし」に入った)', () => {
    const row = (title: string) => screen.getByText(title).closest('.task-item') as HTMLElement;
    const addOne = async (title: string) => {
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: title } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
    };

    it('★★ 部屋を絞っているときに足したら、その部屋に入れる (足す先も見せる)', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.change(screen.getByLabelText('部屋'), { target: { value: 'r2' } });
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      expect((screen.getByLabelText('足す先の部屋') as HTMLSelectElement).selectedOptions[0].textContent).toBe('業務');   // 足す先を見せる (12-05 から選びで)
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: '検査の段取り' } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      await waitFor(() => expect(api.addTask).toHaveBeenCalledWith({ title: '検査の段取り', section: 'do', room_id: 'r2' }));
    });

    it('「部屋なし」に絞っているとき・全部のときは部屋なしで足す', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.change(screen.getByLabelText('部屋'), { target: { value: '__none__' } });
      await addOne('A');
      await waitFor(() => expect(api.addTask).toHaveBeenLastCalledWith({ title: 'A', section: 'do', room_id: null }));
    });

    it('★★ 「直す」で部屋を変えられる。選べるのは自分が入っている部屋 (1 対 1 は相手の名前) と部屋なし', async () => {
      api.updateTask.mockImplementationOnce((async (id: string, f: Partial<Task>) => ({ task: { ...TASKS[2], ...f, id, room_name: '検査' } })) as never);
      renderPage();
      await screen.findByText('返事を待つ');
      fireEvent.click(within(row('返事を待つ')).getByRole('button', { name: '直す' }));
      const form = within(screen.getByRole('form', { name: '直す' }));
      const sel = await form.findByLabelText('部屋') as HTMLSelectElement;
      await waitFor(() => expect(Array.from(sel.options).map((o) => o.textContent)).toEqual(['部屋なし', '開発', '業務', '検査', '田中']));
      expect(sel.value).toBe('r2');
      fireEvent.change(sel, { target: { value: 'r3' } });
      fireEvent.click(form.getByRole('button', { name: '保存' }));
      await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('t3', { title: '返事を待つ', note: null, section: 'waiting', due_date: null, room_id: 'r3' }));
      expect(await screen.findByRole('region', { name: '検査' })).toBeTruthy();
    });

    it('部屋を変えなければ room_id は送らない', async () => {
      renderPage();
      await screen.findByText('返事を待つ');
      fireEvent.click(within(row('返事を待つ')).getByRole('button', { name: '直す' }));
      const form = within(screen.getByRole('form', { name: '直す' }));
      fireEvent.click(form.getByRole('button', { name: '保存' }));
      await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('t3', { title: '返事を待つ', note: null, section: 'waiting', due_date: null }));
    });

    it('★ 改善ループ 138: 元の会話つきのタスクの部屋を変えても、つなぎは残す (source_message_ids を送らない)', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(within(row('ビルドしてよいか')).getByRole('button', { name: '直す' }));
      const form = within(screen.getByRole('form', { name: '直す' }));
      const sel = await form.findByLabelText('部屋') as HTMLSelectElement;
      await waitFor(() => expect(sel.options.length).toBeGreaterThan(1));
      fireEvent.change(sel, { target: { value: '' } });
      fireEvent.click(form.getByRole('button', { name: '保存' }));
      await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('t1', { title: 'ビルドしてよいか', note: 'よければ一言', section: 'decide', due_date: null, room_id: null }));
    });

    it('★★ 改善ループ 138: 「元の会話」は元の投稿のある部屋へ飛ぶ (タスクの部屋と違っても・部屋なしでも)', async () => {
      api.listTasks.mockResolvedValue({ tasks: [
        { ...TASKS[0], room_id: 'r1', source_room_id: 'r5', source_room_name: '業務メモ' },
        { ...TASKS[3], id: 't9', title: '部屋なしの元つき', source_message_ids: ['m9'], source_room_id: 'r2', source_room_name: '業務' },
      ] });
      renderPage();
      await screen.findByText('ビルドしてよいか');
      const buttons = screen.getAllByRole('button', { name: /元の会話/ });
      expect(buttons).toHaveLength(2);
      fireEvent.click(buttons[0]);
      expect(navigate).toHaveBeenLastCalledWith('/rooms/r5?msg=m1');
      fireEvent.click(buttons[1]);
      expect(navigate).toHaveBeenLastCalledWith('/rooms/r2?msg=m9');
    });

    it('★ 改善ループ 138: 絞っている部屋のタスクが表示から消えても (保留へ切り替え)、絞りに残り、足す先もその部屋', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.change(screen.getByLabelText('部屋'), { target: { value: 'r2' } });
      api.listTasks.mockResolvedValue({ tasks: [] });
      fireEvent.click(screen.getByRole('button', { name: '保留', exact: true } as never));
      await screen.findByText('タスクはありません');
      const filter = screen.getByLabelText('部屋') as HTMLSelectElement;
      expect(filter.value).toBe('r2');
      expect(filter.selectedOptions[0].textContent).toBe('業務');
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      expect((screen.getByLabelText('足す先の部屋') as HTMLSelectElement).selectedOptions[0].textContent).toBe('業務');   // 足す先を見せる (12-05 から選びで)
    });

    it('一覧に無い部屋 (抜けた部屋など) にあるタスクでも、今の部屋を選択肢に残す', async () => {
      api.listTasks.mockResolvedValue({ tasks: [{ ...TASKS[2], room_id: 'r9', room_name: '昔の部屋' }] });
      renderPage();
      await screen.findByText('返事を待つ');
      fireEvent.click(within(row('返事を待つ')).getByRole('button', { name: '直す' }));
      const sel = await within(screen.getByRole('form', { name: '直す' })).findByLabelText('部屋') as HTMLSelectElement;
      await waitFor(() => expect(Array.from(sel.options).map((o) => o.textContent)).toContain('昔の部屋'));
      expect(sel.value).toBe('r9');
    });
  });

  it('★ 改善ループ 138: 済みにした保留のタスクには「保留 〜」の印を出さない', async () => {
    api.listTasks.mockResolvedValue({ tasks: [{ ...TASKS[1], section: 'held', held_at: '2026-11-28T00:00:00Z', status: 'done' }] });
    renderPage();
    await screen.findByText('タスクを登録');
    expect(document.querySelector('.task-held')).toBeNull();
  });

  describe('帯の中 (embedded)', () => {
    const onOpenSource = vi.fn();
    const renderEmbedded = () => render(<MemoryRouter><TaskPage embedded onOpenSource={onOpenSource} /></MemoryRouter>);
    beforeEach(() => onOpenSource.mockClear());

    it('★ 「戻る」と「印刷」は出さない。読み直すは出す', async () => {
      renderEmbedded();
      await screen.findByText('ビルドしてよいか');
      expect(screen.queryByRole('button', { name: '戻る' })).toBeNull();
      expect(screen.queryByRole('button', { name: /印刷/ })).toBeNull();
      expect(screen.getByRole('button', { name: '読み直す' })).toBeTruthy();
    });

    it('★★ 「元の会話」は画面を移らず、部屋と発言を渡す (マルチトークがパネルで開く)', async () => {
      renderEmbedded();
      fireEvent.click(await screen.findByRole('button', { name: /元の会話/ }));
      expect(onOpenSource).toHaveBeenCalledWith({ id: 'r1', name: '開発', msgId: 'm1' });
      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe('共有 (docs/16 §7.1、11-30)', () => {
    const SHARED_TASKS: Task[] = [
      { ...base, id: 's1', number: 40, title: '請求を出す', section: 'do', room_id: 'r2', room_name: '業務', owner_id: 'u2', owner_name: '田中', shared: true },
      { ...base, id: 's2', number: 41, title: '発注した', section: 'do', room_id: 'r2', room_name: '業務', owner_id: 'u2', owner_name: '田中', shared: true,
        status: 'done', done_at: new Date(2026, 10, 29, 9, 0).toISOString() },
    ];
    const row = (title: string) => screen.getByText(title).closest('.task-item') as HTMLElement;

    it('他人の共有は自分の一覧の下に「共有されたもの」として、持ち主の名前と 済み / まだ つきで出る (□ は無い・印刷しない)', async () => {
      api.listSharedTasks.mockResolvedValue({ tasks: SHARED_TASKS });
      renderPage();
      await screen.findByText('請求を出す');
      const block = document.querySelector('.task-shared-block') as HTMLElement;
      expect(block.classList.contains('no-print')).toBe(true);
      expect(within(block).getByText('共有されたもの')).toBeTruthy();
      expect(within(row('請求を出す')).getByText('田中')).toBeTruthy();
      expect(within(row('請求を出す')).getByText('まだ')).toBeTruthy();
      expect(within(row('発注した')).getByText('済み')).toBeTruthy();
      expect(within(row('発注した')).getByText('11/29 済')).toBeTruthy();
      expect(row('請求を出す').querySelector('input[type=checkbox]')).toBeNull();
      expect(within(row('請求を出す')).queryByRole('button', { name: '直す' })).toBeNull();
      // 自分の一覧の数は変わらない (共有されたものを数えない)
      expect(screen.getAllByRole('region').map((g) => g.getAttribute('aria-label'))).toEqual(['開発', '業務', '部屋なし', '共有: 業務']);
    });

    it('絞りの「共有」では共有されたものだけを出し、印刷にも出る。足すは出さない', async () => {
      api.listSharedTasks.mockResolvedValue({ tasks: SHARED_TASKS });
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getByRole('button', { name: '共有' }));
      await waitFor(() => expect(screen.queryByText('ビルドしてよいか')).toBeNull());
      expect(screen.getByText('請求を出す')).toBeTruthy();
      expect(document.querySelector('.task-shared-block')).toBeNull();
      expect(row('請求を出す').closest('.no-print')).toBeNull();
      expect(screen.queryByRole('button', { name: /足す/ })).toBeNull();
      // 本体へは status=shared を送らない
      expect(api.listTasks).toHaveBeenLastCalledWith({});
    });

    it('自分の共有しているタスクに「共有」の印', async () => {
      api.listTasks.mockResolvedValue({ tasks: [{ ...TASKS[0], shared: true }, TASKS[2]] });
      renderPage();
      await screen.findByText('ビルドしてよいか');
      expect(within(row('ビルドしてよいか')).getByText('共有')).toBeTruthy();
      expect(within(row('返事を待つ')).queryByText('共有')).toBeNull();
    });

    it('「直す」で共有を付ける。部屋なしでは付けられない', async () => {
      api.updateTask.mockResolvedValue({ task: { ...TASKS[0], shared: true } });
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(within(row('ビルドしてよいか')).getByRole('button', { name: '直す' }));
      const form = within(screen.getByRole('form', { name: '直す' }));
      const share = form.getByLabelText(/部屋の人に共有する/) as HTMLInputElement;
      expect(share.disabled).toBe(false);
      fireEvent.click(share);
      fireEvent.click(form.getByRole('button', { name: '保存' }));
      await waitFor(() => expect(api.updateTask).toHaveBeenCalledWith('t1', expect.objectContaining({ shared: true })));

      fireEvent.click(within(row('個人のこと')).getByRole('button', { name: '直す' }));
      const form2 = within(screen.getByRole('form', { name: '直す' }));
      expect((form2.getByLabelText(/部屋の人に共有する/) as HTMLInputElement).disabled).toBe(true);
    });

    it('共有を変えていなければ shared を送らない', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(within(row('ビルドしてよいか')).getByRole('button', { name: '直す' }));
      fireEvent.click(within(screen.getByRole('form', { name: '直す' })).getByRole('button', { name: '保存' }));
      await waitFor(() => expect(api.updateTask).toHaveBeenCalled());
      expect((api.updateTask.mock.calls[0] as unknown[])[1]).not.toHaveProperty('shared');
    });

    it('共有の口が無い前の本体でも、自分の一覧は出る', async () => {
      api.listSharedTasks.mockRejectedValue(new Error('404'));
      renderPage();
      expect(await screen.findByText('ビルドしてよいか')).toBeTruthy();
      expect(document.querySelector('.task-error')).toBeNull();
    });
  });

  describe('足すときに期限とメモも (12-05 小野さん判断「案のまま」、docs/16 §5)', () => {
    const openAdd = async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
    };

    it('ふだんは今までどおり 1 行 (題と区分だけ)。「くわしく」を押すまで、ひとことと期限の欄は出ない', async () => {
      await openAdd();
      expect(screen.queryByPlaceholderText('ひとこと (メモ)')).toBeNull();
      expect(screen.queryByLabelText('期限')).toBeNull();
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: 'ふつうに足す' } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      await waitFor(() => expect(api.addTask).toHaveBeenCalledWith({ title: 'ふつうに足す', section: 'do', room_id: null }));
    });

    it('★ 「くわしく」を開いて、ひとことと期限を入れて足せる (足してから「直す」を開く 2 手だった)', async () => {
      await openAdd();
      fireEvent.click(screen.getByRole('button', { name: 'くわしく' }));
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: '見積もりを送る' } });
      fireEvent.change(screen.getByPlaceholderText('ひとこと (メモ)'), { target: { value: 'A 社あて' } });
      fireEvent.change(screen.getByLabelText('期限'), { target: { value: '2026-12-08' } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      await waitFor(() => expect(api.addTask).toHaveBeenCalledWith({ title: '見積もりを送る', section: 'do', room_id: null, note: 'A 社あて', due_date: '2026-12-08' }));
    });

    it('★ 足したあと・やめたあとは、欄を空に戻す (次に足すとき、前の期限とメモが残らない)', async () => {
      await openAdd();
      fireEvent.click(screen.getByRole('button', { name: 'くわしく' }));
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: '1 つ目' } });
      fireEvent.change(screen.getByPlaceholderText('ひとこと (メモ)'), { target: { value: 'メモ' } });
      fireEvent.change(screen.getByLabelText('期限'), { target: { value: '2026-12-08' } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      await waitFor(() => expect(screen.queryByPlaceholderText('やること')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      expect(screen.queryByPlaceholderText('ひとこと (メモ)')).toBeNull();
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: '2 つ目' } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      await waitFor(() => expect(api.addTask).toHaveBeenLastCalledWith({ title: '2 つ目', section: 'do', room_id: null }));
    });
  });

  describe('消す (12-05 小野さん判断、docs/16 §4.1)', () => {
    const answer = async (ok: boolean) => {
      const { useConfirmStore } = await import('../../src/stores/confirmStore');
      await waitFor(() => expect(useConfirmStore.getState().state).not.toBeNull());
      expect(useConfirmStore.getState().state!.body).toContain('ビルドしてよいか');
      useConfirmStore.getState()._resolve(ok);
    };
    const openEdit = async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getAllByRole('button', { name: '直す' })[0]);
    };
    beforeEach(() => api.deleteTask.mockClear());

    it('★ 「直す」の中の「消す」→ 確かめに「消す」と答えると、本体から消して一覧からも外す', async () => {
      await openEdit();
      fireEvent.click(screen.getByRole('button', { name: '消す' }));
      await answer(true);
      await waitFor(() => expect(api.deleteTask).toHaveBeenCalledWith('t1'));
      await waitFor(() => expect(screen.queryByText('ビルドしてよいか')).toBeNull());
      expect(screen.getByText('タスクを登録')).toBeTruthy();
    });

    it('★ 確かめで「やめる」なら、何も送らない', async () => {
      await openEdit();
      fireEvent.click(screen.getByRole('button', { name: '消す' }));
      await answer(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(api.deleteTask).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue('ビルドしてよいか')).toBeTruthy();
    });

    it('消せなかったら、理由を出して一覧はそのまま', async () => {
      api.deleteTask.mockRejectedValueOnce(new Error('消せませんでした'));
      await openEdit();
      fireEvent.click(screen.getByRole('button', { name: '消す' }));
      await answer(true);
      expect(await screen.findByText('消せませんでした')).toBeTruthy();
      expect(screen.getByDisplayValue('ビルドしてよいか')).toBeTruthy();
    });
  });

  describe('開いたままの一覧を新しくする (改善ループ 151、docs/16 §5.2)', () => {
    const show = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    afterEach(() => { show('visible'); vi.useRealTimers(); });

    it('★ 画面が表に戻ったら引き直す (AI や他の人が足したものが、開き直さなくても出る)', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      const before = api.listTasks.mock.calls.length;
      show('hidden');
      expect(api.listTasks.mock.calls.length).toBe(before);
      show('visible');
      await waitFor(() => expect(api.listTasks.mock.calls.length).toBe(before + 1));
    });

    it('★ 部屋のアプリとして開いているときは、見えている間 30 秒ごとに引き直す (会話の下でいつも見えているので)', async () => {
      vi.useRealTimers(); vi.useFakeTimers({ shouldAdvanceTime: true });   // 間隔のタイマーは開いたときに仕掛けるので、開く前から偽の時計にする
      render(<MemoryRouter initialEntries={['/tasks?room=r1']}><TaskPage /></MemoryRouter>);
      await screen.findByText('ビルドしてよいか');
      const before = api.listTasks.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(api.listTasks.mock.calls.length).toBe(before + 1);
      show('hidden');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.listTasks.mock.calls.length).toBe(before + 1);   // 裏に回っている間は引かない
    });

    it('★ 改善ループ 154: 30 秒ごとの引き直しで残りの数が変わったら、メニューの数にも知らせる (AI が足した分。「読み直す」の道しか確かめていなかった)', async () => {
      const { TASKS_CHANGED } = await import('../../src/hooks/useLocalToday');
      const heard = vi.fn();
      window.addEventListener(TASKS_CHANGED, heard);
      try {
        vi.useRealTimers(); vi.useFakeTimers({ shouldAdvanceTime: true });
        render(<MemoryRouter initialEntries={['/tasks?room=r1']}><TaskPage /></MemoryRouter>);
        await screen.findByText('ビルドしてよいか');
        api.listTasks.mockResolvedValue({ tasks: [...TASKS, { ...base, id: 't8', number: 8, title: 'AI が足した', section: 'do', room_id: 'r1', room_name: '開発' }] });
        await vi.advanceTimersByTimeAsync(30_000);
        await screen.findByText('AI が足した');
        await waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
      } finally {
        window.removeEventListener(TASKS_CHANGED, heard);
      }
    });

    it('ふつうのタスクの画面は、時間では引き直さない (今までどおり)', async () => {
      vi.useRealTimers(); vi.useFakeTimers({ shouldAdvanceTime: true });   // 開く前から偽の時計に (開いたあとに替えると、仕掛けた間隔が鳴らず、壊しても通る)
      renderPage();
      await screen.findByText('ビルドしてよいか');
      const before = api.listTasks.mock.calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(api.listTasks.mock.calls.length).toBe(before);
    });

    it('★ 改善ループ 152: 引き直しの最中に □ を押しても、押す前の答えで済みが元に戻らない', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      let late: (v: { tasks: Task[] }) => void = () => {};
      api.listTasks.mockImplementationOnce(() => new Promise((r) => { late = r; }));   // 静かな引き直しの答えは遅れる
      show('hidden'); show('visible');
      const box = within(screen.getByText('ビルドしてよいか').closest('.task-item') as HTMLElement).getByRole('checkbox') as HTMLInputElement;
      fireEvent.click(box);
      await waitFor(() => expect(api.updateTask).toHaveBeenCalled());
      late({ tasks: TASKS });                                                          // 押す前の中身 (まだ済みでない) が後から届く
      await new Promise((r) => setTimeout(r, 20));
      expect((within(screen.getByText('ビルドしてよいか').closest('.task-item') as HTMLElement).getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    });

    it('★ 「直す」を開いている間は引き直さない (打っている途中の中身を消さない)', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getAllByRole('button', { name: '直す' })[0]);
      const before = api.listTasks.mock.calls.length;
      show('hidden'); show('visible');
      await new Promise((r) => setTimeout(r, 20));
      expect(api.listTasks.mock.calls.length).toBe(before);
    });
  });

  describe('共有されたものの期限の印 (改善ループ 151)', () => {
    it('★ 共有されたものにも「今日まで」を出す (期限切れだけ出ていた)', async () => {
      const today = new Date(); const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      api.listSharedTasks.mockResolvedValue({ tasks: [{ ...base, id: 's1', number: 50, title: '共有の用事', section: 'do', room_id: 'r1', room_name: '開発', owner_id: 'u2', owner_name: '田中', due_date: ymd, shared: true }] });
      renderPage();
      const row = (await screen.findByText('共有の用事')).closest('.task-item')!;
      expect(within(row as HTMLElement).getByText('今日まで')).toBeTruthy();
    });
  });

  describe('続けて押したとき (改善ループ 149)', () => {
    it('★ 「追加」を続けて 2 回押しても、足すのは 1 件 (同じタスクが 2 件できていた)', async () => {
      let done: (v: { task: object }) => void = () => {};
      api.addTask.mockImplementationOnce(() => new Promise((r) => { done = r; }));
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: '二度押し' } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      expect(api.addTask).toHaveBeenCalledTimes(1);
      done({ task: {} });
      await waitFor(() => expect(screen.queryByPlaceholderText('やること')).toBeNull());
    });

    it('★ 絞りを続けて押したとき、遅れて届いた前の絞りの答えで上書きしない (「残り」なのに済みの一覧が並んだ)', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      let lateDone: (v: { tasks: Task[] }) => void = () => {};
      api.listTasks.mockImplementationOnce(() => new Promise((r) => { lateDone = r; }));   // 「済み」の答えは遅れる
      fireEvent.click(screen.getByRole('button', { name: '済み' }));
      fireEvent.click(screen.getByRole('button', { name: '残り' }));                       // 「残り」は先に届く
      await screen.findByText('ビルドしてよいか');
      lateDone({ tasks: [{ ...base, id: 'old', number: 99, title: '済んだ古いもの', section: 'do', room_id: null, room_name: null, status: 'done' }] });
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByText('済んだ古いもの')).toBeNull();
      expect(screen.getByText('ビルドしてよいか')).toBeTruthy();
    });
  });

  describe('お客様・読み込みの失敗 (改善ループ 153)', () => {
    it('★ お客様 (guest) には案内 1 枚だけ。一覧を引きに行かず、足す欄も出さない', async () => {
      const { useAuthStore } = await import('../../src/stores/authStore');
      useAuthStore.setState({ user: { id: 'g1', role: 'guest', display_name: '客' } } as never);
      try {
        api.listTasks.mockClear();
        renderPage();
        expect(screen.getByText('タスクは社員用の機能です。')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /足す/ })).toBeNull();
        await new Promise((r) => setTimeout(r, 20));
        expect(api.listTasks).not.toHaveBeenCalled();
      } finally {
        useAuthStore.setState({ user: null } as never);
      }
    });

    it('★ 読み込みに失敗したら理由だけを出し、「残っているタスクはありません」は出さない', async () => {
      api.listTasks.mockReset().mockRejectedValue(new Error('サーバーにつながりにくくなっています'));
      renderPage();
      expect(await screen.findByText('サーバーにつながりにくくなっています')).toBeTruthy();
      expect(screen.queryByText('残っているタスクはありません')).toBeNull();
    });
  });

  describe('昨日の直しの見直し (改善ループ 153)', () => {
    it('★ 絞りが「済み」のまま足したら、残りに戻す (足したものが見えず、欄が閉じるだけだった)', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getByRole('button', { name: '済み' }));
      await waitFor(() => expect(api.listTasks).toHaveBeenLastCalledWith({ status: 'done' }));
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: '新しい用事' } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      await waitFor(() => expect(api.listTasks).toHaveBeenLastCalledWith({}));
      expect(screen.getByRole('button', { name: '残り' }).className).toContain('active');
    });

    it('★ もう入っていない部屋の見出しには「＋」を出さず、足す先にも出さない (部屋の一覧が引けたあと)', async () => {
      api.listTasks.mockResolvedValue({ tasks: [...TASKS, { ...base, id: 't9', number: 9, title: '抜けた部屋の用事', section: 'do', room_id: 'gone', room_name: '昔の部屋' }] });
      renderPage();
      await screen.findByText('抜けた部屋の用事');
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      const sel = screen.getByLabelText('足す先の部屋');
      await waitFor(() => expect(within(sel).getByRole('option', { name: '検査' })).toBeTruthy());
      expect(within(sel).queryByRole('option', { name: '昔の部屋' })).toBeNull();
      expect(screen.queryByRole('button', { name: '昔の部屋 に追加' })).toBeNull();
      expect(screen.getByRole('button', { name: '開発 に追加' })).toBeTruthy();
    });

    it('★ 「読み直す」で残りの数が変わっていたら、メニューの数にも知らせる (AI が足した分が出なかった)', async () => {
      const { TASKS_CHANGED } = await import('../../src/hooks/useLocalToday');
      const heard = vi.fn();
      window.addEventListener(TASKS_CHANGED, heard);
      try {
        renderPage();
        await screen.findByText('ビルドしてよいか');
        api.listTasks.mockResolvedValue({ tasks: [...TASKS, { ...base, id: 't8', number: 8, title: 'AI が足した', section: 'do', room_id: 'r1', room_name: '開発' }] });
        fireEvent.click(screen.getByRole('button', { name: /読み直す/ }));
        await screen.findByText('AI が足した');
        await waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
        // 数が変わらない読み直しでは知らせない
        fireEvent.click(screen.getByRole('button', { name: /読み直す/ }));
        await new Promise((r) => setTimeout(r, 30));
        expect(heard).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener(TASKS_CHANGED, heard);
      }
    });
  });

  describe('今日の直しの見直し (改善ループ 157)', () => {
    it('★ 部屋の一覧の取得に失敗しても、見出しの「＋」は消えず、選んだ足す先も変わらない (空の一覧を「どこにも入っていない」と読んでいた)', async () => {
      api.getRooms.mockRejectedValueOnce(new Error('圏外'));
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getByRole('button', { name: '業務 に追加' }));
      expect(await screen.findByText('圏外')).toBeTruthy();
      expect((screen.getByLabelText('足す先の部屋') as HTMLSelectElement).value).toBe('r2');
      expect(screen.getByRole('button', { name: '開発 に追加' })).toBeTruthy();
    });

    it('★ 部屋で絞ったまま別の部屋に足したら、絞りを足した先に合わせる (足したものが見えなかった)', async () => {
      renderPage();
      await screen.findByText('ビルドしてよいか');
      fireEvent.change(screen.getByLabelText('部屋'), { target: { value: 'r2' } });
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      const sel = screen.getByLabelText('足す先の部屋');
      await waitFor(() => expect(within(sel).getByRole('option', { name: '検査' })).toBeTruthy());
      fireEvent.change(sel, { target: { value: 'r1' } });
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: '開発の用事' } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      await waitFor(() => expect(api.addTask).toHaveBeenCalledWith({ title: '開発の用事', section: 'do', room_id: 'r1' }));
      await waitFor(() => expect((screen.getByLabelText('部屋') as HTMLSelectElement).value).toBe('r1'));
    });
  });

  describe('足す先の部屋を選ぶ (12-05 小野さんのタスク 119、docs/16 §5)', () => {
    const open = async () => { renderPage(); await screen.findByText('ビルドしてよいか'); };
    const typeAndAdd = (title: string) => {
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: title } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
    };

    it('★ 部屋の見出しの「＋」を押すと、その見出しの下に足す欄が開き、その部屋に入る', async () => {
      await open();
      fireEvent.click(screen.getByRole('button', { name: '業務 に追加' }));
      const biz = within(screen.getByRole('region', { name: '業務' }));
      expect(biz.getByPlaceholderText('やること')).toBeTruthy();   // 欄は下ではなく、その見出しの中
      expect((biz.getByLabelText('足す先の部屋') as HTMLSelectElement).value).toBe('r2');
      typeAndAdd('見積もりを送る');
      await waitFor(() => expect(api.addTask).toHaveBeenCalledWith({ title: '見積もりを送る', section: 'do', room_id: 'r2' }));
      await waitFor(() => expect(screen.queryByPlaceholderText('やること')).toBeNull());
    });

    it('「部屋なし」の見出しの「＋」は、部屋なしで足す', async () => {
      await open();
      fireEvent.click(screen.getByRole('button', { name: '部屋なし に追加' }));
      typeAndAdd('自分の用事');
      await waitFor(() => expect(api.addTask).toHaveBeenCalledWith({ title: '自分の用事', section: 'do', room_id: null }));
    });

    it('★ 下の「足す」の欄で、足す先の部屋を選べる。まだタスクの無い部屋 (検査) にも足せる', async () => {
      await open();
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      const sel = screen.getByLabelText('足す先の部屋') as HTMLSelectElement;
      expect(sel.value).toBe('');   // 絞っていなければ、初めは部屋なし (今までどおり)
      await waitFor(() => expect(within(sel).getByRole('option', { name: '検査' })).toBeTruthy());
      expect(within(sel).getByRole('option', { name: '田中' })).toBeTruthy();   // 1 対 1 は相手の名前
      fireEvent.change(sel, { target: { value: 'r3' } });
      typeAndAdd('検査の予約');
      await waitFor(() => expect(api.addTask).toHaveBeenCalledWith({ title: '検査の予約', section: 'do', room_id: 'r3' }));
    });

    it('絞っているときの初めの値はその部屋。選び直して部屋なしにもできる', async () => {
      await open();
      fireEvent.change(screen.getByLabelText('部屋'), { target: { value: 'r2' } });
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      const sel = screen.getByLabelText('足す先の部屋') as HTMLSelectElement;
      expect(sel.value).toBe('r2');
      fireEvent.change(sel, { target: { value: '' } });
      typeAndAdd('部屋なしへ');
      await waitFor(() => expect(api.addTask).toHaveBeenCalledWith({ title: '部屋なしへ', section: 'do', room_id: null }));
    });

    it('★ 見出しの「＋」で開いたあと下の「足す」を押すと、欄は下へ移り、足す先は初めの値に戻る (前の部屋を引きずらない)', async () => {
      await open();
      fireEvent.click(screen.getByRole('button', { name: '業務 に追加' }));
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      expect(within(screen.getByRole('region', { name: '業務' })).queryByPlaceholderText('やること')).toBeNull();
      expect(screen.getAllByPlaceholderText('やること')).toHaveLength(1);
      expect((screen.getByLabelText('足す先の部屋') as HTMLSelectElement).value).toBe('');
      await waitFor(() => expect(within(screen.getByLabelText('足す先の部屋')).getByRole('option', { name: '検査' })).toBeTruthy());
    });

    it('共有されたタスクの見出しには「＋」を出さない (人の一覧には足せない)', async () => {
      api.listSharedTasks.mockResolvedValue({ tasks: [{ ...base, id: 's1', number: 40, title: '人のタスク', section: 'do', room_id: 'r3', room_name: '検査', owner_id: 'u2', shared: true }] });
      await open();
      await screen.findByText('人のタスク');
      expect(screen.queryByRole('button', { name: '検査 に追加' })).toBeNull();
      expect(screen.getByRole('button', { name: '開発 に追加' })).toBeTruthy();
    });

    it('部屋のアプリでは、見出しの「＋」も足す先の選びも出さない (今までどおりその部屋に足す)', async () => {
      render(<MemoryRouter initialEntries={['/tasks?room=r1']}><TaskPage /></MemoryRouter>);
      await screen.findByText('ビルドしてよいか');
      expect(screen.queryByRole('button', { name: '開発 に追加' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      expect(screen.queryByLabelText('足す先の部屋')).toBeNull();
      expect(screen.getByText('# 開発 に足します')).toBeTruthy();
    });
  });

  describe('部屋のアプリとして開く (docs/16 §5.2、2026-12-05)', () => {
    const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><TaskPage /></MemoryRouter>);

    it('★ ?room=<ID> で開くと、最初からその部屋のタスクだけ。「戻る」は出さない', async () => {
      renderAt('/tasks?room=r1');
      await screen.findByText('ビルドしてよいか');
      expect(screen.getAllByRole('region').map((g) => g.getAttribute('aria-label'))).toEqual(['開発']);
      expect(screen.queryByText('返事を待つ')).toBeNull();
      expect(screen.queryByRole('button', { name: '戻る' })).toBeNull();
      expect((screen.getByLabelText('部屋') as HTMLSelectElement).value).toBe('r1');
    });

    it('★ 見出しの数は、その部屋の残りだけを数える', async () => {
      renderAt('/tasks?room=r1');
      await screen.findByText('ビルドしてよいか');
      expect(document.querySelector('.task-count')?.textContent).toBe('2');
    });

    it('★ 足すと、その部屋に入る', async () => {
      renderAt('/tasks?room=r1');
      await screen.findByText('ビルドしてよいか');
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      expect(screen.getByText('# 開発 に足します')).toBeTruthy();
      fireEvent.change(screen.getByPlaceholderText('やること'), { target: { value: '新しい用事' } });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      await waitFor(() => expect(api.addTask).toHaveBeenCalledWith(expect.objectContaining({ title: '新しい用事', room_id: 'r1' })));
    });

    it('★ まだタスクの無い部屋でも、部屋の名前を出して、足す先にできる', async () => {
      renderAt('/tasks?room=r3');
      await waitFor(() => expect(screen.getByRole('option', { name: '検査' })).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: /足す/ }));
      expect(screen.getByText('# 検査 に足します')).toBeTruthy();
    });

    it('★ 上の絞りを「すべて」に戻せば、ほかの部屋のタスクも見える', async () => {
      renderAt('/tasks?room=r1');
      await screen.findByText('ビルドしてよいか');
      fireEvent.change(screen.getByLabelText('部屋'), { target: { value: '' } });
      expect(screen.getByText('返事を待つ')).toBeTruthy();
    });

    it('room が無ければ今までどおり (全部の部屋・「戻る」あり)', async () => {
      renderAt('/tasks');
      await screen.findByText('ビルドしてよいか');
      expect(screen.getAllByRole('region')).toHaveLength(3);
      expect(screen.getByRole('button', { name: '戻る' })).toBeTruthy();
    });

    it('★ 枠の中では、「元の会話」は枠の中でなく外側の画面で開く (枠の中に Tealus がもう 1 つ出ない)', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      const top = Object.getOwnPropertyDescriptor(window, 'top');
      Object.defineProperty(window, 'top', { configurable: true, value: {} });
      try {
        renderAt('/tasks?room=r1');
        fireEvent.click(await screen.findByRole('button', { name: /元の会話/ }));
        expect(open).toHaveBeenCalledWith('/rooms/r1?msg=m1', '_parent');   // いちばん外 (_top) ではない: マルチトークを丸ごと置き換えない (改善ループ 148)
        expect(navigate).not.toHaveBeenCalled();
      } finally {
        if (top) Object.defineProperty(window, 'top', top);
      }
    });
  });
});

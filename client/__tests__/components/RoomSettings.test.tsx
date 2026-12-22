/**
 * RoomSettings component の test (#156)
 *
 * 役割:
 * - 「エージェント設定」section の権限ロジック (DM / グループ + admin / グループ + non-admin)
 * - mount 時に agent-server settings endpoint 3 種 (response_mode / light-prompt / claude-md) を fetch
 * - 応答モード select 変更で patchRoomAgentSettings を呼ぶ (★ 2026-12-03 変えた項目だけ送る。丸ごと上書きで相手の変更を消していた)
 *
 * 既存 section (個人設定 / ルーム設定 (admin) / システム設定 (sysAdmin)) は本 test では touch しない。
 */
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import RoomSettings from '../../src/components/chat/RoomSettings';
import { useRoomStore } from '../../src/stores/roomStore';
import type { Room } from '../../src/types';

vi.mock('../../src/services/api', () => ({
  api: {
    getRoomAgentSettings: vi.fn(() => Promise.resolve({ settings: { response_mode: 'auto', enabled: true } })),
    patchRoomAgentSettings: vi.fn((_r: string, p: Record<string, unknown>) => Promise.resolve({ success: true, settings: { response_mode: 'auto', enabled: true, ...p } })),
    getRoomLightPrompt: vi.fn(() => Promise.resolve({ content: 'light prompt content' })),
    updateRoomLightPrompt: vi.fn(() => Promise.resolve({ success: true })),
    getRoomClaudeMd: vi.fn(() => Promise.resolve({ content: 'claude md content' })),
    updateRoomClaudeMd: vi.fn(() => Promise.resolve({ success: true })),
    updateRoom: vi.fn(() => Promise.resolve()),
    // #463 ルームごとの通知オフ (自分の分だけ)
    setRoomNotification: vi.fn((_roomId: string, muted: boolean) => Promise.resolve({ push_muted: muted })),
    // ★ 2026-09-26 ルームごとの読み上げエンジン・声 (一覧は agent-server の 1 か所から)
    getTtsOptions: vi.fn(() => Promise.resolve({
      global_provider: 'openai',
      room_override_effective: true,
      default_engine: 'openai',
      engines: [
        { id: 'aivis', label: 'Aivis', available: true },
        { id: 'openai', label: 'OpenAI', available: true },
        { id: 'gemini', label: 'Gemini', available: false },
      ],
      voices: {
        aivis: [{ id: 'uuid-el', name: '凛音エル（青年女性）' }],
        openai: [{ id: 'marin', name: 'marin（おすすめ）' }, { id: 'cedar', name: 'cedar（おすすめ）' }],
        gemini: [{ id: 'Kore', name: 'Kore' }],
      },
    })),
    // #418 会話モードの道具の一覧 (docs/08 §12.17)
    getVoiceChatTools: vi.fn(() => Promise.resolve({
      tools: [
        { name: 'get_messages', description: '履歴を引く' },
        { name: 'execute_sql', description: '社内DB' },
        { name: 'send_message', description: '送信' },
        { name: 'write_file', description: 'ファイルを書く' },
      ],
      default_denied: ['delete_room', 'create_room', 'write_file', 'edit_file', 'move_file'],
      protected: ['send_message'],
    })),
  },
}));

const { api } = await import('../../src/services/api');

const baseProps = {
  roomId: 'room-1',
  selectRoom: vi.fn(),
};

describe('RoomSettings — エージェント設定 section (#156)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('権限ロジック', () => {
    it('DM (type=direct) では「エージェント設定」section が表示される', async () => {
      render(<RoomSettings
        {...baseProps}
        currentRoom={{ type: 'direct' } as Room}
        isAdmin={false}
        isSysAdmin={false}
      />);
      expect(await screen.findByText('エージェント設定')).toBeInTheDocument();
    });

    it('グループ + isAdmin では「エージェント設定」section が表示される', async () => {
      render(<RoomSettings
        {...baseProps}
        currentRoom={{ type: 'group' } as Room}
        isAdmin={true}
        isSysAdmin={false}
      />);
      expect(await screen.findByText('エージェント設定')).toBeInTheDocument();
    });

    it('グループ + non-admin では「エージェント設定」section が表示されない', async () => {
      render(<RoomSettings
        {...baseProps}
        currentRoom={{ type: 'group' } as Room}
        isAdmin={false}
        isSysAdmin={false}
      />);
      // 既存 section (個人設定) は出るが、エージェント設定は出ない
      expect(screen.queryByText('エージェント設定')).not.toBeInTheDocument();
    });
  });

  describe('mount 時の初期 load', () => {
    it('canEdit=true の時、3 endpoint を並列で fetch する', async () => {
      render(<RoomSettings
        {...baseProps}
        currentRoom={{ type: 'direct' } as Room}
        isAdmin={false}
        isSysAdmin={false}
      />);
      await waitFor(() => {
        expect(api.getRoomAgentSettings).toHaveBeenCalledWith('room-1');
        expect(api.getRoomLightPrompt).toHaveBeenCalledWith('room-1');
        expect(api.getRoomClaudeMd).toHaveBeenCalledWith('room-1');
      });
    });

    it('canEdit=false の時、agent-server endpoint は fetch しない', async () => {
      render(<RoomSettings
        {...baseProps}
        currentRoom={{ type: 'group' } as Room}
        isAdmin={false}
        isSysAdmin={false}
      />);
      // ちょっと待ってから call されないことを確認
      await new Promise((r) => setTimeout(r, 30));
      expect(api.getRoomAgentSettings).not.toHaveBeenCalled();
      expect(api.getRoomLightPrompt).not.toHaveBeenCalled();
      expect(api.getRoomClaudeMd).not.toHaveBeenCalled();
    });
  });

  describe('応答モードの変更', () => {
    it('select 変更で、変えた項目だけを patchRoomAgentSettings で送る', async () => {
      render(<RoomSettings
        {...baseProps}
        currentRoom={{ type: 'direct' } as Room}
        isAdmin={false}
        isSysAdmin={false}
      />);
      const select = await screen.findByLabelText('応答モード');
      fireEvent.change(select, { target: { value: 'mention' } });
      await waitFor(() => {
        expect(api.patchRoomAgentSettings).toHaveBeenCalledWith('room-1', { response_mode: 'mention' });
      });
    });
  });

  describe('プロンプトの保存', () => {
    it('Light Agent プロンプト textarea を blur すると updateRoomLightPrompt が呼ばれる', async () => {
      render(<RoomSettings
        {...baseProps}
        currentRoom={{ type: 'direct' } as Room}
        isAdmin={false}
        isSysAdmin={false}
      />);
      const textarea = await screen.findByLabelText('Light Agent プロンプト');
      fireEvent.change(textarea, { target: { value: 'new light prompt' } });
      fireEvent.blur(textarea);
      await waitFor(() => {
        expect(api.updateRoomLightPrompt).toHaveBeenCalledWith('room-1', 'new light prompt');
      });
    });

    it('Deep Agent プロンプト textarea を blur すると updateRoomClaudeMd が呼ばれる', async () => {
      render(<RoomSettings
        {...baseProps}
        currentRoom={{ type: 'direct' } as Room}
        isAdmin={false}
        isSysAdmin={false}
      />);
      const textarea = await screen.findByLabelText('Deep Agent プロンプト');
      fireEvent.change(textarea, { target: { value: 'new deep prompt' } });
      fireEvent.blur(textarea);
      await waitFor(() => {
        expect(api.updateRoomClaudeMd).toHaveBeenCalledWith('room-1', 'new deep prompt');
      });
    });
  });
});

/**
 * #418 ★ 会話モードの道具を「既定で全許可 + 外す」にした (docs/08 §12.17)。
 *
 * ★ 旧: カンマ区切りのテキスト入力に**足す道具の名前を書く**。
 *   → 管理者が名前を知る手段が起動ログしか無く、負荷が高かった (利用者指摘)。
 * ★★ 新: **一覧をサーバから取ってきてチェックを外す**。checked = 許可。
 */
describe('RoomSettings — 会話モードの道具 (#418)', () => {
  const voiceRoom = {
    id: 'room-1', name: '営業報告', type: 'group',
    voice_conversation_enabled: true,
  } as unknown as Room;

  beforeEach(() => { vi.clearAllMocks(); });

  it('★ 会話モードが開いているときだけ 一覧を取りに行く', async () => {
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(api.getVoiceChatTools).toHaveBeenCalledWith('room-1'));
  });

  it('★ 開いていないルームでは 取りに行かない (MCP を温めない)', async () => {
    const off = { ...voiceRoom, voice_conversation_enabled: false } as Room;
    render(<RoomSettings {...baseProps} currentRoom={off} isAdmin={true} isSysAdmin={false} />);
    await new Promise((r) => setTimeout(r, 30));
    expect(api.getVoiceChatTools).not.toHaveBeenCalled();
  });

  it('★★ 取得中は そう分かる文言を出す (数十秒かかることがある)', async () => {
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    expect(screen.getByText(/取得しています/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText(/get_messages/)).toBeInTheDocument());
  });

  it('★★ 既定では 消す系だけ外れている (それ以外は許可)', async () => {
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(screen.getByLabelText(/execute_sql/)).toBeInTheDocument());

    expect(screen.getByLabelText(/execute_sql/)).toBeChecked();
    expect(screen.getByLabelText(/get_messages/)).toBeChecked();
    expect(screen.getByLabelText(/write_file/)).not.toBeChecked();   // ★ 消す系は既定で外れる
  });

  it('★★ チェックを外すと 外す道具として保存される', async () => {
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(screen.getByLabelText(/execute_sql/)).toBeInTheDocument());

    fireEvent.click(screen.getByLabelText(/execute_sql/));

    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledWith('room-1', expect.objectContaining({
      voice_conversation_denied_tools: ['execute_sql'],
    })));
  });

  it('★ 保存に失敗したら チェックを元に戻す (リファクタリングループ 25。以前は画面だけ外れたまま残った)', async () => {
    vi.mocked(api.updateRoom).mockRejectedValueOnce(new Error('保存できません'));
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(screen.getByLabelText(/execute_sql/)).toBeInTheDocument());

    fireEvent.click(screen.getByLabelText(/execute_sql/));

    await waitFor(() => expect(screen.getByText(/保存できません/)).toBeInTheDocument());
    expect(screen.getByLabelText(/execute_sql/)).toBeChecked();
    expect(baseProps.selectRoom).not.toHaveBeenCalled();
  });

  it('★★ 消す系にチェックを入れると 戻す道具として保存される', async () => {
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(screen.getByLabelText(/write_file/)).toBeInTheDocument());

    fireEvent.click(screen.getByLabelText(/write_file/));

    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledWith('room-1', expect.objectContaining({
      voice_conversation_tools: ['write_file'],
    })));
  });

  it('★★★ send_message は外せない (昇格に要るため)', async () => {
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(screen.getByLabelText(/send_message/)).toBeInTheDocument());

    expect(screen.getByLabelText(/send_message/)).toBeDisabled();
    expect(screen.getByLabelText(/send_message/)).toBeChecked();
  });

  it('★★ 消す系を戻すときは 何が起きるかを画面に書く', async () => {
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(screen.getByLabelText(/write_file/)).toBeInTheDocument());
    // ★ 「このルームの設定ファイルも書き換えられる」ことを、戻す前に読める場所に置く
    expect(screen.getByText(/設定ファイル/)).toBeInTheDocument();
  });

  it('★ 取得に失敗したら 理由と やり直しを出す', async () => {
    vi.mocked(api.getVoiceChatTools).mockRejectedValueOnce(new Error('繋がりません'));
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);

    await waitFor(() => expect(screen.getByText(/やり直す/)).toBeInTheDocument());
  });
});

/**
 * 2026-09-26 — ★ 読み上げエンジン・声 (ダッシュボードと同じ)。
 *
 * ★★ 直した不具合: 応答モード / 音声モデルを変えると、設定を 3 項目 (response_mode / enabled / tts_model_uuid)
 *   だけで丸ごと上書きしていた → ダッシュボードで選んだ tts_engine / tts_voice (とそれ以外の項目) が消えた。
 *   → 読み込んだ設定を全部持っておき、変えた項目だけ差し替えて保存する。
 */
describe('RoomSettings — 読み上げエンジン・声', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  const dm = { ...baseProps, currentRoom: { type: 'direct' } as Room, isAdmin: false, isSysAdmin: false };

  it('★★ 応答モードを変えても、ダッシュボードで決めたエンジン・声・ほかの項目が消えない', async () => {
    vi.mocked(api.getRoomAgentSettings).mockResolvedValueOnce({
      settings: { response_mode: 'auto', enabled: true, tts_engine: 'gemini', tts_voice: 'Kore', some_future_key: 1 },
    } as never);
    render(<RoomSettings {...dm} />);
    // ★ 読み込みが済んでから変える (済む前だと古い値で保存しうる)
    await waitFor(() => expect(screen.getByLabelText('読み上げエンジン')).toHaveValue('gemini'));
    fireEvent.change(screen.getByLabelText('応答モード'), { target: { value: 'mention' } });
    await waitFor(() => {
      // ★ 送るのは変えた項目だけ。ほかの項目 (エンジン・声・知らない項目) は送らないので、消しようがない (2026-12-03)
      expect(api.patchRoomAgentSettings).toHaveBeenCalledWith('room-1', { response_mode: 'mention' });
    });
  });

  it('★ エンジンの選択肢は API から (鍵が無いエンジンは選べない)', async () => {
    render(<RoomSettings {...dm} />);
    const sel = await screen.findByLabelText('読み上げエンジン');
    await waitFor(() => expect(sel.querySelectorAll('option')).toHaveLength(4));
    expect(sel.querySelector('option[value=""]')?.textContent).toBe('デフォルト（OpenAI）');
    expect((sel.querySelector('option[value="gemini"]') as HTMLOptionElement).disabled).toBe(true);
  });

  it('#485-4 既定の声は「サーバーの設定」と書く (利用者の画面に「環境変数」を出さない)', async () => {
    render(<RoomSettings {...dm} />);
    const voice = await screen.findByLabelText('声');
    await waitFor(() => expect(voice.querySelector('option[value="cedar"]')).not.toBeNull());
    expect(voice.querySelector('option[value=""]')?.textContent).toBe('デフォルト（サーバーの設定）');
    expect(document.body.textContent).not.toContain('環境変数');
  });

  it('★ エンジンを選ぶと tts_engine を保存し、ほかの項目は残す', async () => {
    vi.mocked(api.getRoomAgentSettings).mockResolvedValueOnce({ settings: { response_mode: 'all', enabled: true } } as never);
    render(<RoomSettings {...dm} />);
    await waitFor(() => expect(screen.getByLabelText('応答モード')).toHaveValue('all'));
    const sel = await screen.findByLabelText('読み上げエンジン');
    await waitFor(() => expect(sel.querySelectorAll('option')).toHaveLength(4));
    fireEvent.change(sel, { target: { value: 'aivis' } });
    await waitFor(() => {
      expect(api.patchRoomAgentSettings).toHaveBeenCalledWith('room-1', { tts_engine: 'aivis' });
    });
  });

  it('★ 声の一覧はエンジンに合わせて変わる / OpenAI の声は tts_voice に保存', async () => {
    render(<RoomSettings {...dm} />);
    const voice = await screen.findByLabelText('声');
    await waitFor(() => expect(voice.querySelector('option[value="cedar"]')).not.toBeNull());   // ★ 既定 = OpenAI
    fireEvent.change(voice, { target: { value: 'cedar' } });
    await waitFor(() => {
      expect(api.patchRoomAgentSettings).toHaveBeenCalledWith('room-1', { tts_voice: 'cedar' });
    });
  });

  it('★ Aivis の声は今までどおり tts_model_uuid に保存 (★ 既存のルーム設定を生かす)', async () => {
    vi.mocked(api.getRoomAgentSettings).mockResolvedValueOnce({ settings: { tts_engine: 'aivis' } } as never);
    render(<RoomSettings {...dm} />);
    const voice = await screen.findByLabelText('声');
    await waitFor(() => expect(voice.querySelector('option[value="uuid-el"]')).not.toBeNull());
    fireEvent.change(voice, { target: { value: 'uuid-el' } });
    await waitFor(() => {
      expect(api.patchRoomAgentSettings).toHaveBeenCalledWith('room-1', { tts_model_uuid: 'uuid-el' });
    });
  });

  it('★ 全体がブラウザの声なら「効きません」と出す', async () => {
    vi.mocked(api.getTtsOptions).mockResolvedValueOnce({
      global_provider: 'browser', room_override_effective: false, default_engine: null,
      engines: [], voices: { aivis: [], openai: [], gemini: [] },
    } as never);
    render(<RoomSettings {...dm} />);
    expect(await screen.findByText(/ここでの選択は効きません/)).toBeInTheDocument();
  });
});


describe('RoomSettings — このルームの通知 (#463)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('既定は鳴らす (チェックあり)', () => {
    render(<RoomSettings {...baseProps} isAdmin={false} isSysAdmin={false} currentRoom={{ type: 'group' } as Room} />);
    expect(screen.getByLabelText('このルームの通知')).toBeChecked();
  });

  it('鳴らさないにしているルームではチェックなし', () => {
    render(<RoomSettings {...baseProps} isAdmin={false} isSysAdmin={false} currentRoom={{ type: 'group', push_muted: true } as Room} />);
    expect(screen.getByLabelText('このルームの通知')).not.toBeChecked();
  });

  it('★ 外すと鳴らさないを保存し、もう一度押すと戻す (管理者でなくても自分の分は変えられる)', async () => {
    render(<RoomSettings {...baseProps} isAdmin={false} isSysAdmin={false} currentRoom={{ type: 'group' } as Room} />);
    const box = screen.getByLabelText('このルームの通知');
    fireEvent.click(box);
    await waitFor(() => expect(api.setRoomNotification).toHaveBeenCalledWith('room-1', true));
    await waitFor(() => expect(box).not.toBeChecked());
    await waitFor(() => expect(baseProps.selectRoom).toHaveBeenCalledWith('room-1'));   // ★ 手元のルーム情報も取り直す
    fireEvent.click(box);
    await waitFor(() => expect(api.setRoomNotification).toHaveBeenLastCalledWith('room-1', false));
    await waitFor(() => expect(box).toBeChecked());
  });

  it('保存に失敗したらチェックを元に戻してエラーを出す', async () => {
    vi.mocked(api.setRoomNotification).mockRejectedValueOnce(new Error('network'));
    render(<RoomSettings {...baseProps} isAdmin={false} isSysAdmin={false} currentRoom={{ type: 'group' } as Room} />);
    const box = screen.getByLabelText('このルームの通知');
    fireEvent.click(box);
    expect(await screen.findByText(/通知の設定を保存できませんでした/)).toBeInTheDocument();
    expect(box).toBeChecked();
  });
});

describe('RoomSettings — 機械の投稿の通知 (#463、管理者)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('管理者には出る。既定は「鳴らさない」', () => {
    render(<RoomSettings {...baseProps} isAdmin={true} isSysAdmin={false} currentRoom={{ type: 'group' } as Room} />);
    expect(screen.getByLabelText('機械の投稿の通知')).toHaveValue('off');
  });

  it('管理者でなければ出ない', () => {
    render(<RoomSettings {...baseProps} isAdmin={false} isSysAdmin={false} currentRoom={{ type: 'group' } as Room} />);
    expect(screen.queryByLabelText('機械の投稿の通知')).toBeNull();
  });

  it('★ 「鳴らす」を選ぶとルームに保存し、ルーム情報を取り直す', async () => {
    render(<RoomSettings {...baseProps} isAdmin={true} isSysAdmin={false} currentRoom={{ type: 'group', push_machine_posts: false } as Room} />);
    fireEvent.change(screen.getByLabelText('機械の投稿の通知'), { target: { value: 'on' } });
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledWith('room-1', { push_machine_posts: true }));
    await waitFor(() => expect(baseProps.selectRoom).toHaveBeenCalledWith('room-1'));
    expect(screen.getByLabelText('機械の投稿の通知')).toHaveValue('on');
  });
});

/**
 * #514 「会話で使える道具」(1 ルーム約 36 個) を畳む
 * ★ 一度決めたらめったに触らない設定なので普段は畳む。ただし畳んだ見出しで今の状態が分かるようにする
 */
describe('RoomSettings — 会話で使える道具を畳む (#514)', () => {
  const voiceRoom = {
    id: 'room-1', name: '営業報告', type: 'group',
    voice_conversation_enabled: true,
  } as unknown as Room;
  const toolsBox = () => document.querySelector('details.voice-tools-details') as HTMLDetailsElement | null;

  beforeEach(() => { vi.clearAllMocks(); });

  it('★ 最初は畳んでいる', async () => {
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(toolsBox()).not.toBeNull());
    expect(toolsBox()!.open).toBe(false);
  });

  it('★★ 畳んだ見出しに、使える数と外している道具が出る (一覧のチェックと同じ判定)', async () => {
    // 4 個のうち write_file は既定で外れている → 3 / 4
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(toolsBox()).not.toBeNull());
    const summary = toolsBox()!.querySelector('summary')!.textContent!;
    expect(summary).toContain('3 / 4 個');
    expect(summary).toContain('write_file');
  });

  it('★ 外している道具が 2 つ以上なら「ほか N 個」', async () => {
    const room = { ...voiceRoom, voice_conversation_denied_tools: ['execute_sql'] } as unknown as Room;
    render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(toolsBox()).not.toBeNull());
    const summary = toolsBox()!.querySelector('summary')!.textContent!;
    expect(summary).toContain('2 / 4 個');
    expect(summary).toMatch(/ほか 1 個/);
  });

  it('★ チェックを変えると見出しの数も変わる', async () => {
    render(<RoomSettings {...baseProps} currentRoom={voiceRoom} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(screen.getByLabelText(/execute_sql/)).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText(/execute_sql/));
    await waitFor(() => expect(toolsBox()!.querySelector('summary')!.textContent).toContain('2 / 4 個'));
  });
});

/**
 * #514 の続き: Light / Deep Agent のプロンプトの入力欄も畳む (利用者の提案 2026-10-06)
 * ★ 一度決めたらめったに触らない。畳んだ見出しで中身の有無が分かり、開いたら中身に合わせて大きく取る
 *   (以前は 6 行の窓で 23 行の文を読み書きしていた)
 */
describe('RoomSettings — プロンプトの入力欄を畳む (#514)', () => {
  const dm = { type: 'direct' } as Room;
  const box = (label: string) => [...document.querySelectorAll('details.prompt-details')]
    .find((d) => d.querySelector('summary')!.textContent!.includes(label)) as HTMLDetailsElement | undefined;

  beforeEach(() => { vi.clearAllMocks(); });

  it('★ 2 つとも最初は畳んでいる', async () => {
    render(<RoomSettings {...baseProps} currentRoom={dm} isAdmin={false} isSysAdmin={false} />);
    await waitFor(() => expect(document.querySelectorAll('details.prompt-details')).toHaveLength(2));
    expect(box('Light Agent')!.open).toBe(false);
    expect(box('Deep Agent')!.open).toBe(false);
  });

  it('★★ 見出しに中身の有無が出る (文字数・行数・1 行目 / 空なら未設定)', async () => {
    vi.mocked(api.getRoomLightPrompt).mockResolvedValueOnce({ content: '' } as never);
    vi.mocked(api.getRoomClaudeMd).mockResolvedValueOnce({ content: '# 見出し\n2 行目\n3 行目' } as never);
    render(<RoomSettings {...baseProps} currentRoom={dm} isAdmin={false} isSysAdmin={false} />);
    await waitFor(() => expect(box('Deep Agent')!.querySelector('summary')!.textContent).toContain('3 行'));
    const deep = box('Deep Agent')!.querySelector('summary')!.textContent!;
    expect(deep).toContain('15 文字');
    expect(deep).toContain('# 見出し');
    expect(box('Light Agent')!.querySelector('summary')!.textContent).toContain('未設定');
  });

  it('★ 開いたときの入力欄は中身に合わせて大きく取る (6 行の窓に押し込まない)', async () => {
    const long = Array.from({ length: 23 }, (_, i) => `行 ${i + 1}`).join('\n');
    vi.mocked(api.getRoomClaudeMd).mockResolvedValueOnce({ content: long } as never);
    render(<RoomSettings {...baseProps} currentRoom={dm} isAdmin={false} isSysAdmin={false} />);
    const ta = await screen.findByLabelText('Deep Agent プロンプト') as HTMLTextAreaElement;
    await waitFor(() => expect(ta.value).toBe(long));
    expect(ta.rows).toBeGreaterThanOrEqual(24);
  });

  it('短い中身や空でも 6 行はある (書き始めやすく)', async () => {
    render(<RoomSettings {...baseProps} currentRoom={dm} isAdmin={false} isSysAdmin={false} />);
    const ta = await screen.findByLabelText('Light Agent プロンプト') as HTMLTextAreaElement;
    expect(ta.rows).toBe(6);
  });
});

// ★ 2026-10-08 DM には「個人設定」だけを出す (DM には ≡ が無く、「このルームの通知」を切れなかった)
describe('RoomSettings — 個人設定だけ (personalOnly、DM 用)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('★ 「このルームの通知」と「音声の連続再生」は出て、ほかの section は出ない', async () => {
    render(<RoomSettings
      {...baseProps}
      currentRoom={{ type: 'direct' } as Room}
      isAdmin={true}
      isSysAdmin={true}
      personalOnly
    />);
    expect(screen.getByLabelText('このルームの通知')).toBeInTheDocument();
    expect(screen.getByText('音声の連続再生')).toBeInTheDocument();
    expect(screen.queryByText('エージェント設定')).not.toBeInTheDocument();
    expect(screen.queryByText('ルーム設定（管理者）')).not.toBeInTheDocument();
    expect(screen.queryByText('システム設定')).not.toBeInTheDocument();
  });

  it('agent-server の設定は読みに行かない', async () => {
    render(<RoomSettings
      {...baseProps}
      currentRoom={{ type: 'direct' } as Room}
      isAdmin={false}
      isSysAdmin={false}
      personalOnly
    />);
    await new Promise((r) => setTimeout(r, 30));
    expect(api.getRoomAgentSettings).not.toHaveBeenCalled();
  });
});

describe('RoomSettings — 読み込みに失敗したら保存しない (改善ループ 26 回目)', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  const dm = { ...baseProps, currentRoom: { type: 'direct' } as Room, isAdmin: false, isSysAdmin: false };

  // ★ 既定値のまま保存すると、agent-server は丸ごと置き換えるので部屋の声 (tts_*) が消え、プロンプトは空で上書きされる
  it('★★ AI の設定を読めなかったときは、応答モード・プロンプトを保存しない', async () => {
    vi.mocked(api.getRoomAgentSettings).mockRejectedValueOnce(new Error('時間切れ'));
    render(<RoomSettings {...dm} />);
    await screen.findByText(/時間切れ/);
    fireEvent.change(screen.getByLabelText('応答モード'), { target: { value: 'mention' } });
    fireEvent.blur(screen.getByLabelText('Light Agent プロンプト'));
    fireEvent.blur(screen.getByLabelText('Deep Agent プロンプト'));
    await new Promise((r) => setTimeout(r, 50));
    expect(api.patchRoomAgentSettings).not.toHaveBeenCalled();
    expect(api.updateRoomLightPrompt).not.toHaveBeenCalled();
    expect(api.updateRoomClaudeMd).not.toHaveBeenCalled();
  });
});

/**
 * ★ 1 対 1 で AI と話す部屋では、本人の画面にも応答モード・読み上げの声を出す (2026-10-30 小野さん判断 A)。
 *   本体は本人が変えてよいことになっていた (configAuthz) のに、画面 (personalOnly) は出していなかった。
 *   プロンプト (Light・Deep の指示) は今までどおり管理者向け
 */
describe('RoomSettings — 1 対 1 の AI の設定を本人に (判断 A)', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  const dm = { ...baseProps, currentRoom: { type: 'direct' } as Room, isAdmin: false, isSysAdmin: false, personalOnly: true };

  it('★★ 相手が機械なら、応答モードと声を出す (プロンプトは出さない)', async () => {
    useRoomStore.setState({ members: [{ user_id: 'me', is_bot: false }, { user_id: 'ai', is_bot: true }] } as never);
    render(<RoomSettings {...dm} />);
    expect(await screen.findByLabelText('応答モード')).toBeTruthy();
    expect(screen.getByLabelText('読み上げエンジン')).toBeTruthy();
    expect(screen.queryByLabelText('Light Agent プロンプト')).toBeNull();
    expect(screen.queryByLabelText('Deep Agent プロンプト')).toBeNull();
  });

  it('相手が人なら出さない (AI のいない 1 対 1)', () => {
    useRoomStore.setState({ members: [{ user_id: 'me', is_bot: false }, { user_id: 'you', is_bot: false }] } as never);
    render(<RoomSettings {...dm} />);
    expect(screen.queryByLabelText('応答モード')).toBeNull();
  });
});

/**
 * ★ アプリ一覧は「今の部屋の中身」から作り替える (改善ループ 76、#649 C)。
 *   以前は開いたときの props から 1 回だけ取った手元の一覧を作り替えて丸ごと保存していたので、
 *   中身が別の部屋・新しい版に変わっても、古い一覧で上書きしえた
 */
describe('RoomSettings — アプリ一覧の編集 (改善ループ 76)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('★ 部屋の中身が変わったら、新しい一覧から削除する (古い一覧で上書きしない)', async () => {
    const roomA = { id: 'room-1', type: 'group', app_urls: [{ title: '古い', url: 'https://old.example/' }] } as unknown as Room;
    const roomB = { id: 'room-1', type: 'group', app_urls: [{ title: '新1', url: 'https://n1.example/' }, { title: '新2', url: 'https://n2.example/' }] } as unknown as Room;
    const { rerender } = render(<RoomSettings {...baseProps} currentRoom={roomA} isAdmin={true} isSysAdmin={false} />);
    rerender(<RoomSettings {...baseProps} currentRoom={roomB} isAdmin={true} isSysAdmin={false} />);
    expect(await screen.findByText('新1')).toBeInTheDocument();
    const removeButtons = screen.getAllByTitle('削除');
    fireEvent.click(removeButtons[0]);
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledWith('room-1', { app_urls: [{ title: '新2', url: 'https://n2.example/' }] }));
  });

  it('★ 改善ループ 148: 分割のつまみは、動かしている間は保存せず、離したときに 1 回だけ保存する (本番で 1 秒に 41 回保存していた)', async () => {
    const room = { id: 'room-1', type: 'group', app_urls: [{ title: 'A', url: 'https://a.example/', ratio: 50 }] } as unknown as Room;
    render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await screen.findByText('A');
    const slider = document.querySelector('.app-url-ratio input[type="range"]') as HTMLInputElement;
    for (const v of ['55', '60', '65']) fireEvent.change(slider, { target: { value: v } });
    expect(api.updateRoom).not.toHaveBeenCalled();
    expect(screen.getByText('分割: 65%')).toBeInTheDocument();   // 動かしている間も数字は追う
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(1));
    expect(api.updateRoom).toHaveBeenCalledWith('room-1', { app_urls: [{ title: 'A', url: 'https://a.example/', ratio: 65 }] });
    fireEvent.blur(slider);   // 離したあとの blur でもう 1 回保存しない
    expect(api.updateRoom).toHaveBeenCalledTimes(1);
  });

  it('★ 改善ループ 149: 前の保存が終わる前に次のチェックを押しても、先のチェックを消さない (古い一覧から作り直して上書きしていた)', async () => {
    const room = { id: 'room-1', type: 'group', app_urls: [{ title: 'A', url: 'https://a.example/' }] } as unknown as Room;
    let first: () => void = () => {};
    (api.updateRoom as unknown as { mockImplementationOnce: (f: () => Promise<unknown>) => void })
      .mockImplementationOnce(() => new Promise((r) => { first = () => r({}); }));
    render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await screen.findByText('A');
    fireEvent.click(screen.getByText('自動で開く').parentElement!.querySelector('input')!);
    fireEvent.click(screen.getByText('画面をONに保つ').parentElement!.querySelector('input')!);
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(1));
    first();
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(2));
    expect(api.updateRoom).toHaveBeenLastCalledWith('room-1', { app_urls: [{ title: 'A', url: 'https://a.example/', auto_open: true, wake_lock: true }] });
  });

  it('★ 改善ループ 152: 「✕」を続けて 2 回押しても、消えるのは 1 つだけ (保存を順に流す直しのあと、隣のアプリまで消えていた)', async () => {
    const room = { id: 'room-1', type: 'group', app_urls: [
      { title: 'A', url: 'https://a.example/' }, { title: 'B', url: 'https://b.example/' }, { title: 'C', url: 'https://c.example/' },
    ] } as unknown as Room;
    let first: () => void = () => {};
    (api.updateRoom as unknown as { mockImplementationOnce: (f: () => Promise<unknown>) => void })
      .mockImplementationOnce(() => new Promise((r) => { first = () => r({}); }));
    render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await screen.findByText('A');
    const remove = screen.getAllByTitle('削除')[0];
    fireEvent.click(remove);
    fireEvent.click(remove);
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(1));
    first();
    await new Promise((r) => setTimeout(r, 30));
    expect(api.updateRoom).toHaveBeenCalledTimes(1);
    expect(api.updateRoom).toHaveBeenLastCalledWith('room-1', { app_urls: [{ title: 'B', url: 'https://b.example/' }, { title: 'C', url: 'https://c.example/' }] });
  });

  it('★ 改善ループ 154: 「直す」を開いたまま前のアプリを ✕ で消しても、「更新」は直していたアプリに効く (番号がずれて隣を書き換えていた)', async () => {
    const apps = [{ title: 'A', url: 'https://a.example/' }, { title: 'B', url: 'https://b.example/' }, { title: 'C', url: 'https://c.example/' }];
    const room = { id: 'room-1', type: 'group', app_urls: apps } as unknown as Room;
    const view = render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await screen.findByText('A');
    fireEvent.click(screen.getAllByText('編集')[1]);   // B を直す
    fireEvent.click(screen.getAllByTitle('削除')[0]);   // その間に A を消す
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(1));
    // 保存のあと、部屋の中身が新しい一覧になって届く
    view.rerender(<RoomSettings {...baseProps} currentRoom={{ ...room, app_urls: apps.slice(1) } as unknown as Room} isAdmin={true} isSysAdmin={false} />);
    fireEvent.change(screen.getByDisplayValue('B'), { target: { value: 'B2' } });
    fireEvent.click(screen.getByText('更新'));
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(2));
    expect(api.updateRoom).toHaveBeenLastCalledWith('room-1', { app_urls: [{ title: 'B2', url: 'https://b.example/' }, { title: 'C', url: 'https://c.example/' }] });
  });

  it('★ 改善ループ 154: 直していたアプリそのものが消えたら、直すのをやめる (「更新」が別のアプリに効かない)', async () => {
    const apps = [{ title: 'A', url: 'https://a.example/' }, { title: 'B', url: 'https://b.example/' }];
    const room = { id: 'room-1', type: 'group', app_urls: apps } as unknown as Room;
    const view = render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await screen.findByText('A');
    fireEvent.click(screen.getAllByText('編集')[0]);
    expect(screen.getByText('更新')).toBeTruthy();
    view.rerender(<RoomSettings {...baseProps} currentRoom={{ ...room, app_urls: apps.slice(1) } as unknown as Room} isAdmin={true} isSysAdmin={false} />);
    await waitFor(() => expect(screen.queryByText('更新')).toBeNull());
  });

  it('★ 改善ループ 152: 「✕」のすぐ後に別のアプリのチェックを押しても、番号がずれて隣のアプリに効かない', async () => {
    const room = { id: 'room-1', type: 'group', app_urls: [
      { title: 'A', url: 'https://a.example/' }, { title: 'B', url: 'https://b.example/' }, { title: 'C', url: 'https://c.example/' },
    ] } as unknown as Room;
    let first: () => void = () => {};
    (api.updateRoom as unknown as { mockImplementationOnce: (f: () => Promise<unknown>) => void })
      .mockImplementationOnce(() => new Promise((r) => { first = () => r({}); }));
    render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await screen.findByText('A');
    fireEvent.click(screen.getAllByTitle('削除')[0]);                                               // A を消す
    fireEvent.click(screen.getAllByText('自動で開く')[1].parentElement!.querySelector('input')!);   // 続けて B の「自動で開く」
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(1));
    first();
    await new Promise((r) => setTimeout(r, 30));
    // B のチェックは、番号がずれて C に付いたりしない (一覧が変わったので何もしない)
    for (const call of (api.updateRoom as unknown as { mock: { calls: unknown[][] } }).mock.calls) {
      const apps = (call[1] as { app_urls: Array<{ title: string; auto_open?: boolean }> }).app_urls;
      expect(apps.find((a) => a.title === 'C')?.auto_open).toBeFalsy();
    }
  });

  it('★ 改善ループ 151: 保存の途中に動かして離した値も、あとで保存する (画面に出たまま保存されないことがあった)', async () => {
    const room = { id: 'room-1', type: 'group', app_urls: [{ title: 'A', url: 'https://a.example/', ratio: 50 }] } as unknown as Room;
    let first: () => void = () => {};
    (api.updateRoom as unknown as { mockImplementationOnce: (f: () => Promise<unknown>) => void })
      .mockImplementationOnce(() => new Promise((r) => { first = () => r({}); }));
    render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await screen.findByText('A');
    const slider = document.querySelector('.app-url-ratio input[type="range"]') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '51' } });
    fireEvent.keyUp(slider, { key: 'ArrowRight' });      // 1 回目の保存が始まる (まだ終わらない)
    fireEvent.change(slider, { target: { value: '52' } });
    fireEvent.keyUp(slider, { key: 'ArrowRight' });      // 保存の途中に、次の値で離した
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(1));
    first();
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(2));
    expect(api.updateRoom).toHaveBeenLastCalledWith('room-1', { app_urls: [{ title: 'A', url: 'https://a.example/', ratio: 52 }] });
  });

  it('矢印キーで動かしたときは、キーを離したときに保存する', async () => {
    const room = { id: 'room-1', type: 'group', app_urls: [{ title: 'A', url: 'https://a.example/', ratio: 50 }] } as unknown as Room;
    render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await screen.findByText('A');
    const slider = document.querySelector('.app-url-ratio input[type="range"]') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '51' } });
    fireEvent.keyUp(slider, { key: 'ArrowRight' });
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledTimes(1));
  });
});

describe('RoomSettings — 通行証のチェック (改善ループ 143、docs/11 §5.1)', () => {
  const room = { id: 'room-1', type: 'group', app_urls: [
    { title: 'なし', url: 'https://a.example/' },
    { title: 'あり', url: 'https://b.example/', pass: true },
  ] } as unknown as Room;
  const boxes = () => screen.getAllByText('Tealus の通行証を添える').map((s) => s.parentElement!.querySelector('input')!);

  it('★ システム管理者でない部屋の管理者には、付いていないチェックを押せなくする (押すと 403 だった)。付いているものは外せる', async () => {
    render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={false} />);
    await screen.findAllByText('Tealus の通行証を添える');
    const [off, on] = boxes();
    expect(off).toBeDisabled();
    expect(on).not.toBeDisabled();
  });

  it('システム管理者はどちらも押せる', async () => {
    render(<RoomSettings {...baseProps} currentRoom={room} isAdmin={true} isSysAdmin={true} />);
    await screen.findAllByText('Tealus の通行証を添える');
    for (const b of boxes()) expect(b).not.toBeDisabled();
  });
});

/**
 * ★ 構造改善 6-4 (2026-12-03、構造的なレビュー 1 回目の 13): 部屋の値の写しは、部屋の中身が変わったら合わせ直す。
 *   以前は開いたときの props から 1 回だけ取っていたので、別の人・別の端末が変えても、開いている画面は古い値のままだった
 *   (合わせ直していたのはアプリの一覧だけ)
 */
describe('RoomSettings — 部屋の値は部屋の中身に合わせ直す (構造改善 6-4)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('★ 別の人が変えた値 (文字起こし編集・メッセージ編集・音声会話・お知らせ・機械の通知・自分の通知) が、開いている画面に出る', async () => {
    const roomA = { id: 'room-1', type: 'group', allow_member_transcription_edit: false, message_edit_policy: 'none',
      voice_conversation_enabled: false, is_announcement: false, push_machine_posts: false, push_muted: false } as unknown as Room;
    const roomB = { ...roomA, allow_member_transcription_edit: true, message_edit_policy: 'sender',
      voice_conversation_enabled: true, is_announcement: true, push_machine_posts: true, push_muted: true } as unknown as Room;
    const { rerender } = render(<RoomSettings {...baseProps} currentRoom={roomA} isAdmin={true} isSysAdmin={true} />);
    rerender(<RoomSettings {...baseProps} currentRoom={roomB} isAdmin={true} isSysAdmin={true} />);
    const selectAfter = (text: string) => screen.getByText(text).parentElement!.querySelector('select')!;
    await waitFor(() => expect(selectAfter('文字起こし編集')).toHaveValue('member'));
    expect(selectAfter('メッセージ編集')).toHaveValue('sender');
    expect(selectAfter('AI と音声で話す')).toHaveValue('on');
    expect(screen.getByLabelText('機械の投稿の通知')).toHaveValue('on');
    expect(screen.getByLabelText('このルームの通知')).not.toBeChecked();
  });
});

/**
 * 2026-12-09 (小野さん判断 A、docs/07 §3.4) — この部屋で、投稿を読み上げる送り主を選ぶ。
 * ★ 自動の読み上げはアシスタントの返事だけだった。コードエージェントの班の返事も耳で受けたい (運転中)。
 *   班かどうかは見分けず、部屋のメンバーから選ぶ。選ばなければ今までどおり
 */
describe('RoomSettings — 読み上げる送り主', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useRoomStore.setState({ members: [
      { user_id: 'me', display_name: '甲野', is_bot: false },
      { user_id: 'cc', display_name: 'Claude', is_bot: false },
      { user_id: 'ai', display_name: 'アシスタント', is_bot: true },
    ] } as never);
  });
  const group = { ...baseProps, currentRoom: { type: 'group' } as Room, isAdmin: true, isSysAdmin: false };

  it('★★ メンバーを選ぶと tts_read_senders にその人の id を保存する', async () => {
    render(<RoomSettings {...group} />);
    const box = await screen.findByLabelText('Claude の投稿を読み上げる');
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    await waitFor(() => {
      expect(api.patchRoomAgentSettings).toHaveBeenCalledWith('room-1', { tts_read_senders: ['cc'] });
    });
  });

  it('★ 選んであるメンバーにはチェックが付き、外すと項目ごと消す (null = 今までどおり)', async () => {
    vi.mocked(api.getRoomAgentSettings).mockResolvedValueOnce({ settings: { response_mode: 'auto', enabled: true, tts_read_senders: ['cc'] } } as never);
    render(<RoomSettings {...group} />);
    const box = await screen.findByLabelText('Claude の投稿を読み上げる');
    await waitFor(() => expect(box).toBeChecked());
    fireEvent.click(box);
    await waitFor(() => {
      expect(api.patchRoomAgentSettings).toHaveBeenCalledWith('room-1', { tts_read_senders: null });
    });
  });

  it('★ もう部屋にいない人の id は、ほかの人を選んでも残す (戻ってきたときのため・勝手に消さない)', async () => {
    vi.mocked(api.getRoomAgentSettings).mockResolvedValueOnce({ settings: { response_mode: 'auto', enabled: true, tts_read_senders: ['gone'] } } as never);
    render(<RoomSettings {...group} />);
    const box = await screen.findByLabelText('Claude の投稿を読み上げる');
    await waitFor(() => expect(screen.getByLabelText('応答モード')).toBeTruthy());
    fireEvent.click(box);
    await waitFor(() => {
      expect(api.patchRoomAgentSettings).toHaveBeenCalledWith('room-1', { tts_read_senders: ['gone', 'cc'] });
    });
  });
});

// ★ 12-22 LH の「外に出さない」の札 (docs/18 §4.9、#692、v0.16.0)。付け外しはシステム管理者だけ (本体も 403 で断る)
describe('RoomSettings — 外に出さない (LH の札)', () => {
  const room = (on: boolean) => ({ id: 'room-1', name: '社内の部屋', type: 'group', ai_local_only: on } as unknown as Room);
  const box = () => screen.getByRole('checkbox', { name: /外に出さない/ });

  beforeEach(() => { vi.clearAllMocks(); });

  it('システム管理者には出る。今の札の状態がチェックに出る', () => {
    render(<RoomSettings {...baseProps} currentRoom={room(true)} isAdmin={true} isSysAdmin={true} />);
    expect(box()).toBeChecked();
  });

  it('★ 部屋の管理者 (システム管理者でない) には出さない', () => {
    render(<RoomSettings {...baseProps} currentRoom={room(false)} isAdmin={true} isSysAdmin={false} />);
    expect(screen.queryByRole('checkbox', { name: /外に出さない/ })).toBeNull();
  });

  it('押すと ai_local_only を送り、チェックが変わる', async () => {
    render(<RoomSettings {...baseProps} currentRoom={room(false)} isAdmin={true} isSysAdmin={true} />);
    fireEvent.click(box());
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledWith('room-1', { ai_local_only: true }));
    await waitFor(() => expect(box()).toBeChecked());
  });

  it('★ 保存に失敗したらチェックは変わらない (外れたように見せない)', async () => {
    vi.mocked(api.updateRoom).mockRejectedValueOnce(new Error('「外に出さない」の切り替えはシステム管理者だけができます'));
    render(<RoomSettings {...baseProps} currentRoom={room(true)} isAdmin={true} isSysAdmin={true} />);
    fireEvent.click(box());
    await waitFor(() => expect(api.updateRoom).toHaveBeenCalledWith('room-1', { ai_local_only: false }));
    expect(box()).toBeChecked();
  });

  it('★ 付けるとき、守らないもの (文字起こし・会話モード・読み上げ・リンクのプレビュー・@cc-) と使えないもの (/deep・%部屋名) が画面の文で見える (title はスマホで出ないため)', () => {
    render(<RoomSettings {...baseProps} currentRoom={room(false)} isAdmin={true} isSysAdmin={true} />);
    const note = screen.getByTestId('local-only-note');
    for (const w of ['文字起こし', '会話モード', '読み上げ', 'リンクのプレビュー', '@cc-', '/deep', '%部屋名']) expect(note.textContent).toContain(w);
  });

  it('★ 札の付いた部屋では、メンバー (システム管理者でない) にも読むだけの知らせが見える (docs/18 §4.9)', () => {
    render(<RoomSettings {...baseProps} currentRoom={room(true)} isAdmin={false} isSysAdmin={false} />);
    expect(screen.getByTestId('local-only-member')).toHaveTextContent('外に出さない');
    expect(screen.getByTestId('local-only-member')).toHaveTextContent('/deep');
    expect(screen.queryByRole('checkbox', { name: /外に出さない/ })).toBeNull();
  });

  it('札の無い部屋では、メンバーへの知らせは出ない', () => {
    render(<RoomSettings {...baseProps} currentRoom={room(false)} isAdmin={false} isSysAdmin={false} />);
    expect(screen.queryByTestId('local-only-member')).toBeNull();
  });

  it('部屋が変わったら、その部屋の札の状態に合わせ直す', () => {
    const { rerender } = render(<RoomSettings {...baseProps} currentRoom={room(false)} isAdmin={true} isSysAdmin={true} />);
    expect(box()).not.toBeChecked();
    rerender(<RoomSettings {...baseProps} currentRoom={{ ...room(true), id: 'room-2' } as unknown as Room} isAdmin={true} isSysAdmin={true} />);
    expect(box()).toBeChecked();
  });
});

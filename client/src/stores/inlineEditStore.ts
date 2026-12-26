import { create } from 'zustand';
import { api } from '../services/api';
import { useMessageStore } from './messageStore';
import { pendingSave, isDirty } from '../utils/transcriptEditor';

/**
 * #700 吹き出しの中で直す (PC だけの試し) の置き場。docs/tealus_voice_ui_wireframe.md §7.1 約束 2・5・7。
 *
 * ★ 直している状態と保存は吹き出しに持たない。吹き出しは画面から消える (部屋の移動・300 件への切り詰め・読み直し) ので、
 *   そこに持つと保存と失敗の出し先が無くなる。吹き出しはここを読んで、自分の便なら入力欄を出すだけ
 * ★ 部屋ごとに 1 つだけ。メモリの中だけに置く (localStorage に文を書かない。端末に会話の中身を残さない)
 * ★ 比べる相手は「開いたときの元の文」(base)。窓 (VoiceEditModal) は「今の文」と比べる。決まりは utils/transcriptEditor で共通
 */
export interface InlineDraft {
  id: string;
  /** 打っている文 */
  text: string;
  /** 開いたときの元の文 (保存が通ったら本体が返した文に置き直す) */
  base: string;
  saving: boolean;
  error: string | null;
  /** 打っている間に、ほかの人の直し・再文字起こしで元の文が替わった */
  changedElsewhere: boolean;
  /** 開いた・移った直後だけ入力欄へフォーカスする (吹き出しが出し直されるたびには取らない) */
  focus?: boolean;
}

interface InlineEditState {
  drafts: Record<string, InlineDraft>;
  /** その便を開く。別の便を直していたら保存してから。保存できなければ開かない (false) */
  open: (roomId: string, id: string, text: string) => Promise<boolean>;
  setText: (roomId: string, text: string) => void;
  /** 保存して開いたまま (確定)。変えていなければ何もしない */
  save: (roomId: string) => Promise<boolean>;
  /** 保存してから閉じる (戻る・Esc)。保存できなければ閉じない */
  close: (roomId: string) => Promise<boolean>;
  /** 保存してから隣の便へ (前/次)。保存できなければ移らない */
  goTo: (roomId: string, id: string, text: string) => Promise<boolean>;
  /** 保存せずに捨てる (便が削除されたとき・変えていない直しの吹き出しが消えたとき) */
  discard: (roomId: string) => void;
  /** store の文字起こしが替わった (ほかの人の直し・再文字起こし・自分の保存の知らせ) */
  upstream: (roomId: string, id: string, text: string) => void;
  /** フォーカスを取った (focus の印を下ろす) */
  focused: (roomId: string) => void;
  /** 全部捨てる (ログアウト。次の人に前の人の文を出さない) */
  clearAll: () => void;
}

const SAVE_ERROR = '保存できませんでした。通信状態や編集の権限を確認してください。';

const fresh = (id: string, text: string): InlineDraft => ({ id, text, base: text, saving: false, error: null, changedElsewhere: false, focus: true });

// ★ 走っている保存 (部屋ごと)。保存中に「編集」「前/次」を押されたら、通るのを待ってから決める (嘘の「保存できませんでした」を出さない)
const inflight = new Map<string, Promise<boolean>>();

export const useInlineEditStore = create<InlineEditState>()((set, get) => {
  const patch = (roomId: string, id: string, p: Partial<InlineDraft>) => set((s) => {
    const d = s.drafts[roomId];
    return d && d.id === id ? { drafts: { ...s.drafts, [roomId]: { ...d, ...p } } } : s;
  });
  const drop = (roomId: string) => set((s) => {
    if (!s.drafts[roomId]) return s;
    const next = { ...s.drafts };
    delete next[roomId];
    return { drafts: next };
  });

  const saveOnce = async (roomId: string): Promise<boolean> => {
    const d = get().drafts[roomId];
    if (!d) return true;
    const text = pendingSave(d.text, d.base);
    if (text === null) return true;
    patch(roomId, d.id, { saving: true, error: null });
    try {
      const data = await api.editTranscription(d.id, text);
      const saved = data.transcription.formatted_text ?? text;
      useMessageStore.getState().updateTranscription(d.id, {
        formatted_text: data.transcription.formatted_text,
        version: data.transcription.version,
        status: 'done',
      });
      // ★ 置き直す: 自分の保存を「ほかで直された」と取り違えない (§7.1 約束 7)。保存の間に打った字は残す
      const now = get().drafts[roomId];
      if (now && now.id === d.id) patch(roomId, d.id, { saving: false, text: now.text === d.text ? saved : now.text, base: saved, changedElsewhere: false });
      return true;
    } catch (err) {
      console.error('Inline edit save error:', err);
      patch(roomId, d.id, { saving: false, error: SAVE_ERROR });   // ★ 同じ便のときだけ理由を付ける
      return false;
    }
  };

  const save = async (roomId: string): Promise<boolean> => {
    // ★ 走っている保存が無くなるまで待つ (待つ人が 2 人いても、同じ文を続けて 2 回送らない)
    for (let running = inflight.get(roomId); running; running = inflight.get(roomId)) await running;
    const p = saveOnce(roomId);
    inflight.set(roomId, p);
    try { return await p; } finally { if (inflight.get(roomId) === p) inflight.delete(roomId); }
  };

  /** 保存してから、その間に打った字が無ければ true (あれば閉じない・移らない。打った字を消さない) */
  const saveSettled = async (roomId: string): Promise<boolean> => {
    if (!await save(roomId)) return false;
    const d = get().drafts[roomId];
    return !d || !isDirty(d.text, d.base);
  };

  return {
    drafts: {},
    open: async (roomId, id, text) => {
      const d = get().drafts[roomId];
      if (d && d.id === id) { patch(roomId, id, { focus: true }); return true; }   // 吹き出しが消えて戻った・同じ入口をもう一度 → 打った文のまま
      if (d && !await saveSettled(roomId)) return false;
      set((s) => ({ drafts: { ...s.drafts, [roomId]: fresh(id, text) } }));
      return true;
    },
    setText: (roomId, text) => { const d = get().drafts[roomId]; if (d) patch(roomId, d.id, { text }); },
    save,
    close: async (roomId) => {
      if (!await saveSettled(roomId)) return false;
      drop(roomId);
      return true;
    },
    goTo: async (roomId, id, text) => {
      if (!await saveSettled(roomId)) return false;
      set((s) => ({ drafts: { ...s.drafts, [roomId]: fresh(id, text) } }));
      return true;
    },
    discard: (roomId) => drop(roomId),
    upstream: (roomId, id, text) => {
      const d = get().drafts[roomId];
      if (!d || d.id !== id || d.saving || text === d.base) return;
      if (!isDirty(d.text, d.base)) patch(roomId, id, { text, base: text, changedElsewhere: false });
      else patch(roomId, id, { changedElsewhere: true });
    },
    focused: (roomId) => { const d = get().drafts[roomId]; if (d?.focus) patch(roomId, d.id, { focus: false }); },
    clearAll: () => { inflight.clear(); set({ drafts: {} }); },
  };
});

/** その部屋で吹き出しの中の直しが開いているか (自動で下へ飛ばさない判定、§7.1 約束 4) */
export function isInlineEditing(roomId: string): boolean {
  return !!useInlineEditStore.getState().drafts[roomId];
}

/** 保存していない文がどこかの部屋にあるか (タブを閉じるときの「離れますか」、§7.1 約束 5) */
export function hasUnsavedInlineEdit(): boolean {
  return Object.values(useInlineEditStore.getState().drafts).some((d) => isDirty(d.text, d.base));
}

/** 削除された便を直していたら捨てる。捨てたら true (呼び手が知らせる、§7.1 約束 5) */
export function discardDeletedInlineEdit(messageId: string): boolean {
  const st = useInlineEditStore.getState();
  const hit = Object.entries(st.drafts).filter(([, d]) => d.id === messageId);
  for (const [roomId] of hit) st.discard(roomId);
  return hit.length > 0;
}

/**
 * 読み込んだ一覧で、直している便が削除済みなら捨てる (別の部屋を見ている間・切れている間に消され、知らせが届かなかったとき)。
 * 捨てたら true (呼び手が知らせる)
 */
export function discardIfDeletedInList(roomId: string, messages: { id: string; is_deleted?: boolean }[]): boolean {
  const d = useInlineEditStore.getState().drafts[roomId];
  if (!d) return false;
  const m = messages.find((x) => x.id === d.id);
  if (!m?.is_deleted) return false;
  useInlineEditStore.getState().discard(roomId);
  return true;
}

// ★ #700 保存していない直しがあるままタブを閉じる・読み直すときは、ブラウザの「離れますか」を出す (置き場はメモリの中だけ、§7.1 約束 5)
// ★ マルチトークのパネル (同じオリジンの iframe) は外されても beforeunload が走らないので、親がここを呼んで確かめる
if (typeof window !== 'undefined') {
  (window as unknown as { __tealusHasUnsavedInlineEdit?: () => boolean }).__tealusHasUnsavedInlineEdit = hasUnsavedInlineEdit;
  window.addEventListener('beforeunload', (e) => {
    if (!hasUnsavedInlineEdit()) return;
    e.preventDefault();
    e.returnValue = '';
  });
}

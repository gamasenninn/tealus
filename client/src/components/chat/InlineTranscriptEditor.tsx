import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../services/api';
import { useMessageStore } from '../../stores/messageStore';
import { useRoomStore } from '../../stores/roomStore';
import { useAuthStore } from '../../stores/authStore';
import { useInlineEditStore } from '../../stores/inlineEditStore';
import { voiceNav, transcriptionText } from '../../utils/voiceNav';
import { voiceEditKeyAction } from '../../utils/voiceEditKeys';
import { applyAddress } from '../../utils/voiceAddress';
import { isGuest as isGuestRole } from '../../utils/permissions';
import { isDirty } from '../../utils/transcriptEditor';
import { scrollIntoContainer, scrollableParent, scrollContainerTo } from '../../utils/scrollWithin';
import type { RoomMember } from '../../types';

/**
 * #700 吹き出しの中の直し (PC だけの試し、docs/tealus_voice_ui_wireframe.md §7.1)。
 *
 * ★ 状態と保存は置き場 (stores/inlineEditStore) にある。ここは置き場を読んで入力欄を出し、ボタンとキーを置き場へ頼むだけ
 * ★ 前/次の行き先は窓と同じ (utils/voiceNav)。キーの読み分けも窓と同じ (utils/voiceEditKeys)
 * ★ 再生・10 秒戻す/送るは吹き出しの音声を動かす (onToggle / onSeekBy、§7.1 約束 2.1)
 */
interface Props {
  roomId: string;
  messageId: string;
  onToggle: () => void;
  onSeekBy: (sec: number) => void;
  /** ★ キーは吹き出しの外枠 (再生ボタンを含む) で受ける (§7.1 約束 2.1)。吹き出しがここに入った読み分けを呼ぶ */
  keyHandlerRef: { current: ((e: React.KeyboardEvent<HTMLElement>) => void) | null };
}

const NO_MEMBERS: RoomMember[] = [];
// ★ 宛名の候補は部屋ごとに取り置く (前/次のたびに取り直さない、§7.1 約束 2)。5 分で取り直す
const addressCache = new Map<string, { at: number; list: string[] }>();
const ADDRESS_TTL_MS = 5 * 60 * 1000;
const ADDR_OPEN_KEY = 'inlineEditAddressesOpen';
const readAddrOpen = (): boolean => { try { return localStorage.getItem(ADDR_OPEN_KEY) === 'true'; } catch { return false; } };
const writeAddrOpen = (v: boolean): void => { try { localStorage.setItem(ADDR_OPEN_KEY, String(v)); } catch { /* 覚えられないだけ */ } };

/** 入力欄とボタンが入れ物の下に切れていたら、はみ出た分だけ送る (自動で下へ合わせるのは止めているので。一番下の便で開いた・宛名を開いたとき) */
function revealBox(el: Element): void {
  const box = el.closest('.inline-edit');
  const c = box ? scrollableParent(box) : null;
  if (!box || !c) return;
  const over = box.getBoundingClientRect().bottom - c.getBoundingClientRect().bottom;
  if (over > 0) scrollContainerTo(c, c.scrollTop + over + 8);
}
// 便ごとに、入力欄がいくつ描かれているか (外れたのか付き直したのかを見分ける)
const mounted = new Map<string, number>();

export default function InlineTranscriptEditor({ roomId, messageId, onToggle, onSeekBy, keyHandlerRef }: Props) {
  const draft = useInlineEditStore((s) => s.drafts[roomId]);
  const messages = useMessageStore((s) => s.messages);
  const currentRoom = useRoomStore((s) => s.currentRoom);
  const members = useRoomStore((s) => s.members) ?? NO_MEMBERS;
  const userId = useAuthStore((s) => s.user?.id) as string;
  const isGuest = useAuthStore((s) => isGuestRole(s.user));
  const botIds = useMemo(() => new Set(members.filter((m) => m.is_bot).map((m) => m.user_id)), [members]);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const [addresses, setAddresses] = useState<string[]>(() => addressCache.get(roomId)?.list ?? []);
  // ★ 宛名の候補は既定で畳む (吹き出しの中で並ぶと見づらい、利用者の実機 2026-12-26)。開いたかは端末ごとに覚える
  const [addrOpen, setAddrOpen] = useState(readAddrOpen);
  const toggleAddr = () => {
    const next = !addrOpen;
    setAddrOpen(next);
    writeAddrOpen(next);
    // 打ち続けられるよう入力欄へ戻し、開いて伸びた分が下に切れたら送る
    setTimeout(() => { const ta = taRef.current; if (ta) { ta.focus({ preventScroll: true }); revealBox(ta); } }, 0);
  };

  const nav = voiceNav(messages, messageId, userId, !!currentRoom?.allow_member_transcription_edit, botIds, isGuest);
  const editing = draft && draft.id === messageId ? draft : null;

  // 開いた直後・前/次で移った直後だけ入力欄へ (置き場の focus の印。吹き出しが出し直されるたびには取らない)。
  // ★ preventScroll: ブラウザに先祖の入れ物まで動かさせない (一覧を送るのは前/次の側、§7.1 約束 3)
  const wantFocus = !!draft?.focus && draft.id === messageId;
  useEffect(() => {
    const ta = taRef.current;
    if (!wantFocus || !ta) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
    // ★ 入力欄とボタンが入れ物の下に切れていたら、はみ出た分だけ送る (一番下の便で「編集」を押したとき。自動で下へ合わせるのは止めているので)
    revealBox(ta);
    useInlineEditStore.getState().focused(roomId);
  }, [wantFocus, roomId]);

  // ★ 変えていない直しの吹き出しが消えたら閉じる (見えないまま「直している」が残り、下へ追いかけなくなるのを防ぐ)。打っていれば残す
  //   ★ 外れてすぐ付き直す (StrictMode・描き直し) ときは閉じない: 数を数えて、一拍おいても 0 のときだけ
  useEffect(() => {
    mounted.set(messageId, (mounted.get(messageId) ?? 0) + 1);
    return () => {
      keyHandlerRef.current = null;   // ★ 外れている間に外枠のキーが古い読み分けを呼ばない
      mounted.set(messageId, (mounted.get(messageId) ?? 1) - 1);
      setTimeout(() => {
        if ((mounted.get(messageId) ?? 0) > 0) return;
        // ★ 再文字起こし中で外れただけ (便は一覧にあり、済みでも失敗でもない) なら捨てない。済みに戻ったら開き直す (§7.1 約束 5)
        const m = useMessageStore.getState().messages.find((x) => x.id === messageId);
        const st = m?.transcription?.status;
        if (m && !m.is_deleted && st && st !== 'done' && st !== 'error') return;
        const d = useInlineEditStore.getState().drafts[roomId];
        if (d && d.id === messageId && !d.saving && !isDirty(d.text, d.base)) useInlineEditStore.getState().discard(roomId);
      }, 0);
    };
  }, [roomId, messageId, keyHandlerRef]);

  useEffect(() => {
    const hit = addressCache.get(roomId);
    if (hit && Date.now() - hit.at < ADDRESS_TTL_MS) { setAddresses(hit.list); return; }
    let alive = true;
    api.getVoiceAddressCandidates(roomId)
      .then((data) => {
        const list = data.candidates.map((c) => c.text);
        addressCache.set(roomId, { at: Date.now(), list });
        if (alive) setAddresses(list);
      })
      .catch(() => { /* 候補が無いだけ */ });
    return () => { alive = false; };
  }, [roomId]);

  // ★ 外枠の受け手へ読み分けを入れ直す (StrictMode の付け直しで片づけが空にした後も、描いた後に戻す)
  const latestKey = useRef<((e: React.KeyboardEvent<HTMLElement>) => void) | null>(null);
  useEffect(() => { keyHandlerRef.current = latestKey.current; });

  if (!editing) { latestKey.current = null; keyHandlerRef.current = null; return null; }
  const store = useInlineEditStore.getState();
  const dirty = isDirty(editing.text, editing.base);

  const go = async (targetId: string | null) => {
    if (!targetId || editing.saving) return;
    const target = messages.find((m) => m.id === targetId);
    if (!await store.goTo(roomId, targetId, transcriptionText(target))) return;
    // その吹き出しが見える所まで一覧を送る (scrollIntoView は使わない、§7.1 約束 3)
    setTimeout(() => {
      const el = document.querySelector(`[data-msg-id="${targetId}"]`);
      if (el) scrollIntoContainer(el, { block: 'center' });
    }, 0);
  };
  const back = async () => {
    if (await store.close(roomId)) return;
  };
  const confirmSave = async () => {
    if (!editing.saving && dirty) await store.save(roomId);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    const t = e.target as HTMLElement;
    const action = voiceEditKeyAction({
      key: e.key, code: e.code, keyCode: e.keyCode, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
      isComposing: e.nativeEvent.isComposing,
    }, { inTextarea: t.tagName === 'TEXTAREA', onButton: t.tagName === 'BUTTON' || t.tagName === 'INPUT' });
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (action === 'next') void go(nav.nextId);
    else if (action === 'prev') void go(nav.prevId);
    else if (action === 'confirm') void confirmSave();
    else if (action === 'back') void back();
    else if (action === 'toggle') onToggle();
    else if (action === 'back10') onSeekBy(-10);
    else if (action === 'fwd10') onSeekBy(10);
  };
  keyHandlerRef.current = onKeyDown;
  latestKey.current = onKeyDown;

  return (
    <div className="inline-edit" onClick={(e) => e.stopPropagation()}>
      {editing.error && <p className="voice-edit-error" role="alert">{editing.error}</p>}
      {editing.changedElsewhere && <p className="inline-edit-note">ほかで直されました。今の文は保存すると上書きします</p>}
      <textarea
        ref={taRef}
        className="inline-edit-text"
        value={editing.text}
        onChange={(e) => store.setText(roomId, e.target.value)}
        rows={Math.min(8, Math.max(3, Math.ceil(editing.text.length / 40)))}
        aria-label="文字起こしを直す"
      />
      {addresses.length > 0 && (
        <div className="voice-edit-addresses" aria-label="宛名の候補">
          <button type="button" className="inline-edit-addr-toggle" aria-expanded={addrOpen} onClick={toggleAddr}>
            宛名 ({addresses.length}) <span aria-hidden="true">{addrOpen ? '▾' : '▸'}</span>
          </button>
          {addrOpen && addresses.map((c) => (
            <button key={c} type="button" className="voice-edit-address"
              onClick={() => { store.setText(roomId, applyAddress(editing.text, c)); taRef.current?.focus({ preventScroll: true }); }}>
              {c}
            </button>
          ))}
        </div>
      )}
      <div className="inline-edit-buttons">
        <div className="inline-edit-group">
          <button type="button" className="btn-nav" onClick={() => go(nav.prevId)} disabled={!nav.prevId || editing.saving}>← 前 <kbd className="voice-edit-kbd">Alt+←</kbd></button>
          <button type="button" className="btn-nav" onClick={() => go(nav.nextId)} disabled={!nav.nextId || editing.saving}>次 → <kbd className="voice-edit-kbd">Alt+→</kbd></button>
        </div>
        <div className="inline-edit-group">
          <button type="button" className="btn-cancel" onClick={back}>戻る <kbd className="voice-edit-kbd">Esc</kbd></button>
          <button type="button" className="btn-primary" onClick={confirmSave} disabled={editing.saving || !dirty}>
            {editing.saving ? '保存中...' : <>確定 <kbd className="voice-edit-kbd">Ctrl+Enter</kbd></>}
          </button>
        </div>
      </div>
    </div>
  );
}

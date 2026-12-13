import { useState, memo } from 'react';
import { sendRoomMessage } from '../../services/sendRoomMessage';
import { useMessageStore } from '../../stores/messageStore';
import { useAuthStore } from '../../stores/authStore';
import { buildAnswerText, hasUserAnsweredForm, type FormValues } from '../../utils/parseForm';
import { isFormCollapsed, setFormCollapsed } from '../../utils/formCollapse';
import { formSourceOf, formatAt, requestOpenSource, type FormSource } from '../../utils/formSource';
import { getFormDraft, setFormDraft, clearFormDraft } from '../../utils/formDraft';
import type { FormSchema, Message } from '../../types';
import './FormBubble.css';

interface FormBubbleProps {
  message: Message;
  schema: FormSchema;
  roomId?: string;
  /** 親 bubble の expanded 状態 (.bubble-content-row を 80%→100% に広げる既存の仕組み) */
  expanded?: boolean;
  /**
   * ★ 幅の仕組みは新設しない。FormBubble は onDoubleClick を stopPropagation している
   * (フォーム操作で誤って幅が変わるのを防ぐため) ので、bubble 既存のダブルクリック経路
   * だけが届かない。その一点を明示の操作子で補うための hook。
   * 未指定なら横拡張ボタンを出さない (MessageBubble 以外から使われた場合)。
   */
  onToggleExpand?: () => void;
}

/**
 * #336 汎用フォーム primitive のレンダラ。
 * radio(単一選択・補足text) + text(自由記述) を React 要素で描画し、[回答する] で
 * 回答を human-readable text に組み立て、先頭に schema.reply_mention を付けて
 * reply_to=フォームID の新規メッセージとして送信する (= CCブリッジ起動を兼ねる)。
 * ★ 送信は socket 経路 (message:send)。REST POST は message.created webhook を発火せず
 *   cc-queue routing に乗らないため、行頭 @cc-* で consumer を起こすには socket が必須
 *   (MessageInput.handleSend と同じ socket 優先・REST fallback)。
 */
function FormBubble({ message, schema, roomId, expanded, onToggleExpand }: FormBubbleProps) {
  // ★ 改善ループ 163: 書きかけは吹き出しの外に持つ (「✎ 開く」で一覧が置き換わると吹き出しが外れて消えていた)
  const [values, setValuesState] = useState<FormValues>(() => getFormDraft(message.id));
  const setValues = (fn: (prev: FormValues) => FormValues) =>
    setValuesState((prev) => {
      const next = fn(prev);
      setFormDraft(message.id, next);
      return next;
    });
  const [sending, setSending] = useState(false);
  // ★ 送れなかった理由 (改善ループ 10-13。以前はボタンが戻るだけで何も出なかった)
  const [sendError, setSendError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  // Q0 のような長いフォームが流れを占有するので、タイトルだけ残して畳めるようにする。
  // ★ 回答済みでも自動では畳まない — 「回答済み」でボタンが締まっていることが
  //   見えなくなり、二重回答防止が効いているのか判断できなくなるため。
  // ★ 状態は端末に残す。ここを component の state だけにすると、別ルームへ移って
  //   戻ったときに unmount → 初期値で開いた状態に戻る (#370 の dogfood で判明)。
  const [collapsed, setCollapsed] = useState(() => isFormCollapsed(message.id));

  const toggleCollapsed = () =>
    setCollapsed((v) => {
      setFormCollapsed(message.id, !v);
      return !v;
    });

  // #336 二重回答防止: サーバに状態を持たず、既存の返信データから「自分がこのフォームに
  // 回答済みか」を導出する。リロード後も残り(隣接ロード)、他人の回答も message:new で
  // ライブに反映され、ボタンが締まる。ローカル `sent` は送信直後〜返信到達までの即時反映用。
  const userId = useAuthStore((s) => s.user?.id);
  const answeredInStore = useMessageStore((s) => hasUserAnsweredForm(s.messages, message.id, userId));
  const answered = sent || answeredInStore;

  // ★ 問いの場所 (12-12 小野さん): 編集画面はその投稿の吹き出しが持っている。読み込まれていなければ
  //   周りを読み込んでから合図を出す (吹き出しが描かれるのを待つ)。見つからなければ書いて開かない
  const [sourceError, setSourceError] = useState<string | null>(null);
  const openSource = async (src: FormSource) => {
    setSourceError(null);
    const has = () => useMessageStore.getState().messages.some((m) => m.id === src.messageId);
    if (!has() && roomId) {
      try { await useMessageStore.getState().fetchMessages(roomId, src.messageId); } catch { /* 下で見つからないと書く */ }
      if (!has()) { setSourceError('この部屋に、その投稿が見つかりません'); return; }
      await new Promise((r) => setTimeout(r, 200));
    } else if (!has()) {
      setSourceError('この部屋に、その投稿が見つかりません');
      return;
    }
    requestOpenSource(src);
  };
  const goToSource = (src: FormSource) =>
    window.dispatchEvent(new CustomEvent('message:scroll-to', { detail: { id: src.messageId } }));

  const setRadio = (fieldId: string, value: string) =>
    setValues((prev) => ({ ...prev, [fieldId]: { ...prev[fieldId], value } }));
  const setText = (fieldId: string, text: string) =>
    setValues((prev) => ({ ...prev, [fieldId]: { ...prev[fieldId], text } }));

  // required 未充足なら送信不可
  const canSubmit = schema.fields.every((f) => {
    if (!f.required) return true;
    const v = values[f.id];
    if (f.type === 'radio') return !!v?.value;
    return !!v?.text?.trim();
  });

  /**
   * ★ 他の bubble と同じく「ダブルクリックで横拡張」を通す。
   * 元は全面 stopPropagation だったが、実害があるのは文字入力欄の上だけだった —
   * ダブルクリックは単語選択の操作でもあるので、書きかけの回答を直すたびに幅が飛ぶ。
   * ラジオ/チェックは冪等なので通す (type で判定しているため、将来 date 等の
   * 文字入力系が増えても自動的に止まる側に入る)。
   */
  const handleDoubleClick = (e: React.MouseEvent) => {
    const el = e.target as HTMLElement | null;
    if (typeof el?.closest !== 'function') return;
    if (el.closest('textarea, input:not([type="radio"]):not([type="checkbox"])')) {
      e.stopPropagation();
    }
  };

  const handleSubmit = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!canSubmit || sending || answered || !roomId) return;
    setSending(true);
    setSendError(null);
    try {
      const content = buildAnswerText(schema, values);
      // socket 経路が webhook を発火し cc-queue routing に乗る (reply_mention 起動)。
      // ★ #537 切れていればつながり直すのを待ち、つながらなければ投げる (下の catch で再試行可能に)
      await sendRoomMessage({ roomId, content, replyTo: message.id });
      setSent(true);
      clearFormDraft(message.id);
      window.dispatchEvent(new CustomEvent('scroll:bottom'));
    } catch (err) {
      console.error('Form answer send error:', err);
      setSendError(err instanceof Error ? err.message : String(err));
      setSending(false); // 失敗時は再試行可能に (入力は state に残る)
    }
  };

  return (
    <div className="cform-bubble" onClick={(e) => e.stopPropagation()} onDoubleClick={handleDoubleClick}>
      <div className="cform-header">
        <div className="cform-title">📋 {schema.title}</div>
        <div className="cform-controls">
          {onToggleExpand && (
            <button
              type="button"
              className="cform-ctl"
              aria-label={expanded ? '幅を戻す' : '横に広げる'}
              title={expanded ? '幅を戻す' : '横に広げる'}
              onClick={(e) => { e.stopPropagation(); onToggleExpand(); }}
            >
              ⇔
            </button>
          )}
          <button
            type="button"
            className="cform-ctl"
            aria-label={collapsed ? '展開する' : '折りたたむ'}
            title={collapsed ? '展開する' : '折りたたむ'}
            onClick={(e) => { e.stopPropagation(); toggleCollapsed(); }}
          >
            {collapsed ? '▸' : '▾'}
          </button>
        </div>
      </div>

      {/* 畳んでいる間も values は state に残るので、展開すれば入力途中から再開できる */}
      {collapsed ? null : <>
      {schema.intro && <div className="cform-intro">{schema.intro}</div>}

      {schema.fields.map((field) => {
        const src = formSourceOf(field);
        return (
        <div key={field.id} className="cform-field">
          <div className="cform-label">
            {field.label}
            {field.required && <span className="cform-required">*</span>}
          </div>
          {src && (
            <div className="cform-source">
              <button type="button" className="cform-source-btn" onClick={(e) => { e.stopPropagation(); void openSource(src); }}>
                ✎ 開く{src.at !== null ? ` ${formatAt(src.at)}` : ''}
              </button>
              <button type="button" className="cform-source-btn" onClick={(e) => { e.stopPropagation(); goToSource(src); }}>
                ↪ 投稿へ
              </button>
            </div>
          )}

          {field.type === 'radio' ? (
            <div className="cform-radio-group">
              {field.options.map((opt) => {
                const selected = values[field.id]?.value === opt.value;
                return (
                  <div key={opt.value} className="cform-radio-row">
                    <label className="cform-radio-option">
                      <input
                        type="radio"
                        name={`${message.id}-${field.id}`}
                        checked={selected}
                        disabled={answered}
                        onChange={() => setRadio(field.id, opt.value)}
                      />
                      <span>{opt.label}</span>
                    </label>
                    {opt.allow_text && selected && (
                      <input
                        type="text"
                        className="cform-suboption-text"
                        placeholder={opt.text_label || '補足'}
                        value={values[field.id]?.text || ''}
                        disabled={answered}
                        onChange={(e) => setText(field.id, e.target.value)}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          ) : field.multiline ? (
            <textarea
              className="cform-text"
              rows={3}
              placeholder={field.placeholder || ''}
              value={values[field.id]?.text || ''}
              disabled={answered}
              onChange={(e) => setText(field.id, e.target.value)}
            />
          ) : (
            <input
              type="text"
              className="cform-text"
              placeholder={field.placeholder || ''}
              value={values[field.id]?.text || ''}
              disabled={answered}
              onChange={(e) => setText(field.id, e.target.value)}
            />
          )}
        </div>
        );
      })}

      {sourceError && <div className="cform-error" role="alert">{sourceError}</div>}
      {sendError && <div className="cform-error" role="alert">送れませんでした: {sendError}</div>}
      <button
        className="cform-submit"
        onClick={handleSubmit}
        disabled={!canSubmit || sending || answered}
      >
        {answered ? '回答済み' : sending ? '送信中…' : (schema.submit_label || '回答する')}
      </button>
      </>}
    </div>
  );
}

export default memo(FormBubble);

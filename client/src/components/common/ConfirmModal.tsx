import { useEffect, useRef, useState } from 'react';
import { useConfirmStore } from '../../stores/confirmStore';
import './ConfirmModal.css';

function ConfirmModal() {
  const state = useConfirmStore((s) => s.state);
  const _resolve = useConfirmStore((s) => s._resolve);
  const okBtnRef = useRef<HTMLButtonElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // #485-5 prompt() の代わりの入力欄。開くたびに初期値へ戻す
  const [text, setText] = useState('');
  const textRef = useRef('');
  textRef.current = text;

  useEffect(() => {
    if (!state) return;
    setText(state.input?.defaultValue ?? '');
    textRef.current = state.input?.defaultValue ?? '';
    const hasInput = !!state.input;
    const onKey = (e: KeyboardEvent) => {
      // 日本語の変換中の Enter / Esc は変換のもの (確定・取り消し)。窓を閉じない (utils/voiceEditKeys と同じ判定)
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        _resolve(false);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (e.repeat) return;   // 押しっぱなしの繰り返しで、開いたばかりの窓を答えない
        const active = document.activeElement;
        if (active === cancelBtnRef.current) { _resolve(false); return; }
        if (hasInput) { _resolve(true, textRef.current); return; }
        // ★ リファクタリングループ 26 (12-01): Enter は「いま選ばれているボタン」を押す。以前は無条件に OK で、
        //   赤い操作 (無効化・削除) で初めの選択をキャンセルに置いていても、Enter で実行された。
        //   どのボタンも選ばれていなければ、赤い操作は実行しない側、それ以外は OK
        if (active === okBtnRef.current) _resolve(true);
        else _resolve(!state.danger);
      }
    };
    window.addEventListener('keydown', onKey);
    // 初期フォーカス: 入力欄があればそこ、danger 時は誤操作防止のため cancel に当てる
    const target = hasInput ? inputRef.current : state.danger && !state.hideCancel ? cancelBtnRef.current : okBtnRef.current;
    target?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [state, _resolve]);

  if (!state) return null;
  const ok = () => _resolve(true, state.input ? text : undefined);

  return (
    <div className="modal-overlay confirm-overlay" onClick={() => _resolve(false)}>
      <div className="modal-box confirm-modal" onClick={(e) => e.stopPropagation()}>
        {state.title && <h3>{state.title}</h3>}
        <div className="confirm-body">{state.body}</div>
        {state.input && (
          <input
            ref={inputRef}
            type="text"
            className="confirm-input"
            value={text}
            placeholder={state.input.placeholder}
            onChange={(e) => setText(e.target.value)}
          />
        )}
        <div className="confirm-actions">
          {!state.hideCancel && (
            <button
              ref={cancelBtnRef}
              type="button"
              className="btn-cancel"
              onClick={() => _resolve(false)}
            >
              {state.cancelLabel || 'キャンセル'}
            </button>
          )}
          <button
            ref={okBtnRef}
            type="button"
            className={state.danger ? 'btn-danger' : 'btn-primary'}
            onClick={ok}
          >
            {state.okLabel || 'OK'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default ConfirmModal;

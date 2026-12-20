import { useEffect, useRef, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { api } from '../../services/api';
import { useAuthStore } from '../../stores/authStore';
import './Login.css';

const STATE_RE = /^[0-9a-f]{32}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const PORT_RE = /^[0-9]{4,5}$/;
/** 本体が返す戻り先の形。★ 本体の答えも 127.0.0.1 の /callback でなければ移らない */
const BACK_RE = /^http:\/\/127\.0\.0\.1:[0-9]{4,5}\/callback\?/;

function isFramed(): boolean {
  try { return window.self !== window.top; } catch { return true; }
}

interface Props {
  /** 移り方 (試験で差し替える)。★ 履歴に残さない */
  go?: (url: string) => void;
  /** 枠の中か (試験で差し替える) */
  framed?: boolean;
}

/**
 * コマンドのログイン (docs/11 §5.6、2026-12-20)。LH の対話の CLI が
 * `/sso/cli-login?port=<P>&state=<合言葉>&challenge=<PKCE>` をブラウザで開く。
 * - ログインしていなければ、ログイン画面へ (ログインのあとこのページに戻る)
 * - ★ 押すまで口を呼ばない (§5.5 と同じ。リンクを踏ませるだけで合札を出さない)
 * - 押したら口 (POST /api/sso/cli-login) を呼び、返った 127.0.0.1 の戻り先へ移る
 * - 枠 (iframe) の中では動かない
 */
function SsoCliLogin({ go = (u) => window.location.replace(u), framed = isFramed() }: Props) {
  const { user, isLoading } = useAuthStore();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const portText = params.get('port') ?? '';
  const port = PORT_RE.test(portText) ? Number(portText) : NaN;
  const state = params.get('state') ?? '';
  const challenge = params.get('challenge') ?? '';
  const valid = port >= 1024 && port <= 65535 && STATE_RE.test(state) && CHALLENGE_RE.test(challenge);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const confirm = () => {
    setSending(true);
    api.getCliLogin(port, state, challenge)
      .then((r) => {
        if (!mounted.current) return;
        if (!BACK_RE.test(r.url)) throw new Error('戻り先が正しくありません');
        go(r.url);
      })
      .catch((e: unknown) => {
        if (!mounted.current) return;
        setError(e instanceof Error ? e.message : String(e));
        setSending(false);
      });
  };

  let message: string;
  if (framed) message = 'このページは枠の中では開けません。ブラウザで直接開いてください。';
  else if (!valid) message = 'ログインの開き方が正しくありません。コマンドからもう一度ログインしてください。';
  else if (error) message = `${error}。コマンドからもう一度ログインしてください。`;
  else if (isLoading) message = '読み込み中...';
  else if (!user) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  else message = 'この PC で動いているコマンド (LH) に、あなたとしてログインします。自分でコマンドを打って開いたページでなければ、押さずに閉じてください。';

  const showButton = !framed && valid && !error && !isLoading && !!user;

  return (
    <div className="login-container">
      <div className="login-card">
        <img src="/logo.png" alt="Tealus" className="login-logo" />
        <h1 className="login-title">Tealus</h1>
        <p className="login-subtitle">{message}</p>
        {showButton && (
          <button type="button" className="login-button" onClick={confirm} disabled={sending}>
            {sending ? 'ログインしています...' : 'コマンドにログインする'}
          </button>
        )}
      </div>
    </div>
  );
}

export default SsoCliLogin;

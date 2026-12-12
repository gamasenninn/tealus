import { useState, useEffect, useCallback } from 'react';
import { getSocket } from '../services/socket';
import { useAuthStore } from '../stores/authStore';
import { useCapabilityStore } from '../stores/capabilityStore';
import { notify } from '../stores/confirmStore';
import { isEmbeddedInSameApp } from '../utils/embedded';
import { api } from '../services/api';

// --- Socket.IO / CustomEvent payload (client が消費するフィールドのみ最小型付け) ---

export interface IncomingCall {
  roomId: string;
  callerId?: string;
  callerName?: string;
}

export interface ActiveCall {
  roomId: string;
  /** 通話を始めたときの鍵 (改善ループ 141。store の鍵は読み込み時のままで、数日開いた画面では期限切れになり通話がつながらなかった。
   *  通話中に鍵が延びても URL を変えない = 窓を開き直さないよう、始めたときに 1 回だけ取る) */
  token?: string;
  video?: boolean;
  audio?: boolean;
}

interface CallEndedPayload {
  roomId: string;
}

interface CallRejectedPayload {
  roomId: string;
  userName?: string;
  /** 本体が断ったときの理由 (通話の機械が止まっている・開始が 1 分 6 回を超えた。2026-12-12 フォーム 9 番 A) */
  message?: string;
}

export interface UseCallNotificationResult {
  incomingCall: IncomingCall | null;
  activeCall: ActiveCall | null;
  startCall: (roomId: string) => void;
  acceptCall: () => void;
  rejectCall: () => void;
  endCall: () => void;
  getCallUrl: () => string | null;
}

export function useCallNotification(): UseCallNotificationResult {
  const [incomingCall, setIncomingCall] = useState<IncomingCall | null>(null);
  const [activeCall, setActiveCall] = useState<ActiveCall | null>(null); // { roomId }
  const { token, user } = useAuthStore();

  // Socket イベントリスナー（user が変わったら再登録 = ログイン後に確実に登録）
  useEffect(() => {
    const socket = getSocket();
    if (!socket || !user) return;

    const handleIncoming = (data: IncomingCall) => {
      // Safety net: rtc-server 不可時は incoming を無視 (UI 非表示と二重防御)
      if (!useCapabilityStore.getState().realtimeVoiceAvailable) return;
      setIncomingCall((prev) => prev || data);
    };

    const handleEnded = (data: CallEndedPayload) => {
      // 他の参加者が退出しても自分の通話は維持（グループ通話対応）
      // activeCall は閉じない — 通話ウィンドウの close 検知で管理
      setIncomingCall((prev) => prev?.roomId === data.roomId ? null : prev);
    };

    const handleRejected = (data: CallRejectedPayload) => {
      setActiveCall((prev) => {
        if (prev?.roomId === data.roomId) {
          void notify(data.message || `${data.userName} が通話を拒否しました`);
          return null;
        }
        return prev;
      });
    };

    // ★ 改善ループ 139: マルチトークのパネルの中では着信を聞かない。全パネルに着信の画面が出て、残りを「拒否」で消すと相手の通話が切れた。
    //   着信は外側の窓の 1 つだけが出す (パネルから掛けた通話の終わり・断りは聞く)
    const inPanel = isEmbeddedInSameApp();
    if (!inPanel) socket.on('call:incoming', handleIncoming);
    socket.on('call:ended', handleEnded);
    socket.on('call:rejected', handleRejected);

    return () => {
      socket.off('call:incoming', handleIncoming);
      socket.off('call:ended', handleEnded);
      socket.off('call:rejected', handleRejected);
    };
  }, [user]);

  // 通話ウィンドウからの切断通知を受け取る
  useEffect(() => {
    const handleMessage = (e: MessageEvent) => {
      const data = e.data as { type?: string } | null | undefined;
      if (data?.type === 'call:ended') {
        // call:end を emit してから状態をクリア（通話履歴記録のため）
        setActiveCall((prev) => {
          if (prev) {
            const socket = getSocket();
            if (socket) socket.emit('call:end', { roomId: prev.roomId });
          }
          return null;
        });
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  // ChatRoom からの通話開始イベントを受け取る
  useEffect(() => {
    const handleCallStart = (e: Event) => {
      const { roomId, video = true, audio = true } = (e as CustomEvent<{ roomId?: string; video?: boolean; audio?: boolean }>).detail;
      if (roomId) setActiveCall({ roomId, video, audio, token: api.token ?? undefined });
    };
    window.addEventListener('call:start', handleCallStart);
    return () => window.removeEventListener('call:start', handleCallStart);
  }, []);

  const startCall = useCallback((roomId: string) => {
    const socket = getSocket();
    if (!socket) return;
    socket.emit('call:start', { roomId });
    setActiveCall({ roomId, token: api.token ?? undefined });
  }, []);

  const acceptCall = useCallback(() => {
    if (!incomingCall) return;
    // ★ #524 サーバーの通話に加わる (見出しの「通話に参加」と同じ)。送らないと、2 人で話していても
    //   サーバーは発信者 1 人の通話だと思い込み、見出しは「待機中」のまま・発信者が切ると「終了」になる
    const socket = getSocket();
    if (socket) socket.emit('call:start', { roomId: incomingCall.roomId, join: true });   // ★ #535 入るだけ (無ければ始めない)
    setActiveCall({ roomId: incomingCall.roomId, token: api.token ?? undefined });
    setIncomingCall(null);
  }, [incomingCall]);

  const rejectCall = useCallback(() => {
    if (!incomingCall) return;
    const socket = getSocket();
    if (socket) {
      socket.emit('call:reject', { roomId: incomingCall.roomId, callerId: incomingCall.callerId });
    }
    setIncomingCall(null);
  }, [incomingCall]);

  const endCall = useCallback(() => {
    if (!activeCall) return;
    const socket = getSocket();
    if (socket) {
      socket.emit('call:end', { roomId: activeCall.roomId });
    }
    setActiveCall(null);
  }, [activeCall]);

  const getCallUrl = useCallback(() => {
    const t = activeCall?.token ?? token;
    if (!activeCall || !t) return null;
    let url = `/rtc/?room=${activeCall.roomId}&token=${encodeURIComponent(t)}`;
    if (activeCall.video === false) url += '&video=false';
    if (activeCall.audio === false) url += '&audio=false';
    return url;
  }, [activeCall, token]);

  return {
    incomingCall,
    activeCall,
    startCall,
    acceptCall,
    rejectCall,
    endCall,
    getCallUrl,
  };
}

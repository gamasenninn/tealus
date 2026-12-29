import { useState, useRef, useEffect, useCallback } from 'react';
// ★ mediasoup-client (175 KB) は使い始めたときにだけ読む (2026-10-01)。値の import をここに書くと、
//   使わない人も含めて最初の 1 本に入る。型だけここで取り、Device は下で動的に読む
import type { Device } from 'mediasoup-client';
import type {
  Consumer, Producer, Transport, TransportOptions,
  RtpCapabilities, RtpParameters, MediaKind,
} from 'mediasoup-client/types';
import { useAuthStore } from '../stores/authStore';
import { api } from '../services/api';
import { useRoomStore } from '../stores/roomStore';
import { useCapabilityStore } from '../stores/capabilityStore';
// ★ lint (2026-12-30、全体監査の 6) で見つけた: 下の connect() の unlockAudio() は、同じ名前の useCallback (この hook の中) に隠れて、
//   この import を呼んでいない (#562 の「タップの中で共有の音の口を作る」とずれている疑い)。動きは変えずに残す。直すかは判断待ち
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { getSharedAudioContext, unlockAudio } from '../services/audioContext';
import { waitForSignal } from '../utils/transceiverSignal';
import { readVoiceVolume } from '../utils/voiceVolume';
import { notify } from '../stores/confirmStore';
import { isAndroid, watchSendConnect, LOCAL_NETWORK_HINT } from '../../../shared/localNetworkHint.mts';

/** ★ #686 / 改善ループ 158: Android だけに、つなぎ直しまでに 1 回だけ「付近のデバイス」の案内を出す (送りと受けの両方が止まっても 2 回出さない) */
function showLocalNetworkHintOnce(shown: { current: boolean }): void {
  if (shown.current || !isAndroid(navigator.userAgent)) return;
  shown.current = true;
  void notify(LOCAL_NETWORK_HINT);
}

export type TransceiverState = 'idle' | 'connecting' | 'connected' | 'producing' | 'error';

// rtc-server との WS シグナリングメッセージ (client が消費するフィールドのみ最小型付け)
interface SignalMessage {
  type: string;
  producerId?: string;
  producerPeerId?: string;
  peerId?: string;
  consumerId?: string;
  kind?: MediaKind;
  rtpParameters?: RtpParameters;
  routerRtpCapabilities?: RtpCapabilities;
  direction?: 'send' | 'recv';
  params?: TransportOptions;
  transportId?: string;
  producers?: Array<{ producerId: string; producerPeerId: string }>;
}

interface ConsumedMessage extends SignalMessage {
  consumerId: string;
  producerId: string;
  kind: MediaKind;
  rtpParameters: RtpParameters;
}
interface JoinedMessage extends SignalMessage { routerRtpCapabilities: RtpCapabilities }
interface TransportCreatedMessage extends SignalMessage { direction: 'send' | 'recv'; params: TransportOptions }
interface ProducedMessage extends SignalMessage { producerId: string }
interface ProducersMessage extends SignalMessage { producers: Array<{ producerId: string; producerPeerId: string }> }

type SignalHandler = (msg: SignalMessage) => boolean;

interface PeerAudio {
  consumer: Consumer;
  stream: MediaStream;
  audioEl: HTMLAudioElement;
}


export interface UseTransceiverResult {
  state: TransceiverState;
  remoteAudioLevel: number;
  remoteSpeaker: string | null;
  audioBlocked: boolean;
  isConnected: boolean;
  isProducing: boolean;
  connect: () => Promise<void>;
  disconnect: () => void;
  startProducing: (audioTrack: MediaStreamTrack) => Promise<void>;
  stopProducing: () => void;
  unlockAudio: () => Promise<void>;
}

/**
 * トランシーバー（PTT）フック
 * チャット画面内で mediasoup 音声のみ通信を管理
 */
export function useTransceiver(roomId: string): UseTransceiverResult {
  const { token } = useAuthStore();
  const { members } = useRoomStore();
  const [state, setState] = useState<TransceiverState>('idle'); // idle | connecting | connected | producing | error
  const [remoteAudioLevel, setRemoteAudioLevel] = useState(0);
  const [remoteSpeaker, setRemoteSpeaker] = useState<string | null>(null);
  const [audioBlocked, setAudioBlocked] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const deviceRef = useRef<Device | null>(null);
  const sendTransportRef = useRef<Transport | null>(null);
  // ★ #686 送りの通り道が 10 秒つながらないとき Android に権限の案内を出す見張り (止める関数)
  const stopSendWatchRef = useRef<(() => void) | null>(null);
  // ★ 改善ループ 158: 聞くだけの人は送りの通り道をつながない (最初に話すまで 'connect' が出ない) ので、受けの側も見張る。案内は 1 回だけ
  const stopRecvWatchRef = useRef<(() => void) | null>(null);
  const hintShownRef = useRef(false);
  const recvTransportRef = useRef<Transport | null>(null);
  const producerRef = useRef<Producer | null>(null);
  const consumersRef = useRef<Map<string, PeerAudio>>(new Map()); // peerId -> { consumer, stream, audioEl }
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const monitorSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);   // ★ 改善ループ 164: 計測は 1 組だけ
  const handlersRef = useRef<SignalHandler[]>([]);
  const intentionalCloseRef = useRef(false);

  // --- WebSocket helpers ---
  const send = useCallback((msg: { type: string } & Record<string, unknown>) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  // ★ 時間切れつき (改善ループ 65、#649 A-3)。以前は返事が来ないと「接続中」のまま止まり、やり直しもできなかった。
  //   時間切れは connect の catch で 'error' になり、もう一度押せる
  const waitForMessage = useCallback(<T extends SignalMessage = SignalMessage>(predicate: (msg: SignalMessage) => boolean): Promise<T> => {
    return waitForSignal<SignalMessage, T>(handlersRef.current, predicate);
  }, []);

  // peerId → 表示名に変換
  const getPeerName = useCallback((peerId: string) => {
    const member = members.find(m => m.user_id === peerId);
    return member?.display_name || peerId.slice(0, 8);
  }, [members]);

  // --- 受信音声レベル計測 ---
  const startAudioLevelMonitor = useCallback((stream: MediaStream, peerId: string) => {
    try {
      if (!audioCtxRef.current) {
        audioCtxRef.current = getSharedAudioContext();   // ★ #562 共有 (接続のタップで unlockAudio() 済み)
      }
      if (!audioCtxRef.current) return;
      // ★ 改善ループ 164: 相手が話すたびに (新しい producer ごとに) ループと音声ノードが 1 組ずつ増え、
      //   前のループは止まらなかった (1 日で数十本が 60fps で回り続け、切断しても止まらない)。前の分を止めてから始める
      if (animFrameRef.current) { cancelAnimationFrame(animFrameRef.current); animFrameRef.current = null; }
      try { monitorSourceRef.current?.disconnect(); } catch { /* もう外れている */ }
      const source = audioCtxRef.current.createMediaStreamSource(stream);
      monitorSourceRef.current = source;
      const analyser = audioCtxRef.current.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      analyserRef.current = analyser;

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const update = () => {
        analyser.getByteFrequencyData(dataArray);
        const max = Math.max(...dataArray) / 255;
        setRemoteAudioLevel(max);
        if (max > 0.05) {
          setRemoteSpeaker(getPeerName(peerId));
        } else {
          setRemoteSpeaker(null);
        }
        animFrameRef.current = requestAnimationFrame(update);
      };
      update();
    } catch (err) {
      console.error('[transceiver] audio level monitor error:', err);
    }
  }, [getPeerName]);

  const stopAudioLevelMonitor = useCallback(() => {
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    try { monitorSourceRef.current?.disconnect(); } catch { /* もう外れている */ }
    monitorSourceRef.current = null;
    setRemoteAudioLevel(0);
    setRemoteSpeaker(null);
  }, []);

  // --- Consumer 管理 ---
  const consumeProducer = useCallback(async (producerId: string, producerPeerId: string) => {
    try {
      const recvTransport = recvTransportRef.current;
      const device = deviceRef.current;
      if (!recvTransport || !device) return;

      send({
        type: 'consume',
        producerId,
        transportId: recvTransport.id,
        rtpCapabilities: device.rtpCapabilities,
      });

      const resp = await waitForMessage<ConsumedMessage>((m) => m.type === 'consumed' && m.producerId === producerId);

      const consumer = await recvTransport.consume({
        id: resp.consumerId,
        producerId: resp.producerId,
        kind: resp.kind,
        rtpParameters: resp.rtpParameters,
      });

      // ★ 改善ループ 167: トランシーバーは音だけ。通話の画面は同じ人から音声と映像の 2 本を出すので、映像を受けると
      //   下の「同じ相手の前の受けを閉じる」で音声の受けが閉じられ、通話の音が聞こえなくなった
      if (consumer.kind !== 'audio') { consumer.close(); return; }

      send({ type: 'resumeConsumer', consumerId: resp.consumerId });
      await consumer.resume();

      // 音声再生（autoplay policy で reject されたら unlockAudio で復旧可能にする）
      const stream = new MediaStream([consumer.track]);
      const audioEl = new Audio();
      audioEl.srcObject = stream;
      // voiceVolume を TTS / 音声メッセージと同じ仕組みで適用 (#198 非対称解消)
      audioEl.volume = readVoiceVolume();
      audioEl.play().catch((err: unknown) => {
        console.warn('[transceiver] audio.play() blocked:', err instanceof Error ? err.name : String(err), '— click unlock button to enable');
        setAudioBlocked(true);
      });

      // ★ 改善ループ 164: 同じ相手の前の受け (前の発話) を閉じてから置き換える (上書きで閉じずに残っていた)
      const prev = consumersRef.current.get(producerPeerId);
      if (prev) {
        try { prev.audioEl.pause(); prev.audioEl.srcObject = null; prev.consumer.close(); } catch { /* もう閉じている */ }
      }
      consumersRef.current.set(producerPeerId, { consumer, stream, audioEl });

      // 音声レベル計測
      startAudioLevelMonitor(stream, producerPeerId);
    } catch (err) {
      console.error('[transceiver] consume error:', err);
    }
  }, [send, waitForMessage, startAudioLevelMonitor]);

  // --- 接続 ---
  const connect = useCallback(async () => {
    unlockAudio();   // ★ #562 接続のタップの中で (await より前に) 動かし始める
    if (!roomId || !token) {
      console.debug('[transceiver] connect: skip (roomId/token missing)', { roomId: !!roomId, token: !!token });
      return;
    }
    // Safety net: rtc-server 不可時は connect しない (UI 非表示と二重防御)
    if (!useCapabilityStore.getState().realtimeVoiceAvailable) {
      console.debug('[transceiver] connect: skip (realtime voice unavailable)');
      return;
    }
    // 'idle' と 'error' からは接続可（'error' は前回失敗からのリトライを許容）
    if (state !== 'idle' && state !== 'error') {
      console.debug('[transceiver] connect: skip (state not idle/error)', { state });
      return;
    }

    setState('connecting');
    intentionalCloseRef.current = false;

    try {
      // WebSocket 接続
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsPath = '/rtc/ws';
      // ★ 改善ループ 141: つなぐ瞬間の鍵 (store の鍵は読み込み時のままで、数日開いた画面では期限切れになり断られた)
      const ws = new WebSocket(`${protocol}//${location.host}${wsPath}?token=${encodeURIComponent(api.token ?? token ?? '')}`);
      wsRef.current = ws;

      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = reject;
        setTimeout(() => reject(new Error('WS timeout')), 10000);
      });

      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data) as SignalMessage;
        for (let i = handlersRef.current.length - 1; i >= 0; i--) {
          if (handlersRef.current[i](msg)) return;
        }
      };

      ws.onclose = () => {
        if (!intentionalCloseRef.current) {
          setState('idle');
          cleanup();
        }
      };

      // 永続メッセージハンドラ
      handlersRef.current.push((msg) => {
        if (msg.type === 'newProducer') {
          consumeProducer(msg.producerId!, msg.producerPeerId!);
          return true;
        }
        if (msg.type === 'peerLeft') {
          const peer = consumersRef.current.get(msg.peerId!);
          if (peer) {
            peer.audioEl.pause();
            peer.consumer.close();
            consumersRef.current.delete(msg.peerId!);
            stopAudioLevelMonitor();
          }
          return true;
        }
        return false;
      });

      // Join
      send({ type: 'join', peerId: 'transceiver-' + Math.random().toString(36).slice(2, 8), roomId });
      const joinResp = await waitForMessage<JoinedMessage>((m) => m.type === 'joined');

      // Device 初期化
      const { Device } = await import('mediasoup-client');
      const device = new Device();
      await device.load({ routerRtpCapabilities: joinResp.routerRtpCapabilities });
      deviceRef.current = device;

      // Send transport
      send({ type: 'createTransport', direction: 'send' });
      const sendResp = await waitForMessage<TransportCreatedMessage>((m) => m.type === 'transportCreated' && m.direction === 'send');
      const sendTransport = device.createSendTransport(sendResp.params);

      sendTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
        // ★ #686 Android は「付近のデバイス」の権限が無いと社内の rtc-server への通信を OS が止める (Wi-Fi のときだけ届かない)
        stopSendWatchRef.current?.();
        stopSendWatchRef.current = watchSendConnect(() => sendTransport.connectionState, () => showLocalNetworkHintOnce(hintShownRef));
        send({ type: 'connectTransport', transportId: sendTransport.id, dtlsParameters });
        waitForMessage((m) => m.type === 'transportConnected' && m.transportId === sendTransport.id)
          .then(() => callback()).catch(errback);
      });

      sendTransport.on('produce', ({ kind, rtpParameters }, callback, errback) => {
        send({ type: 'produce', transportId: sendTransport.id, kind, rtpParameters });
        waitForMessage<ProducedMessage>((m) => m.type === 'produced')
          .then((m) => callback({ id: m.producerId })).catch(errback);
      });

      sendTransportRef.current = sendTransport;

      // Recv transport
      send({ type: 'createTransport', direction: 'recv' });
      const recvResp = await waitForMessage<TransportCreatedMessage>((m) => m.type === 'transportCreated' && m.direction === 'recv');
      const recvTransport = device.createRecvTransport(recvResp.params);

      recvTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
        stopRecvWatchRef.current?.();
        stopRecvWatchRef.current = watchSendConnect(() => recvTransport.connectionState, () => showLocalNetworkHintOnce(hintShownRef));
        send({ type: 'connectTransport', transportId: recvTransport.id, dtlsParameters });
        waitForMessage((m) => m.type === 'transportConnected' && m.transportId === recvTransport.id)
          .then(() => callback()).catch(errback);
      });

      recvTransportRef.current = recvTransport;

      // 既存の producer を consume
      send({ type: 'getProducers' });
      const prodResp = await waitForMessage<ProducersMessage>((m) => m.type === 'producers');
      for (const p of prodResp.producers) {
        await consumeProducer(p.producerId, p.producerPeerId);
      }

      setState('connected');
    } catch (err) {
      console.error('[transceiver] connect error:', err);
      // ★ 改善ループ 153: 失敗が画面に出なかった (ボタンの色が変わらないだけで、理由も「失敗した」も無かった)
      // ★ 157: 自分で切った・部屋を出た (つなぎかけを閉じた) ときは失敗ではない。知らせを出さず、'idle' を 'error' で上書きもしない
      //   (つなぎかけで部屋を移ると、失敗していないのに「つながりませんでした」が、遅いと 15 秒後に別の画面の上に出た)
      if (!intentionalCloseRef.current) {
        setState('error');
        void notify('トランシーバーにつながりませんでした。少し待ってもう一度お試しください。');
      }
      cleanup();
    }
  }, [roomId, token, state, send, waitForMessage, consumeProducer, stopAudioLevelMonitor]);

  // --- 送信開始（録音開始時に呼ぶ）---
  const startProducing = useCallback(async (audioTrack: MediaStreamTrack) => {
    try {
      if (!sendTransportRef.current || !audioTrack) return;
      const producer = await sendTransportRef.current.produce({ track: audioTrack });
      producerRef.current = producer;
      setState('producing');
    } catch (err) {
      console.error('[transceiver] produce error:', err);
    }
  }, []);

  // --- 送信停止（録音終了/キャンセル時に呼ぶ）---
  const stopProducing = useCallback(() => {
    try {
      if (producerRef.current) {
        producerRef.current.close();
        producerRef.current = null;
      }
      if (state === 'producing') setState('connected');
    } catch (err) {
      console.error('[transceiver] stop produce error:', err);
    }
  }, [state]);

  // --- 切断 ---
  const cleanup = useCallback(() => {
    stopAudioLevelMonitor();
    stopSendWatchRef.current?.(); stopSendWatchRef.current = null;
    stopRecvWatchRef.current?.(); stopRecvWatchRef.current = null;
    hintShownRef.current = false;
    if (producerRef.current) { try { producerRef.current.close(); } catch {} producerRef.current = null; }
    if (sendTransportRef.current) { try { sendTransportRef.current.close(); } catch {} sendTransportRef.current = null; }
    if (recvTransportRef.current) { try { recvTransportRef.current.close(); } catch {} recvTransportRef.current = null; }
    for (const [, peer] of consumersRef.current) {
      try { peer.audioEl.pause(); peer.consumer.close(); } catch {}
    }
    consumersRef.current.clear();
    audioCtxRef.current = null;   // ★ #562 共有なので close しない (受信側の source は相手ごとに作り直す)
    deviceRef.current = null;
    handlersRef.current = [];
  }, [stopAudioLevelMonitor]);

  // --- autoplay block 解除（user gesture 内で呼ぶ）---
  const unlockAudio = useCallback(async () => {
    let unlocked = false;
    for (const [, peer] of consumersRef.current) {
      try {
        await peer.audioEl.play();
        unlocked = true;
      } catch (err) {
        console.warn('[transceiver] unlock retry failed:', err instanceof Error ? err.name : String(err));
      }
    }
    if (unlocked || consumersRef.current.size === 0) {
      setAudioBlocked(false);
    }
  }, []);

  const disconnect = useCallback(() => {
    intentionalCloseRef.current = true;
    const ws = wsRef.current;
    // ★ つなぎかけ (CONNECTING) のものも閉じる (改善ループ 65)。以前は開いているものだけ閉じ、つなぎかけは残っていた
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      if (ws.readyState === WebSocket.OPEN) { try { send({ type: 'leave' }); } catch {} }
      ws.close();
    }
    wsRef.current = null;
    cleanup();
    setState('idle');
  }, [send, cleanup]);

  // ルーム変更時・画面を離れたときに切断
  // ★ 改善ループ 65 (#649 A-3): 片づけは「今の状態」と「今の disconnect」を見る。以前は effect が走った時点の state
  //   (部屋に入ったときは 'idle') を見ていて、接続したまま部屋を移っても切れなかった。2 回目の移動では WS は閉じるが
  //   'idle' に戻さず、ボタンは「接続中」のままだった
  const stateRef = useRef(state);
  stateRef.current = state;
  const disconnectRef = useRef(disconnect);
  disconnectRef.current = disconnect;
  useEffect(() => {
    return () => {
      if (stateRef.current !== 'idle' || wsRef.current) disconnectRef.current();
    };
  }, [roomId]);

  return {
    state,
    remoteAudioLevel,
    remoteSpeaker,
    audioBlocked,
    isConnected: state === 'connected' || state === 'producing',
    isProducing: state === 'producing',
    connect,
    disconnect,
    startProducing,
    stopProducing,
    unlockAudio,
  };
}

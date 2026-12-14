import dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.join(import.meta.dirname, '../server/.env') });

import * as mediasoup from 'mediasoup';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { logger, exitAfterFlush } from './logger.mts';
import { listenOrExplain, exitOnSignals } from './startup.mts';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import dns from 'node:dns';
import jwt from 'jsonwebtoken';
import url from 'node:url';
import { isLocalUnproxied, checkRoomMember, roomAccessNow } from './wsAccess.mts';
import { transportLabel, watchIceStart } from './transportLog.mts';
import { closingIsCurrent } from "./peerSocket.mts";
import { canAddTransport, sameDirectionToClose, MAX_TRANSPORTS_PER_PEER } from "./transportLimit.mts";

const JWT_SECRET = process.env.JWT_SECRET;

// --- Public IP auto-detection ---
function httpGet(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https") ? https : http;
    mod.get(url, { timeout: 5000 }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve(data.trim()));
    }).on("error", reject);
  });
}

function dnsLookup(): Promise<string> {
  return new Promise((resolve, reject) => {
    const resolver = new dns.Resolver();
    resolver.setServers(["208.67.222.222"]); // OpenDNS
    resolver.resolve4("myip.opendns.com", (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses[0]);
    });
  });
}

async function detectPublicIp(): Promise<string | null> {
  // 環境変数が明示されていればそれを使う
  const envIp = process.env.ANNOUNCED_IP || process.env.PUBLIC_IP;
  if (envIp) {
    logger.info(`Public IP (env): ${envIp}`);
    return envIp;
  }

  // 1. DNS で取得（最速・外部HTTP不要）
  try {
    const ip = await dnsLookup();
    logger.info(`Public IP (DNS): ${ip}`);
    return ip;
  } catch (e) {
    logger.warn("DNS lookup failed:", e instanceof Error ? e.message : String(e));
  }

  // 2. HTTP API フォールバック
  const apis = [
    "https://api.ipify.org",
    "https://ifconfig.me/ip",
    "https://icanhazip.com",
  ];
  for (const url of apis) {
    try {
      const ip = await httpGet(url);
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
        logger.info(`Public IP (${url}): ${ip}`);
        return ip;
      }
    } catch (e) {
      logger.warn(`${url} failed:`, e instanceof Error ? e.message : String(e));
    }
  }

  logger.warn("Could not detect public IP — external connections may fail");
  return null;
}

// --- Auto-detect network interfaces ---
function getListenInfos(publicIp: string | null): mediasoup.types.TransportListenInfo[] {
  const listenInfos: mediasoup.types.TransportListenInfo[] = [];
  const ifaces = os.networkInterfaces();

  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== "IPv4") continue;
      listenInfos.push({ protocol: "udp", ip: "0.0.0.0", announcedAddress: addr.address });
    }
  }

  // グローバル IP（自動検出 or 環境変数）
  if (publicIp) {
    listenInfos.push({ protocol: "udp", ip: "0.0.0.0", announcedAddress: publicIp });
    listenInfos.push({ protocol: "tcp", ip: "0.0.0.0", announcedAddress: publicIp });
  }

  // TCP fallback on loopback
  listenInfos.push({ protocol: "tcp", ip: "0.0.0.0", announcedAddress: "127.0.0.1" });

  console.log("Listen infos (auto-detected):");
  listenInfos.forEach((l) => logger.info(`  ${l.protocol.toUpperCase()} -> ${l.announcedAddress}`));

  return listenInfos;
}

// --- Config (listenInfos is set in main() after public IP detection) ---
interface RtcServerConfig {
  listenPort: number;
  mediasoup: {
    worker: mediasoup.types.WorkerSettings;
    router: { mediaCodecs: mediasoup.types.RouterRtpCodecCapability[] };
    webRtcTransport: {
      listenInfos: mediasoup.types.TransportListenInfo[];
      enableUdp: boolean;
      enableTcp: boolean;
      preferUdp: boolean;
    };
  };
}

const config: RtcServerConfig = {
  listenPort: Number(process.env.RTC_PORT) || 3100,
  mediasoup: {
    worker: {
      rtcMinPort: 10000,
      rtcMaxPort: 10100,
      logLevel: "warn",
    },
    router: {
      mediaCodecs: [
        {
          kind: "audio",
          mimeType: "audio/opus",
          clockRate: 48000,
          channels: 2,
        },
        {
          kind: "video",
          mimeType: "video/VP8",
          clockRate: 90000,
          parameters: { "x-google-start-bitrate": 1000 },
        },
      ],
    },
    webRtcTransport: {
      listenInfos: [], // populated in main()
      enableUdp: true,
      enableTcp: true,
      preferUdp: true,
    },
  },
};

// --- State ---
let worker!: mediasoup.types.Worker;
let router!: mediasoup.types.Router;

interface Peer {
  ws: WebSocket | null;
  transports: Record<string, mediasoup.types.WebRtcTransport | mediasoup.types.PlainTransport>;
  producers: Record<string, mediasoup.types.Producer>;
  consumers: Record<string, mediasoup.types.Consumer>;
  reconnectTimer?: NodeJS.Timeout | null;
  /** ★ 改善ループ 163: 作っている途中 (await の間) の通り道の数。上限の確かめに入れる */
  pendingTransports?: number;
}
type Room = Map<string, Peer>;

// ★ #686 transport id → 「誰の/向き」 (記録の印。閉じたら消す)
const transportTags = new Map<string, string>();

// rooms: roomId -> Map<peerId, { ws, transports, producers, consumers }>
const rooms = new Map<string, Room>();

// --- mediasoup setup ---
async function startMediasoup(): Promise<void> {
  worker = await mediasoup.createWorker(config.mediasoup.worker);
  worker.on("died", () => {
    logger.error("mediasoup Worker died, exiting...");
    process.exit(1);
  });
  router = await worker.createRouter({ mediaCodecs: config.mediasoup.router.mediaCodecs });
  console.log("mediasoup Router created");
}

// --- Transport helpers ---
// ★ #686 記録に「誰の・送りか受けか」を添える (transport の id だけでは、どの端末のどちら向きか分けられなかった)
async function createWebRtcTransport(label = "?/?"): Promise<mediasoup.types.WebRtcTransport> {
  const transport = await router.createWebRtcTransport(config.mediasoup.webRtcTransport as mediasoup.types.WebRtcTransportOptions);
  const tag = `${transport.id.slice(0, 8)} ${label}`;
  transportTags.set(transport.id, label);

  transport.on("icestatechange", (iceState) => {
    logger.info(`  [transport ${tag}] ICE: ${iceState}`);
  });
  transport.on("dtlsstatechange", (dtlsState) => {
    logger.info(`  [transport ${tag}] DTLS: ${dtlsState}`);
  });
  transport.on("iceselectedtuplechange", (tuple) => {
    logger.info(`  [transport ${tag}] selected: ${tuple.protocol.toUpperCase()} ${tuple.localAddress}:${tuple.localPort} <-> ${tuple.remoteIp}:${tuple.remotePort}`);
  });
  transport.observer.on("close", () => transportTags.delete(transport.id));

  return transport;
}

// --- Room / Peer management ---
function getRoom(roomId: string): Room {
  if (!rooms.has(roomId)) rooms.set(roomId, new Map());
  return rooms.get(roomId)!;
}

function createPeer(roomId: string, peerId: string, ws: WebSocket): void {
  const room = getRoom(roomId);
  room.set(peerId, { ws, transports: {}, producers: {}, consumers: {} });
}

function removePeer(roomId: string, peerId: string): void {
  const room = rooms.get(roomId);
  if (!room) return;
  const peer = room.get(peerId);
  if (!peer) return;
  for (const transport of Object.values(peer.transports)) transport.close();
  room.delete(peerId);
  if (room.size === 0) rooms.delete(roomId);
}

function getRoomPeers(roomId: string | null): Room {
  if (roomId === null) return new Map();
  return rooms.get(roomId) || new Map();
}

// --- JWT authentication for WebSocket ---
interface WsAuthUser {
  id: string;
  /** 本体にメンバーかを聞くときに使う本人の鍵 */
  token: string;
}

// ★ D (2026-10-26): 部屋のメンバーかは本体に聞く (rtc-server は DB を持たない)
const TEALUS_API_URL = process.env.TEALUS_API_URL || `http://127.0.0.1:${process.env.PORT || 3000}`;
/** 12-13 フォーム 11: 通話の途中で部屋にいてよいかを本体に聞き直す間隔 (外した・無効にしてから切れるまで最長この長さ) */
const ROOM_RECHECK_MS = 30_000;

function authenticateWs(req: http.IncomingMessage): WsAuthUser | null {
  const parsed = url.parse(req.url!, true);
  const token = parsed.query.token;
  if (!token || typeof token !== 'string' || !JWT_SECRET) {
    // 認証なし — 同じマシンから直接のときだけ、クライアント側の peerId を使う (handleWebSocket)
    return null;
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as { id: string };
    return { id: decoded.id, token };
  } catch (e) {
    logger.warn("JWT verification failed:", e instanceof Error ? e.message : String(e));
    return null;
  }
}

// --- Keepalive-augmented WebSocket ---
interface KeepaliveSocket extends WebSocket {
  isAlive?: boolean;
}

// --- クライアント → サーバー シグナリングメッセージ ---
interface ClientMessage {
  type: string;
  peerId?: string;
  roomId?: string;
  direction?: 'send' | 'recv';
  transportId?: string;
  dtlsParameters?: mediasoup.types.DtlsParameters;
  kind?: mediasoup.types.MediaKind;
  rtpParameters?: mediasoup.types.RtpParameters;
  producerId?: string;
  rtpCapabilities?: mediasoup.types.RtpCapabilities;
  consumerId?: string;
  ssrc?: number;
}

interface ServerMessage {
  type: string;
  [key: string]: unknown;
}

// --- WebSocket signaling ---
function handleWebSocket(ws: WebSocket, req: http.IncomingMessage): void {
  // JWT 認証。★ 鍵が無い・壊れているのは、同じマシンから直接 (古い読み上げの送り) のときだけ通す (D、2026-10-26)
  const user = authenticateWs(req);
  if (!user && !isLocalUnproxied(req)) {
    logger.warn(`[WS] 鍵の無い接続を断りました from=${req.socket.remoteAddress}`);
    ws.close(4401, 'unauthorized');
    return;
  }
  let peerId: string | null = user?.id || null;
  let roomId: string | null = null;

  // ★ 12-13 フォーム 11: 通話の途中で部屋から外された・無効にされた人を切る。入るときにしか確かめておらず、
  //   本人が切るまで通話・トランシーバーが続いた。本体が「いない」と答えたときだけ切る (届かないときは切らない、wsAccess.mts)
  let recheckTimer: NodeJS.Timeout | null = null;
  const startRecheck = () => {
    if (!user || recheckTimer) return;
    recheckTimer = setInterval(async () => {
      if (!roomId || !peerId || ws.readyState !== WebSocket.OPEN) return;
      const r = await roomAccessNow(TEALUS_API_URL, user.token, roomId);
      if (r !== 'removed' || !roomId || !peerId) return;
      logger.info(`[WS] 部屋にいられなくなったので切ります: ${peerId} -> room ${roomId}`);
      const room = getRoomPeers(roomId);
      if (room.get(peerId)?.ws === ws) {
        for (const [otherId, otherPeer] of room) {
          if (otherId !== peerId && otherPeer.ws) send(otherPeer.ws, { type: "peerLeft", peerId });
        }
        removePeer(roomId, peerId);
      }
      send(ws, { type: "error", message: "この部屋のメンバーではなくなりました" });
      ws.close(4403, 'removed');
    }, ROOM_RECHECK_MS);
    recheckTimer.unref?.();
  };

  // keepalive
  const aliveWs = ws as KeepaliveSocket;
  aliveWs.isAlive = true;
  aliveWs.on("pong", () => { aliveWs.isAlive = true; });

  ws.on("error", (err) => {
    logger.error(`[WS error] ${err.message}`);
  });

  ws.on("message", async (raw) => {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw.toString()) as ClientMessage;
    } catch {
      return;
    }

    logger.info(`[${peerId || "?"}] <- ${msg.type}`);
    try {
      switch (msg.type) {
        case "join": {
          // ★ D (2026-10-26): ログインした人は、その部屋のメンバーのときだけ入れる
          if (user && !(await checkRoomMember(TEALUS_API_URL, user.token, String(msg.roomId ?? '')))) {
            logger.warn(`[WS] メンバーでない部屋への参加を断りました: ${user.id} -> room ${msg.roomId}`);
            send(ws, { type: "error", message: "この部屋のメンバーではありません" });
            ws.close(4403, 'forbidden');
            return;
          }
          // ★ 改善ループ 167: ログインした人は必ず自分の id (退出で peerId が空になったあと、画面の送る peerId を名乗れた)
          peerId = user?.id || peerId || msg.peerId || null;
          roomId = msg.roomId || "default";
          const existingRoom = getRoomPeers(roomId);
          const existingPeer = existingRoom.get(peerId!);

          if (existingPeer) {
            // 再接続: 既存ピアの WebSocket を差し替え、タイマーをキャンセル
            logger.info(`Peer rejoined: ${peerId} -> room ${roomId}`);
            if (existingPeer.reconnectTimer) {
              clearTimeout(existingPeer.reconnectTimer);
              existingPeer.reconnectTimer = null;
            }
            existingPeer.ws = ws;
            send(ws, { type: "joined", routerRtpCapabilities: router.rtpCapabilities, rejoined: true });
          } else {
            // 新規参加
            createPeer(roomId, peerId!, ws);
            logger.info(`Peer joined: ${peerId} -> room ${roomId}`);
            send(ws, { type: "joined", routerRtpCapabilities: router.rtpCapabilities });
          }
          startRecheck();
          break;
        }

        case "createTransport": {
          // ★ 改善ループ 158: 参加の前に来たら通り道を作らない (以前は作ったあとに peer が無くて落ち、通り道が閉じられずに残った)
          const peer = roomId && peerId ? getRoomPeers(roomId).get(peerId) : undefined;
          if (!peer) {
            send(ws, { type: "error", message: "not joined" });
            break;
          }
          // ★ フォーム 9 番 A (12-12): 1 人の通り道は 4 本まで (全社で 101 個の口を分け合っている。transportLimit.mts)
          if (!canAddTransport(peer.transports, peer.pendingTransports ?? 0)) {
            logger.warn(`[WS] 通り道が上限 (${MAX_TRANSPORTS_PER_PEER} 本) なので断りました: ${peerId}`);
            send(ws, { type: "error", message: "too many transports" });
            break;
          }
          // ★ 改善ループ 163: 作っている途中も数える (await の間に来た分が素通りしていた)
          peer.pendingTransports = (peer.pendingTransports ?? 0) + 1;
          let transport: mediasoup.types.WebRtcTransport;
          try {
            transport = await createWebRtcTransport(transportLabel(peerId, msg.direction));
          } finally {
            peer.pendingTransports = Math.max(0, (peer.pendingTransports ?? 1) - 1);
          }
          // ★ 改善ループ 164: 作っている間に peer が消えた (すぐ退出した) なら、載せずに閉じる (誰も閉じず口を使い続けた)
          if (getRoomPeers(roomId).get(peerId!) !== peer) { transport.close(); break; }
          transport.appData.direction = msg.direction;
          transport.appData.ws = ws;   // ★ 改善ループ 167: どの接続が作ったか (古い通り道を閉じるのは、その接続がもう無いときだけ)
          peer.transports[transport.id] = transport;
          transport.observer.once("close", () => { delete peer.transports[transport.id]; });   // ★ 閉じた通り道は数えない
          // ★ 改善ループ 163: つなぎ直しで作り直したら、同じ向きの古い通り道を閉じる (残ると上限に当たり入れなくなった)
          // ★★ 改善ループ 167: 作った接続がまだ開いている (同じ人が別の端末・通話とトランシーバーで同じ部屋にいる) 通り道は閉じない。
          //   閉じると先にいた方の音が黙って止まった。閉じるのは接続が切れた後のつなぎ直しで残ったものだけ
          const stale = sameDirectionToClose(peer.transports, msg.direction, transport.id).filter((id) => {
            const w = peer.transports[id]?.appData?.ws as WebSocket | undefined;
            return !w || w.readyState !== WebSocket.OPEN;
          });
          for (const oldId of stale) {
            logger.info(`[WS] 同じ向きの古い通り道を閉じます: ${oldId.slice(0, 8)} (${transportLabel(peerId, msg.direction)})`);
            peer.transports[oldId]?.close();
          }

          send(ws, {
            type: "transportCreated",
            direction: msg.direction,
            params: {
              id: transport.id,
              iceParameters: transport.iceParameters,
              iceCandidates: transport.iceCandidates,
              dtlsParameters: transport.dtlsParameters,
            },
          });
          break;
        }

        case "connectTransport": {
          const room = getRoomPeers(roomId);
          const peer = room.get(peerId!)!;
          const transport = peer.transports[msg.transportId!] as mediasoup.types.WebRtcTransport;
          await transport.connect({ dtlsParameters: msg.dtlsParameters! });
          send(ws, { type: "transportConnected", transportId: msg.transportId });
          // ★ #686 つながらなかった通り道は ICE のイベントが出ないので、見張って 1 行残す
          watchIceStart(transport, `${transport.id.slice(0, 8)} ${transportTags.get(transport.id) ?? "?/?"}`, (l) => logger.warn(l));
          break;
        }

        case "produce": {
          const room = getRoomPeers(roomId);
          const peer = room.get(peerId!)!;
          const transport = peer.transports[msg.transportId!];
          const producer = await transport.produce({
            kind: msg.kind!,
            rtpParameters: msg.rtpParameters!,
          });
          peer.producers[producer.id] = producer;
          producer.observer.once("close", () => { delete peer.producers[producer.id]; });   // ★ 改善ループ 163: 通り道ごと閉じたものを残さない

          send(ws, { type: "produced", producerId: producer.id, kind: msg.kind });

          // Notify other peers in the same room
          for (const [otherId, otherPeer] of room) {
            if (otherId === peerId) continue;
            if (otherPeer.ws) {
              send(otherPeer.ws, {
                type: "newProducer",
                producerId: producer.id,
                producerPeerId: peerId,
                kind: producer.kind,
              });
            }
          }
          break;
        }

        case "consume": {
          const room = getRoomPeers(roomId);
          const peer = room.get(peerId!)!;
          if (!router.canConsume({ producerId: msg.producerId!, rtpCapabilities: msg.rtpCapabilities! })) {
            send(ws, { type: "consumeFailed", producerId: msg.producerId });
            return;
          }

          const transport = peer.transports[msg.transportId!];
          if (!transport) {
            send(ws, { type: "consumeFailed", producerId: msg.producerId });
            return;
          }

          const consumer = await transport.consume({
            producerId: msg.producerId!,
            rtpCapabilities: msg.rtpCapabilities!,
            paused: true,
          });
          peer.consumers[consumer.id] = consumer;
          consumer.observer.once("close", () => { delete peer.consumers[consumer.id]; });   // ★ 改善ループ 163

          send(ws, {
            type: "consumed",
            consumerId: consumer.id,
            producerId: msg.producerId,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
          });
          break;
        }

        case "resumeConsumer": {
          const room = getRoomPeers(roomId);
          const peer = room.get(peerId!)!;
          const consumer = peer.consumers[msg.consumerId!];
          if (consumer) await consumer.resume();
          break;
        }

        case "leave": {
          // 意図的な退出 — 即座にクリーンアップ（再接続待ちなし）
          logger.info(`Peer leaving: ${peerId} from room ${roomId}`);
          const room = getRoomPeers(roomId);
          // ★ 改善ループ 163: 古い接続 (同じ人があとから別の端末・タブで入った) の退出では、新しい方の peer を外さない (close と同じ)
          const leavingPeer = room.get(peerId!);
          if (leavingPeer && !closingIsCurrent(leavingPeer.ws, ws)) {
            logger.info(`  古い接続からの退出なので peer は残します: ${peerId}`);
            peerId = null;
            roomId = null;
            break;
          }
          for (const [otherId, otherPeer] of room) {
            if (otherId === peerId) continue;
            if (otherPeer.ws) send(otherPeer.ws, { type: "peerLeft", peerId });
          }
          removePeer(roomId!, peerId!);
          peerId = null;
          roomId = null;
          break;
        }

        case "createPlainTransport": {
          // ★ フォーム 9 番 A (12-12): 参加の前は作らない・1 人 4 本まで (createTransport と同じ)
          const plainPeer = roomId && peerId ? getRoomPeers(roomId).get(peerId) : undefined;
          if (!plainPeer) {
            send(ws, { type: "error", message: "not joined" });
            break;
          }
          if (!canAddTransport(plainPeer.transports, plainPeer.pendingTransports ?? 0)) {
            logger.warn(`[WS] 通り道が上限 (${MAX_TRANSPORTS_PER_PEER} 本) なので断りました: ${peerId}`);
            send(ws, { type: "error", message: "too many transports" });
            break;
          }
          plainPeer.pendingTransports = (plainPeer.pendingTransports ?? 0) + 1;   // ★ 改善ループ 163 (createTransport と同じ)
          let transport: mediasoup.types.PlainTransport;
          try {
            transport = await router.createPlainTransport({
              listenIp: { ip: "0.0.0.0", announcedIp: "127.0.0.1" },
              rtcpMux: true,
              comedia: true, // 送信元 IP:port を自動検知
            });
          } finally {
            plainPeer.pendingTransports = Math.max(0, (plainPeer.pendingTransports ?? 1) - 1);
          }
          if (getRoomPeers(roomId).get(peerId!) !== plainPeer) { transport.close(); break; }   // ★ 改善ループ 164 (上と同じ)
          plainPeer.transports[transport.id] = transport;
          transport.observer.once("close", () => { delete plainPeer.transports[transport.id]; });   // ★ 閉じた通り道は数えない

          logger.info(`PlainTransport created: ${transport.id} -> ${transport.tuple.localIp}:${transport.tuple.localPort}`);
          send(ws, {
            type: "plainTransportCreated",
            id: transport.id,
            ip: transport.tuple.localIp,
            port: transport.tuple.localPort,
          });
          break;
        }

        case "plainProduce": {
          // PlainTransport 用の produce — RTP パラメータを直接指定
          const room = getRoomPeers(roomId);
          const peer = room.get(peerId!)!;
          const transport = peer.transports[msg.transportId!];
          if (!transport) {
            send(ws, { type: "error", message: "transport not found" });
            break;
          }

          const producer = await transport.produce({
            kind: "audio",
            rtpParameters: {
              codecs: [{
                mimeType: "audio/opus",
                payloadType: 100,
                clockRate: 48000,
                channels: 2,
                parameters: { minptime: 10, useinbandfec: 1 },
              }],
              encodings: [{ ssrc: msg.ssrc || 1111 }],
            },
          });
          peer.producers[producer.id] = producer;

          logger.info(`PlainTransport producer created: ${producer.id} (ssrc=${msg.ssrc || 1111})`);
          send(ws, { type: "produced", producerId: producer.id, kind: "audio" });

          // Notify other peers
          for (const [otherId, otherPeer] of room) {
            if (otherId === peerId) continue;
            if (otherPeer.ws) {
              send(otherPeer.ws, {
                type: "newProducer",
                producerId: producer.id,
                producerPeerId: peerId,
                kind: "audio",
              });
            }
          }
          break;
        }

        case "getProducers": {
          const room = getRoomPeers(roomId);
          const producers: Array<{ producerId: string; producerPeerId: string; kind: mediasoup.types.MediaKind }> = [];
          for (const [otherId, otherPeer] of room) {
            if (otherId === peerId) continue;
            for (const producer of Object.values(otherPeer.producers)) {
              producers.push({
                producerId: producer.id,
                producerPeerId: otherId,
                kind: producer.kind,
              });
            }
          }
          send(ws, { type: "producers", producers });
          break;
        }
      }
    } catch (err) {
      logger.error(`Error handling message type=${msg.type}:`, err);
    }
  });

  ws.on("close", () => {
    if (recheckTimer) { clearInterval(recheckTimer); recheckTimer = null; }
    if (peerId && roomId) {
      const room = getRoomPeers(roomId);
      const peer = room.get(peerId);
      if (!peer) return;
      // ★ 改善ループ 162: つなぎ直したあとの古い接続の close では、新しい接続の peer を外さない
      if (!closingIsCurrent(peer.ws, ws)) return;

      logger.info(`Peer disconnected: ${peerId} from room ${roomId} (waiting 15s for reconnect)`);
      // 15秒間は再接続を待つ（トランスポートは維持）
      peer.ws = null;
      peer.reconnectTimer = setTimeout(() => {
        logger.info(`Peer timeout: ${peerId} from room ${roomId} — removing`);
        for (const [otherId, otherPeer] of getRoomPeers(roomId)) {
          if (otherId === peerId) continue;
          if (otherPeer.ws) send(otherPeer.ws, { type: "peerLeft", peerId });
        }
        removePeer(roomId!, peerId!);
      }, 15000);
    }
  });

}

function send(ws: WebSocket, msg: ServerMessage): void {
  logger.info(`  -> ${msg.type}`);
  ws.send(JSON.stringify(msg));
}

// --- HTTP + WS Server ---
async function main(): Promise<void> {
  // Public IP を自動検出してから mediasoup を起動
  const publicIp = await detectPublicIp();
  config.mediasoup.webRtcTransport.listenInfos = getListenInfos(publicIp);

  await startMediasoup();

  const app = express();
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Health check（認証不要）— server / agent-server からの reachability 検出用
  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      service: 'tealus-rtc-server',
      timestamp: new Date().toISOString(),
    });
  });

  app.use(express.static(path.join(import.meta.dirname, "public")));

  // Defensive: bundle.js (esbuild の output、通話 popup から script src で参照) が
  // 不在だと popup が「未接続」のまま固まる。npm postinstall で auto build されるが
  // 何らかの理由で削除された / build に失敗したケースの二重防御として loud warn。
  // signaling 自体は影響を受けないので fail-fast にはしない。
  const bundlePath = path.join(import.meta.dirname, "public", "bundle.js");
  if (!fs.existsSync(bundlePath)) {
    logger.error("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
    logger.error("public/bundle.js が存在しません。通話 popup が「未接続」のまま固まります。");
    logger.error("解決方法:");
    logger.error("  cd rtc-server");
    logger.error("  npm run build");
    logger.error("通常 npm install で自動 build されますが、build artifact が");
    logger.error("削除された / build に失敗した場合は手動実行が必要です。");
    logger.error("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  }

  const server = http.createServer(app);
  // ★ 改善ループ 160: 1 通の大きさに上限 (既定は 100 MiB。信号は数 KB〜rtpCapabilities で数十 KB)
  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 1024 * 1024 });
  wss.on("connection", handleWebSocket);

  // WebSocket keepalive — プロキシのアイドルタイムアウトを防ぐ
  const PING_INTERVAL = 30000; // 30秒
  setInterval(() => {
    wss.clients.forEach((ws) => {
      const client = ws as KeepaliveSocket;
      if (client.isAlive === false) {
        console.log("[keepalive] terminating dead connection");
        return client.terminate();
      }
      client.isAlive = false;
      client.ping();
    });
  }, PING_INTERVAL);

  // ★ 12-14: Ctrl+C で必ず終わる。mediasoup が SIGINT の受け手を付けるので、無いと Worker だけ閉じて口 3100 を持ったまま残った (startup.mts)
  exitOnSignals(process, (signal) => {
    logger.info(`${signal} を受けたので終わります`);
    exitAfterFlush(logger, 0, (c) => process.exit(c), 1000);
  });

  // ★ 12-14: 口が取れないときは WebSocketServer にも error が流れる。受け手が無いと案内を出す前に落ちていた (startup.mts)
  listenOrExplain(server, wss, config.listenPort, () => {
    logger.info(`Server running at http://localhost:${config.listenPort}`);
  }, (err) => {
    if (err.code === 'EADDRINUSE') {
      logger.error(`Port ${config.listenPort} は既に使用中です (古い rtc-server が残っていることが多い)。`);
      logger.error('既存のプロセスを停止してから再起動してください:');
      logger.error(`  Linux/Mac:  lsof -ti:${config.listenPort} | xargs kill -9`);
      logger.error(`  Windows:    netstat -ano | findstr :${config.listenPort}`);
      logger.error('              (PID 確認後 taskkill /F /PID <pid>)');
    } else {
      logger.error(`RTC Server start error: ${err.message}`);
    }
    exitAfterFlush(logger, 1);
  });
}

// ★ 12-14: 起動の途中 (mediasoup の起動など) で落ちたときも理由を記録に残す (以前は画面にしか出なかった)
main().catch((err: unknown) => {
  logger.error(`RTC Server start error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  exitAfterFlush(logger, 1);
});

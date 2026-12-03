/**
 * Tealus Bot - Polling Example
 * 定期的にメッセージをチェックして返信するシンプルなBot
 *
 * Usage: node scripts/bot-poll.ts
 */
import { requestJson } from './httpJson.ts';

const SERVER = 'http://localhost:3000';
const BOT_ID = 'Claude';
const BOT_PASS = '1234';
const POLL_INTERVAL = 3000; // 3秒ごと

interface Message {
  sender_id: string;
  sender_display_name: string;
  content?: string | null;
  created_at: string;
}

interface Room {
  id: string;
  name?: string | null;
  partner_display_name?: string | null;
}

interface LoginResponse {
  token?: string;
  user?: { id: string; display_name: string };
}

interface RoomsResponse {
  rooms?: Room[];
}

interface MessagesResponse {
  messages?: Message[];
}

let token: string | null = null;
let botUserId: string | null = null;
const lastChecked: Record<string, string> = {};  // roomId -> lastMessageId

// ★ リファクタリングループ 31: 呼び方は httpJson の 1 か所 (以前は問い合わせ部を捨てる・JSON でない応答で落ちる写しだった)
function apiCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  return requestJson<T>(SERVER, method, path, { body, token });
}

function generateReply(msg: Message): string | null {
  const text = (msg.content || '').toLowerCase();

  if (text.includes('こんにちは') || text.includes('hello')) {
    return `こんにちは、${msg.sender_display_name}さん！Tealus Botです。何かお手伝いできることはありますか？`;
  }
  if (text.includes('ありがとう')) {
    return 'どういたしまして！';
  }
  if (text.includes('時間') || text.includes('何時')) {
    return `現在の時刻は ${new Date().toLocaleTimeString('ja-JP')} です。`;
  }
  if (text.includes('?') || text.includes('？')) {
    return `なるほど、「${msg.content}」ですね。面白い質問です！`;
  }

  return null;
}

async function pollAndReply(): Promise<void> {
  try {
    const roomsData = await apiCall<RoomsResponse>('GET', '/api/rooms');
    if (!roomsData.rooms) return;

    for (const room of roomsData.rooms) {
      const msgs = await apiCall<MessagesResponse>('GET', `/api/rooms/${room.id}/messages?limit=5`);
      if (!msgs.messages || msgs.messages.length === 0) continue;

      // Messages are newest-first from API, reverse to process oldest first
      const messages = msgs.messages.reverse();
      const lastId = lastChecked[room.id];

      for (const msg of messages) {
        // Skip own messages
        if (msg.sender_id === botUserId) continue;
        // Skip already seen
        if (lastId && msg.created_at <= lastId) continue;

        console.log(`💬 [${room.name || room.partner_display_name}] ${msg.sender_display_name}: ${msg.content || '(メディア)'}`);

        const reply = generateReply(msg);
        if (reply) {
          // ★ 返すのはボットの投稿の口 (配信・通知・AI 通知が付く)。2026-12-04 までは /api/rooms/:id/messages で、
          //   配信も通知も無い「誰にも届かない投稿」になっていた (その口は今はスタンプだけ)
          await apiCall('POST', '/api/bot/push', { room_id: room.id, content: reply });
          console.log(`🤖 Reply: ${reply}`);
        }
      }

      // Remember last message timestamp
      lastChecked[room.id] = messages[messages.length - 1].created_at;
    }
  } catch (err) {
    console.error('Poll error:', err instanceof Error ? err.message : String(err));
  }
}

async function main(): Promise<void> {
  console.log('🤖 Tealus Bot starting...');

  // Login
  const login = await apiCall<LoginResponse>('POST', '/api/auth/login', { login_id: BOT_ID, password: BOT_PASS });
  if (!login.token || !login.user) {
    throw new Error('ログイン失敗。BOT_IDとBOT_PASSを確認してください。');
  }
  token = login.token;
  botUserId = login.user.id;
  console.log(`✅ Logged in as ${login.user.display_name}`);

  // Initialize last checked timestamps
  const roomsData = await apiCall<RoomsResponse>('GET', '/api/rooms');
  const rooms = roomsData.rooms || [];
  for (const room of rooms) {
    const msgs = await apiCall<MessagesResponse>('GET', `/api/rooms/${room.id}/messages?limit=1`);
    if (msgs.messages && msgs.messages.length > 0) {
      lastChecked[room.id] = msgs.messages[0].created_at;
    }
  }

  console.log(`📌 Monitoring ${rooms.length} rooms`);
  console.log(`⏱  Polling every ${POLL_INTERVAL / 1000}s`);
  console.log('   (Ctrl+C to stop)\n');

  // Start polling
  setInterval(pollAndReply, POLL_INTERVAL);
}

main().catch(console.error);

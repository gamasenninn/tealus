import { getToken, takeRefreshedToken, reportStatus } from './session';

export type AgentSettings =Record<string, unknown> & {
  max_turns?: number;
  context_messages?: number;
};

export interface McpConfig { [key: string]: unknown }

// ★ #590 inactive = 今の AI の経路で読まれていない項目とその理由 (画面はグレーアウトする)
export interface SettingsResponse { settings: AgentSettings; inactive?: Record<string, string>; light_backend?: string }
export interface McpConfigResponse { mcpConfig: McpConfig }
export interface EnvResponse { env: Record<string, string> }
export interface SystemPromptResponse { custom: string; default: string; isCustom: boolean }
export interface ServerLogEntry { timestamp: string; level: string; message: string }
export interface ServerLogsResponse { logs: ServerLogEntry[]; total: number; date: string }
export interface LogDatesResponse { dates: string[] }

export interface AgentRoomInfo {
  room_id: string;
  name?: string;
  type?: string;
  member_count?: number | string;
  enabled?: boolean;
  response_mode?: string;
  tts_model_uuid?: string;
}
export interface AgentRoomsResponse { rooms: AgentRoomInfo[] }

export interface RoomSettingsData {
  response_mode?: string;
  enabled?: boolean;
  tts_model_uuid?: string;
  /** ★ 2026-09-26: 読み上げエンジン ('' / 未設定 = 全体の設定に従う) */
  tts_engine?: string;
  /** ★ 2026-09-26: OpenAI / Gemini の声 (Aivis の声は tts_model_uuid) */
  tts_voice?: string;
  [key: string]: unknown;
}
export interface RoomSettingsResponse { settings: RoomSettingsData }

/** ★ 2026-09-26: GET /config/tts-options (一覧は agent-server の lib/ttsRoom.mts の 1 か所) */
export interface TtsVoice { id: string; name: string }
export interface TtsOptionsResponse {
  global_provider: string;
  room_override_effective: boolean;
  default_engine: string | null;
  engines: { id: string; label: string; available: boolean }[];
  voices: Record<string, TtsVoice[]>;
}
export interface RoomContentResponse { content: string }
export interface RoomMcpResponse { mcpConfig: McpConfig | null }

/**
 * Agent Server API クライアント
 * agent-server の設定ファイル読み書き用
 */
class AgentApiClient {
  baseUrl: string;

  constructor() {
    this.baseUrl = '/agent-api';
  }

  async request<T>(method: string, path: string, body: unknown = null): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const options: RequestInit = { method, headers };
    if (body) options.body = JSON.stringify(body);
    const res = await fetch(`${this.baseUrl}${path}`, options);
    takeRefreshedToken(res);       // ★ 鍵の決まりは本体の口と同じ (session.ts。製品評価 3)
    reportStatus(res.status, path);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      // ★ status も載せる (呼び出し側が「古い agent-server が知らない口 (404)」を見分ける、2026-12-03)
      throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
    }
    return res.json();
  }

  getSettings(): Promise<SettingsResponse> {
    return this.request('GET', '/config/settings');
  }

  updateSettings(settings: AgentSettings): Promise<unknown> {
    return this.request('PUT', '/config/settings', { settings });
  }

  getMcpConfig(): Promise<McpConfigResponse> {
    return this.request('GET', '/config/mcp');
  }

  updateMcpConfig(mcpConfig: McpConfig): Promise<unknown> {
    return this.request('PUT', '/config/mcp', { mcpConfig });
  }

  getTtsOptions(): Promise<TtsOptionsResponse> {
    return this.request('GET', '/config/tts-options');
  }

  getEnv(): Promise<EnvResponse> {
    return this.request('GET', '/config/env');
  }

  // ログ
  getLogs(date: string | null = null, limit = 100, offset = 0, level: string | null = null, q: string | null = null): Promise<ServerLogsResponse> {
    let url = `/logs?limit=${limit}&offset=${offset}`;
    if (date) url += `&date=${date}`;
    if (level) url += `&level=${level}`;
    if (q) url += `&q=${encodeURIComponent(q)}`;
    return this.request('GET', url);
  }
  getLogDates(): Promise<LogDatesResponse> {
    return this.request('GET', '/logs/dates');
  }
  getSystemPrompt(): Promise<SystemPromptResponse> {
    return this.request('GET', '/config/system-prompt');
  }
  updateSystemPrompt(content: string): Promise<unknown> {
    return this.request('PUT', '/config/system-prompt', { content });
  }

  // ルーム設定
  getRoomsList(): Promise<AgentRoomsResponse> {
    return this.request('GET', '/config/rooms');
  }
  /** ★ 2026-09-26: エージェントごとのルーム数 (一覧 getAgentRooms と同じ数え方) */
  getAgentRoomCounts(): Promise<{ counts: Record<string, number> }> {
    return this.request('GET', '/config/agent-room-counts');
  }

  getAgentRooms(agentId: string): Promise<AgentRoomsResponse> {
    return this.request('GET', `/config/rooms/${agentId}`);
  }
  getRoomSettings(roomId: string): Promise<RoomSettingsResponse> {
    return this.request('GET', `/config/room/${roomId}/settings`);
  }
  updateRoomSettings(roomId: string, settings: RoomSettingsData): Promise<unknown> {
    return this.request('PUT', `/config/room/${roomId}/settings`, { settings });
  }
  /** ★ 変えた項目だけ重ねて保存する (2026-12-03 構造改善 6-5)。null の項目は消す。重ねた後の全体が返る */
  patchRoomSettings(roomId: string, patch: Record<string, unknown>): Promise<RoomSettingsResponse> {
    return this.request('PATCH', `/config/room/${roomId}/settings`, { patch });
  }
  getRoomClaudeMd(roomId: string): Promise<RoomContentResponse> {
    return this.request('GET', `/config/room/${roomId}/claude-md`);
  }
  updateRoomClaudeMd(roomId: string, content: string): Promise<unknown> {
    return this.request('PUT', `/config/room/${roomId}/claude-md`, { content });
  }
  getRoomLightPrompt(roomId: string): Promise<RoomContentResponse> {
    return this.request('GET', `/config/room/${roomId}/light-prompt`);
  }
  updateRoomLightPrompt(roomId: string, content: string): Promise<unknown> {
    return this.request('PUT', `/config/room/${roomId}/light-prompt`, { content });
  }
  getRoomMcp(roomId: string): Promise<RoomMcpResponse> {
    return this.request('GET', `/config/room/${roomId}/mcp`);
  }
  updateRoomMcp(roomId: string, mcpConfig: McpConfig): Promise<unknown> {
    return this.request('PUT', `/config/room/${roomId}/mcp`, { mcpConfig });
  }
}

export const agentApi = new AgentApiClient();

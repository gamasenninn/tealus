import { useState, useEffect, useRef } from 'react';
import { api } from '../services/api';
import { agentApi } from '../services/agentApi';
import type { AgentStatsResponse, AgentLogsResponse, AgentLogContextResponse } from '../services/api';
import type { ServerLogsResponse } from '../services/agentApi';
import { getSocket } from '../services/socket';
import { latestOnly } from '../utils/latestOnly';
import { Activity, MessageSquare, ChevronLeft, ChevronRight, Terminal, RefreshCw, Search } from 'lucide-react';

interface MonitorEvent {
  time: string;
  type: string;
  detail: string;
}

interface AgentStatusEventPayload {
  display_name?: string;
  message?: string;
  status?: string;
}

interface MessageNewEventPayload {
  sender_display_name?: string;
  content?: string;
}

function Monitor() {
  const [tab, setTab] = useState('realtime');
  const [events, setEvents] = useState<MonitorEvent[]>([]);
  const [agentStats, setAgentStats] = useState<AgentStatsResponse | null>(null);
  const [logs, setLogs] = useState<AgentLogsResponse>({ messages: [], total: 0 });
  const [logPage, setLogPage] = useState(0);
  const [logDetail, setLogDetail] = useState<AgentLogContextResponse | null>(null);
  const [logRoomFilter, setLogRoomFilter] = useState('');
  const [serverLogs, setServerLogs] = useState<ServerLogsResponse>({ logs: [], total: 0, date: '' });
  const [srvLogDate, setSrvLogDate] = useState('');
  const [srvLogDates, setSrvLogDates] = useState<string[]>([]);
  const [srvLogLevel, setSrvLogLevel] = useState('');
  const [srvLogQuery, setSrvLogQuery] = useState('');
  // ★ #462 検索語は 300ms 間引いてから取り直す (以前は 1 文字ごとに、その日のログを agent-server が丸ごと読み直していた)
  const [srvLogQueryApplied, setSrvLogQueryApplied] = useState('');
  // ★ #462 最後に出した要求の応答だけを入れる (速く打つと古い検索語の応答が新しい結果を上書きしていた。画面の SearchPage と同じ)
  const serverLogsLatest = useRef(latestOnly());
  const [srvLogPage, setSrvLogPage] = useState(0);
  const [srvAutoRefresh, setSrvAutoRefresh] = useState(false);
  const autoRefreshRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const PAGE_SIZE = 20;
  const SRV_PAGE_SIZE = 100;

  // リアルタイムイベント
  useEffect(() => {
    const socket = getSocket();
    if (!socket) return;

    const handleAgentStatus = (data: AgentStatusEventPayload) => {
      setEvents(prev => [{
        time: new Date().toLocaleTimeString('ja-JP'),
        type: 'agent:status',
        detail: `${data.display_name}: ${data.message || data.status}`,
      }, ...prev].slice(0, 100));
    };

    const handleMessage = (data: MessageNewEventPayload) => {
      setEvents(prev => [{
        time: new Date().toLocaleTimeString('ja-JP'),
        type: 'message:new',
        detail: `${data.sender_display_name}: ${(data.content || '').slice(0, 80)}`,
      }, ...prev].slice(0, 100));
    };

    socket.on('agent:status', handleAgentStatus);
    socket.on('message:new', handleMessage);
    return () => {
      socket.off('agent:status', handleAgentStatus);
      socket.off('message:new', handleMessage);
    };
  }, []);

  // エージェント状態（リアルタイムタブ + 応答ログのルームフィルタ用）
  useEffect(() => {
    if (tab === 'realtime' || tab === 'logs') {
      api.getAgentStats().then(setAgentStats).catch(() => {});
    }
  }, [tab]);

  // 応答ログ
  useEffect(() => {
    if (tab === 'logs') {
      api.getAgentLogs(logPage * PAGE_SIZE, PAGE_SIZE, logRoomFilter || null)
        .then(setLogs).catch(() => {});
    }
  }, [tab, logPage, logRoomFilter]);

  // 応答ログ詳細
  const handleLogClick = async (messageId: string) => {
    try {
      const data = await api.getAgentLogContext(messageId);
      setLogDetail(data);
    } catch {}
  };

  // サーバーログ
  const fetchServerLogs = () => {
    serverLogsLatest.current(agentApi.getLogs(srvLogDate || null, SRV_PAGE_SIZE, srvLogPage * SRV_PAGE_SIZE, srvLogLevel || null, srvLogQueryApplied || null))
      .then((r) => { if (r.latest) setServerLogs(r.value); }).catch(() => {});
  };

  useEffect(() => {
    if (tab === 'serverLogs') {
      agentApi.getLogDates().then(d => setSrvLogDates(d.dates)).catch(() => {});
      fetchServerLogs();
    }
  }, [tab]);

  useEffect(() => {
    if (tab === 'serverLogs') fetchServerLogs();
  }, [srvLogDate, srvLogLevel, srvLogQueryApplied, srvLogPage]);

  useEffect(() => {
    const t = setTimeout(() => setSrvLogQueryApplied(srvLogQuery), 300);
    return () => clearTimeout(t);
  }, [srvLogQuery]);

  // 自動更新
  useEffect(() => {
    if (srvAutoRefresh && tab === 'serverLogs') {
      autoRefreshRef.current = setInterval(fetchServerLogs, 30000);
    }
    return () => { if (autoRefreshRef.current) clearInterval(autoRefreshRef.current); };
  }, [srvAutoRefresh, tab, srvLogDate, srvLogLevel, srvLogQueryApplied, srvLogPage]);

  const tabs = [
    { id: 'realtime', label: 'リアルタイム', icon: Activity },
    { id: 'logs', label: '応答ログ', icon: MessageSquare },
    { id: 'serverLogs', label: 'サーバーログ', icon: Terminal },
  ];

  return (
    <div className="page">
      <h2>モニタリング</h2>

      <div className="tabs">
        {tabs.map(t => (
          <button key={t.id} className={`tab ${tab === t.id ? 'active' : ''}`} onClick={() => setTab(t.id)}>
            <t.icon size={14} style={{ marginRight: 6 }} />
            {t.label}
          </button>
        ))}
      </div>

      {/* リアルタイム */}
      {tab === 'realtime' && (
        <>
          {agentStats?.contexts && (
            <div className="stat-cards" style={{ marginBottom: 16 }}>
              {agentStats.contexts.map(c => (
                <div key={c.id} className="stat-card" style={{ padding: 16 }}>
                  <div className="setting-label">{c.room_name || c.partner_display_name || 'DM'}</div>
                  <span className={`badge ${c.status === 'processing' ? 'active' : 'info'}`}>{c.status}</span>
                </div>
              ))}
            </div>
          )}
          <div className="monitor-feed">
            {events.length === 0 && <p className="empty">イベントを待機中...</p>}
            {events.map((e, i) => (
              <div key={i} className={`monitor-event`}>
                <span className="monitor-time">{e.time}</span>
                <span className={`monitor-type badge ${e.type === 'agent:status' ? 'active' : 'info'}`}>{e.type}</span>
                <span className="monitor-detail">{e.detail}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {/* 応答ログ */}
      {tab === 'logs' && (
        <>
          <div style={{ marginBottom: 16, display: 'flex', alignItems: 'center', gap: 12 }}>
            <label className="setting-label">ルームフィルタ:</label>
            <select value={logRoomFilter} onChange={e => { setLogRoomFilter(e.target.value); setLogPage(0); }} style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border)' }}>
              <option value="">全ルーム</option>
              {agentStats?.room_stats?.map(r => (
                <option key={r.room_id} value={r.room_id}>{r.room_name}</option>
              ))}
            </select>
            <button className="icon-btn" onClick={() => api.getAgentLogs(logPage * PAGE_SIZE, PAGE_SIZE, logRoomFilter || null).then(setLogs).catch(() => {})} title="更新">
              <RefreshCw size={14} />
            </button>
            <span className="setting-desc">{logs.total} 件</span>
          </div>

          <table className="data-table">
            <thead><tr><th>日時</th><th>ルーム</th><th>内容</th><th>タイプ</th></tr></thead>
            <tbody>
              {logs.messages.map(m => (
                <tr key={m.id} onClick={() => handleLogClick(m.id)} style={{ cursor: 'pointer' }}>
                  <td style={{ whiteSpace: 'nowrap' }}>{new Date(m.created_at).toLocaleString('ja-JP')}</td>
                  <td>{m.room_name}</td>
                  <td style={{ maxWidth: 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.content || `(${m.type})`}</td>
                  <td><span className={`badge ${m.type === 'text' ? 'info' : 'active'}`}>{m.type}</span></td>
                </tr>
              ))}
              {logs.messages.length === 0 && <tr><td colSpan={4} className="empty">ログなし</td></tr>}
            </tbody>
          </table>

          <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 16, marginTop: 16 }}>
            <button className="icon-btn" onClick={() => setLogPage(p => Math.max(0, p - 1))} disabled={logPage === 0}>
              <ChevronLeft size={16} />
            </button>
            <span className="setting-desc">ページ {logPage + 1} / {Math.max(1, Math.ceil(logs.total / PAGE_SIZE))}</span>
            <button className="icon-btn" onClick={() => setLogPage(p => p + 1)} disabled={(logPage + 1) * PAGE_SIZE >= logs.total}>
              <ChevronRight size={16} />
            </button>
          </div>
        </>
      )}

      {/* サーバーログ */}
      {tab === 'serverLogs' && (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginBottom: 16, alignItems: 'center' }}>
            <select value={srvLogDate} onChange={e => { setSrvLogDate(e.target.value); setSrvLogPage(0); }} style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border)' }}>
              <option value="">今日</option>
              {srvLogDates.map(d => <option key={d} value={d}>{d}</option>)}
            </select>

            <div style={{ display: 'flex', gap: 4 }}>
              {['', 'error', 'warn', 'info', 'debug'].map(lv => (
                <button key={lv} className={`badge ${srvLogLevel === lv ? 'active' : 'info'}`}
                  style={{ cursor: 'pointer', padding: '4px 10px', border: 'none' }}
                  onClick={() => { setSrvLogLevel(lv); setSrvLogPage(0); }}>
                  {lv || 'ALL'}
                </button>
              ))}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <Search size={14} />
              <input value={srvLogQuery} onChange={e => { setSrvLogQuery(e.target.value); setSrvLogPage(0); }}
                placeholder="キーワード検索" style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border)', fontSize: 13, width: 200 }} />
            </div>

            <button className="icon-btn" onClick={fetchServerLogs} title="更新">
              <RefreshCw size={14} />
            </button>

            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
              <input type="checkbox" checked={srvAutoRefresh} onChange={e => setSrvAutoRefresh(e.target.checked)} />
              自動更新
            </label>

            <span className="setting-desc">{serverLogs.total} 件</span>
          </div>

          <div className="monitor-feed" style={{ maxHeight: 'calc(100vh - 300px)' }}>
            {serverLogs.logs.length === 0 && <p className="empty">ログなし</p>}
            {serverLogs.logs.map((log, i) => (
              <div key={i} className="monitor-event">
                <span className="monitor-time">{log.timestamp}</span>
                <span className={`badge log-${log.level}`} style={{ minWidth: 50, textAlign: 'center' }}>{log.level}</span>
                <span className="monitor-detail" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{log.message}</span>
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 16, marginTop: 16 }}>
            <button className="icon-btn" onClick={() => setSrvLogPage(p => Math.max(0, p - 1))} disabled={srvLogPage === 0}>
              <ChevronLeft size={16} />
            </button>
            <span className="setting-desc">ページ {srvLogPage + 1} / {Math.max(1, Math.ceil(serverLogs.total / SRV_PAGE_SIZE))}</span>
            <button className="icon-btn" onClick={() => setSrvLogPage(p => p + 1)} disabled={(srvLogPage + 1) * SRV_PAGE_SIZE >= serverLogs.total}>
              <ChevronRight size={16} />
            </button>
          </div>
        </>
      )}
      {/* 応答詳細モーダル */}
      {logDetail && (
        <div className="modal-overlay" onClick={() => setLogDetail(null)}>
          <div className="log-detail-modal" onClick={e => e.stopPropagation()}>
            <h3>応答詳細</h3>
            <div className="log-detail-section">
              <div className="log-detail-label">質問</div>
              {logDetail.question ? (
                <div className="log-detail-content question">
                  <div className="log-detail-meta">{logDetail.question.sender_display_name} — {new Date(logDetail.question.created_at).toLocaleString('ja-JP')}</div>
                  <div>{logDetail.question.content || `(${logDetail.question.type})`}</div>
                </div>
              ) : (
                <div className="log-detail-content empty">質問が見つかりません</div>
              )}
            </div>
            <div className="log-detail-section">
              <div className="log-detail-label">応答</div>
              <div className="log-detail-content response">
                <div className="log-detail-meta">{logDetail.response.room_name} — {new Date(logDetail.response.created_at).toLocaleString('ja-JP')}</div>
                <div style={{ whiteSpace: 'pre-wrap' }}>{logDetail.response.content || `(${logDetail.response.type})`}</div>
              </div>
            </div>
            <button className="save-btn" style={{ width: '100%', justifyContent: 'center' }} onClick={() => setLogDetail(null)}>閉じる</button>
          </div>
        </div>
      )}
    </div>
  );
}

export default Monitor;

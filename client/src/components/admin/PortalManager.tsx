import { useState, useEffect } from 'react';
import { api } from '../../services/api';
import { useBusy } from '../../hooks/useBusy';
import { useConfirm } from '../../stores/confirmStore';
import ContextMenu, { type ContextMenuItem, type ContextMenuState } from '../chat/ContextMenu';
import { Pencil, Trash2 } from 'lucide-react';
import type { PortalLink } from '../../types';

// server 応答は is_active を含む (types.ts の PortalLink には未定義)
type PortalLinkRow = PortalLink & { is_active?: boolean };


function PortalManager() {
  const confirm = useConfirm();
  const [links, setLinks] = useState<PortalLinkRow[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const [formTitle, setFormTitle] = useState('');
  const [formUrl, setFormUrl] = useState('');
  const [formIcon, setFormIcon] = useState('');
  // #607 開くときに Tealus の通行証を添える (docs/11 §5.4)
  const [formPass, setFormPass] = useState(false);

  useEffect(() => { loadLinks(); }, []);

  const loadLinks = async () => {
    try {
      const data = await api.getAdminPortalLinks();
      setLinks(data.links as PortalLinkRow[]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const resetForm = () => {
    setFormTitle('');
    setFormUrl('');
    setFormIcon('');
    setFormPass(false);
  };

  // ★ 改善ループ 151: 送っている間は 2 回目を受けない (登録を 2 回送ると同じリンクが 2 つ並んだ)
  const [saving, runSave] = useBusy();
  const handleSubmit = (e: React.FormEvent) => { e.preventDefault(); void runSave(submit); };
  const submit = async () => {
    setError('');
    try {
      const data: Partial<PortalLink> = { title: formTitle, url: formUrl, icon: formIcon || null, pass: formPass };
      if (editingId) {
        await api.updatePortalLink(editingId, data);
      } else {
        await api.createPortalLink(data);
      }
      setShowForm(false);
      setEditingId(null);
      resetForm();
      await loadLinks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEdit = (link: PortalLinkRow) => {
    setFormTitle(link.title);
    setFormUrl(link.url);
    setFormIcon(link.icon || '');
    setFormPass(link.pass === true);
    setEditingId(link.id);
    setShowForm(true);
  };

  const handleDelete = async (link: PortalLinkRow) => {
    const ok = await confirm({
      body: `「${link.title}」を削除しますか？`,
      okLabel: '削除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deletePortalLink(link.id);
      await loadLinks();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <div className="admin-section-header">
        <h2>ポータルリンク管理</h2>
        <button className="admin-create-btn" onClick={() => { setShowForm(true); setEditingId(null); resetForm(); }}>
          + リンク追加
        </button>
      </div>

      {error && <div className="admin-error">{error}</div>}

      {showForm && (
        <div className="admin-modal-overlay" onClick={() => setShowForm(false)}>
          <div className="admin-modal" onClick={e => e.stopPropagation()}>
            <h3>{editingId ? 'リンク編集' : 'リンク登録'}</h3>
            <form onSubmit={handleSubmit}>
              <div className="form-group">
                <label>タイトル *</label>
                <input type="text" value={formTitle} onChange={e => setFormTitle(e.target.value)} placeholder="勤怠システム" required />
              </div>
              <div className="form-group">
                <label>URL *</label>
                <input type="url" value={formUrl} onChange={e => setFormUrl(e.target.value)} placeholder="https://example.com" required />
              </div>
              <div className="form-group">
                <label>アイコン（絵文字、任意）</label>
                <input type="text" value={formIcon} onChange={e => setFormIcon(e.target.value)} placeholder="📋" />
              </div>
              <div className="form-group">
                <label title="相手のサイトと取り決めがあるときだけ効きます。ログイン中の人 (ゲストと機械を除く) はパスワードなしで開けます">
                  <input type="checkbox" checked={formPass} onChange={e => setFormPass(e.target.checked)} /> Tealus の通行証を添える
                </label>
              </div>
              <div className="form-actions">
                <button type="submit" className="admin-create-btn" disabled={saving}>{editingId ? '更新' : '登録'}</button>
                <button type="button" className="admin-cancel-btn" onClick={() => { setShowForm(false); setEditingId(null); }}>キャンセル</button>
              </div>
            </form>
          </div>
        </div>
      )}

      <div className="admin-user-list">
        <table>
          <thead>
            <tr>
              <th>タイトル</th>
              <th>URL</th>
              <th>状態</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {links.length === 0 ? (
              <tr><td colSpan={4} style={{ textAlign: 'center', color: '#999', padding: '24px' }}>ポータルリンクが登録されていません</td></tr>
            ) : (
              links.map(l => (
                <tr key={l.id} className={!l.is_active ? 'inactive-row' : ''}>
                  <td>{l.icon && `${l.icon} `}{l.title}</td>
                  <td style={{ wordBreak: 'break-all', maxWidth: '200px' }}>{l.url}</td>
                  <td>
                    <span className={`status-badge ${l.is_active ? 'active' : 'inactive'}`}>
                      {l.is_active ? '有効' : '無効'}
                    </span>
                    {l.pass && <span className="status-badge active" title="Tealus の通行証を添える">通行証</span>}
                  </td>
                  <td className="admin-actions">
                    <button className="kebab-btn" onClick={(e) => {
                      setContextMenu({
                        x: e.clientX, y: e.clientY,
                        items: [
                          { icon: <Pencil size={16} />, label: '編集', onClick: () => handleEdit(l) },
                          { icon: <Trash2 size={16} />, label: '削除', onClick: () => handleDelete(l), danger: true },
                        ],
                      });
                    }}>⋮</button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {contextMenu && (
        <ContextMenu
          items={contextMenu.items}
          position={{ x: contextMenu.x, y: contextMenu.y }}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
}

export default PortalManager;

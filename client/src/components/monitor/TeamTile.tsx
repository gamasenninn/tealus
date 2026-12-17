/**
 * 班の便の札 (docs/19 §4.5、12-17 19:34 小野さん OK)。カードと詳細で同じものを使う
 */
import { teamState, teamGroup, relTime, type TeamItem } from './cardsLogic';
/** 班の便の札 (カードと詳細で同じもの)。mini = カード用 (名前と色の印だけ、残りは乗せると出る) */
export function TeamTile({ t, now, mini = false }: { t: TeamItem; now: number; mini?: boolean }) {
  const st = teamState(t.state);
  const g = teamGroup(t);
  const ago = relTime(t.since, now);
  const pending = t.pending > 0 ? `新着 ${t.pending}` : '';
  const tip = [t.name, st.label, ago, pending].filter(Boolean).join(' · ');
  return (
    <div className={`team-tile ${g === 'problem' ? `bad ${st.dot}` : g}`} title={tip}>
      <i className={`dot ${st.dot}`} />
      <span className="team-name">{t.name}</span>
      {!mini && <>
        <span className={`team-state${g === 'problem' ? ' warn-text' : ''}`}>{st.label}{pending ? ` · ${pending}` : ''}</span>
        <span className="team-ago muted">{ago}</span>
      </>}
    </div>
  );
}

/**
 * npm run lh の前読み (node --import)。logger が作られる前に、記録の名前を lh にする (lh-YYYY-MM-DD.log)。
 * ★ 何も import しない。ESM は import を先に評価するので、run.mts の本文で立てると間に合わない (docs/05 §2a)
 */
process.env.AGENT_LOG_NAME = 'lh';

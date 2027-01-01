/**
 * モデルの既定値 (2027-01-01)。★ config.mts と doctor が同じ値を見るための 1 か所。
 *
 * ★ config.mts は読み込んだだけで dotenv・codex の版の確認・ログが走るので、doctor からは読まない。
 *   既定の文字列だけをここに分けた (doctor が env の生の値で照合していて、未設定のとき
 *   実際に使われる既定を見ていなかった)。★★ 既定を変えるときはここだけを変える。
 */

/**
 * Light / Router の既定。★ わざと API key 経路 (LIGHTV2_AUTH 未設定・Router) の既定にしてある。
 * ChatGPT アカウント (LIGHTV2_AUTH=subscription) では mini は使えないので AGENT_LIGHT_MODEL を設定すること。
 */
export const DEFAULT_AGENT_LIGHT_MODEL = 'gpt-5.4-mini';
export const DEFAULT_AGENT_ROUTER_MODEL = 'gpt-5.4-mini';

/** Deep (codex) の既定。★ 2027-01-01 に gpt-5.6-sol が外され gpt-6.2-sol に (codex 0.177.4 で実測) */
export const DEFAULT_AGENT_DEEP_CODEX_MODEL = 'gpt-6.2-sol';

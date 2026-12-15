# Tealus agent-server (#188 Phase A)
#
# Single-stage build。client / dashboard のような静的 build はないので
# 軽量な構成。webhook 受信と AI エージェント (Light / Deep) を担う。
#
# 起動: src/index.js (config.js 内の load 時 logging で起動構成を確認可)
#
# 注: claude CLI (Deep agent 用) は Docker image に含めない。
# Tier 2 (Claude MAX 契約者) は claude CLI を host 側 or 別途 install する想定。
# 検出ロジックは config.js (#186) で graceful disable 対応済み。
#
# build 方法 (project root から):
#   docker build -f agent-server/Dockerfile -t tealus-agent-server .

FROM node:24-alpine AS runtime
WORKDIR /app
# ★ #558 AI の道具 (tealus-mcp) は npx -y github:gamasenninn/tealus-mcp#… で取ってくる (lightV2 / deep / roomMcpManager)。
#   git が無いと npm が spawn git ENOENT で落ち、Docker の中では AI が Tealus の道具を使えなかった
RUN apk add --no-cache git

# agent-server deps (production only)
COPY agent-server/package*.json ./agent-server/
RUN cd agent-server && npm ci --omit=dev

# agent-server source
COPY agent-server/ ./agent-server/
# ★ #555 起動時に相対 import で読む agent-server の外のファイル。無いと ERR_MODULE_NOT_FOUND で起動しない。
#   2026-12-15 (構造の見直し 17) からは shared/ だけ (それまでは本体の 2 ファイルを名指しで写していた)。
#   増えたら __tests__/unit/dockerImageFiles.test.mts と server/__tests__/unit/sharedDir.test.mts が落ちる
COPY shared/ ./shared/

WORKDIR /app/agent-server
EXPOSE 4000

CMD ["node", "src/index.mts"]

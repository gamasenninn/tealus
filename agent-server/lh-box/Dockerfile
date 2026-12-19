# LH のシェルの箱 (docs/18 §4.8)。ハーネスが ③ の 1 回ずつを `docker run --rm` で動かす中身。
# - 部品の版は uv.lock で固定する。uv が動くのは作るときだけ (箱はネットを切って動かすので、依頼のたびには何も入れない)
# - 増やすのは「部品が足りなくて失敗した依頼」が記録に出たときだけ。人が中身を見て pyproject.toml を直し、uv lock して作り直す
# 作り方: docker build -t tealus-lh-box:1 agent-server/lh-box
FROM python:3.12-slim

# 日本語の字 (グラフ・スライドの字化けを防ぐ)
RUN apt-get update \
 && apt-get install -y --no-install-recommends fonts-ipaexfont-gothic \
 && rm -rf /var/lib/apt/lists/*

# uv.lock から版を固定して入れる (ハッシュも突き合わせる)。uv は入れた後に消す
COPY pyproject.toml uv.lock /tmp/box/
RUN pip install --no-cache-dir uv==0.7.13 \
 && cd /tmp/box \
 && uv export --frozen --no-dev --no-emit-project --format requirements-txt -o /tmp/box/req.txt \
 && pip install --no-cache-dir --require-hashes -r /tmp/box/req.txt \
 && pip uninstall -y uv \
 && rm -rf /tmp/box

# 管理者でない利用者 (uid 1000) で動かす。グラフの設定は書ける /tmp へ (箱の中は読むだけで動かす)
RUN useradd -u 1000 -m box
ENV MPLCONFIGDIR=/tmp/mpl

# ★ 12-19 案 A (小野さん「A,B,C とも」): グラフの字を最初から日本語の字にする。10 問の 3 で Gemma 26B が字を決めずに描き、日本語が □ になった
# (字は入っていたが、matplotlib の既定は DejaVu Sans)。- の字が □ にならないよう、マイナスはふつうの - で描く
COPY matplotlibrc /etc/matplotlibrc
ENV MATPLOTLIBRC=/etc/matplotlibrc
USER 1000:1000
WORKDIR /work
CMD ["python3"]

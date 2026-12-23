/**
 * ★ 12-23 手元のモデルの門 (docs/18 §6.11、fable 監査 42 周目の直すべき 2)
 *
 * router (--models-max 1) は、別のモデルの頼みが来ると今のモデルが空いた隙に入れ替える
 * (12-23 実測: 動いている頼みは切らずに待つが、終わると「evicting idle LRU ... for a queued request」)。
 * LH の 1 便はモデルを何度も呼ぶので、文字の便と画像の便が重なると段ごとに入れ替え (7〜20 秒) が起きうる。
 * → 同じモデルの便は一緒に通し、違うモデルの便は今のモデルの便が全部終わるまで待たせる。
 *   待っている便がいる間は、後から来た便も (同じモデルでも) 並ばせる (待っている側を飢えさせない)。
 * ★ 使うのは LH_LOCAL_VISION_MODEL があるときだけ (モデルが 1 つなら門は要らない)
 */
export class ModelGate {
  private current: string | null = null;
  private active = 0;
  private waiters: Array<{ model: string; resolve: (release: () => void) => void }> = [];

  /** 通れるまで待ち、放す関数を返す (放すのは 1 回だけ効く) */
  acquire(model: string): Promise<() => void> {
    if ((this.current === null || this.current === model) && this.waiters.length === 0) {
      this.current = model;
      this.active++;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve) => { this.waiters.push({ model, resolve }); });
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      if (this.active > 0) return;
      this.current = null;
      this.drain();
    };
  }

  /** 先頭で待っている便のモデルに替え、同じモデルで待っている便をまとめて通す */
  private drain(): void {
    if (!this.waiters.length) return;
    const model = this.waiters[0].model;
    const admit = this.waiters.filter((w) => w.model === model);
    this.waiters = this.waiters.filter((w) => w.model !== model);
    this.current = model;
    this.active += admit.length;
    for (const w of admit) w.resolve(this.releaser());
  }
}

/** agent-server の中で 1 つ (本番の /lh も CLI も同じプロセスの中ではこれを通る) */
export const modelGate = new ModelGate();

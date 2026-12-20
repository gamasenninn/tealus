/**
 * LH の対話の CLI (lh/chat.mts、docs/18 §5.4)。
 * ★ 前の回の問いと答えを足す (上限つき)・ファイルは上書きしない・/post は直前の答えだけ・行頭の @ で人を起こさない
 */
import path from 'node:path';
import {
  historyBlock, composePrompt, parseLine, toolLine, freeName, defuseMentions, postText, chatMain, skillQuestions, skillsText,
  HISTORY_TURNS, HISTORY_TOTAL_CHARS, debugLines, conversationText, parseChatArgs, type ChatDeps, type Turn, type TurnResult,
} from '../../src/lh/chat.mts';
import type { CliState } from '../../src/lh/cliAuth.mts';
import type { LoopEvent } from '../../src/lh/localLoop.mts';

describe('chat の部品', () => {
  it('会話が無ければ問いそのまま', () => {
    expect(composePrompt([], '売上は?')).toBe('売上は?');
    expect(historyBlock([])).toBe('');
  });

  it('★ 前の回を古い順に足し、今回の問いを後ろに置く', () => {
    const p = composePrompt([{ q: '11月の売上は?', a: '956,000 円' }], 'じゃあ先月は?');
    expect(p).toContain('## この CLI でのこれまでの会話');
    expect(p.indexOf('11月の売上は?')).toBeLessThan(p.indexOf('## 今回の問い'));
    expect(p.endsWith('## 今回の問い\nじゃあ先月は?')).toBe(true);
  });

  it(`★ 最大 ${HISTORY_TURNS} 回・合わせて ${HISTORY_TOTAL_CHARS} 字まで (古い方から捨てる)`, () => {
    const turns: Turn[] = Array.from({ length: 10 }, (_, i) => ({ q: `問${i}`, a: `答${i}` }));
    const h = historyBlock(turns);
    expect(h).not.toContain('問3');
    expect(h).toContain('問4');
    expect(h).toContain('問9');
    const long: Turn[] = Array.from({ length: 6 }, (_, i) => ({ q: `Q${i}`, a: 'あ'.repeat(5_000) }));
    const h2 = historyBlock(long);
    expect(h2.length).toBeLessThanOrEqual(HISTORY_TOTAL_CHARS + 200);
    expect(h2).toContain('Q5');
    expect(h2).not.toContain('Q0');
    expect(h2).toContain('…(略)');
  });

  it('命令と問いを分ける (知らない / は問い)', () => {
    expect(parseLine('  ')).toEqual({ kind: 'empty' });
    expect(parseLine('/room')).toEqual({ kind: 'cmd', name: 'room', arg: '' });
    expect(parseLine('/post  ')).toEqual({ kind: 'cmd', name: 'post', arg: '' });
    expect(parseLine('/lh 集計して')).toEqual({ kind: 'ask', text: '/lh 集計して' });
    // ★ 12-20: 大文字・全角も同じコマンド (/POST が AI への問いになり「投稿しました」と嘘の答えが出た)
    expect(parseLine('/POST')).toEqual({ kind: 'cmd', name: 'post', arg: '' });
    expect(parseLine('／ｐｏｓｔ')).toEqual({ kind: 'cmd', name: 'post', arg: '' });
    expect(parseLine('/Room 業務')).toEqual({ kind: 'cmd', name: 'room', arg: '業務' });
    expect(parseLine('/ROOM ＡＢ')).toEqual({ kind: 'cmd', name: 'room', arg: 'ＡＢ' });
    expect(parseLine('集計して')).toEqual({ kind: 'ask', text: '集計して' });
  });

  it('道具の名前を日本語の 1 行に', () => {
    expect(toolLine('run_python')).toBe('Python を動かしています');
    expect(toolLine('unknown_tool')).toBe('道具 unknown_tool を使っています');
  });

  it('★ ファイルの名前: 道を落とし、同じ名前があれば (2)', () => {
    const have = new Set([path.join('/out', '集計.xlsx'), path.join('/out', '集計 (2).xlsx')]);
    const ex = (p: string) => have.has(p);
    expect(freeName('/out', '集計.xlsx', ex)).toBe('集計 (3).xlsx');
    expect(freeName('/out', '../../evil.txt', ex)).toBe('evil.txt');
    expect(freeName('/out', 'a\\b\\c.png', ex)).toBe('c.png');
    expect(freeName('/out', '..', ex)).toBe('file');
    expect(freeName('/out', 'x:y?.csv', ex)).toBe('x_y_.csv');
  });

  it('★ 行頭の @ を全角に (部屋の誰かを起こさない)', () => {
    expect(defuseMentions('@cc-tealus 見て\n本文 @x\n  @アシスタント')).toBe('＠cc-tealus 見て\n本文 @x\n  ＠アシスタント');
    const t = postText('田中', '@cc-x 集計して', '@アシスタント 合計は 3');
    expect(t.startsWith('(田中 さんが CLI で LH に聞いた答え)\n問: @cc-x 集計して')).toBe(true);
    expect(t).toContain('\n＠アシスタント 合計は 3');
  });
});

describe('chatMain', () => {
  const user = { id: 'u1', login_id: 'E1', display_name: '田中' };
  const room = { id: 'r1', name: '業務' };

  function harness(o: { state?: CliState | null; lines: string[]; whoami?: ChatDeps['whoami']; run?: ChatDeps['run']; login?: ChatDeps['login']; isMember?: ChatDeps['isMember']; postMessage?: ChatDeps['postMessage']; postFile?: ChatDeps['postFile']; rooms?: Array<{ id: string; name: string }>; box?: boolean; beginNote?: string | null }) {
    const said: string[] = [];
    const saved: CliState[] = [];
    const posts: string[] = [];
    const postedFiles: string[] = [];
    const runs: string[] = [];
    const tokens: string[] = [];
    const written: string[] = [];
    const boxLog: string[] = [];
    let i = 0;
    const result: TurnResult = { answer: '合計は 956,000 円', files: [{ name: '集計.xlsx', data: Buffer.from('x') }], skippedFiles: [], recordDir: '/r' };
    const d: ChatDeps = {
      say: (l) => said.push(l),
      ask: async () => (i < o.lines.length ? o.lines[i++] : null),
      defaultServer: 'http://localhost:3000',
      load: () => (o.state === undefined ? { server: 'https://t', token: 'K', user, room } : o.state),
      save: (s) => saved.push(JSON.parse(JSON.stringify(s))),
      clear: () => said.push('(clear)'),
      login: o.login ?? (async () => ({ token: 'NEW', user })),
      whoami: o.whoami ?? (async () => user),
      rooms: async () => o.rooms ?? [room, { id: 'r2', name: '試験' }],
      run: o.run ?? (async (a) => { runs.push(a.prompt); tokens.push(a.token); a.onTool('run_python'); return result; }),
      isMember: o.isMember ?? (async () => true),
      postMessage: o.postMessage ?? (async (_r, t) => { posts.push(t); }),
      postFile: o.postFile ?? (async (_r, f) => { postedFiles.push(f.name); }),
      outDir: '/out',
      writeFile: (f) => written.push(f),
      ...(o.box ? { box: { begin: async () => { boxLog.push('begin'); return o.beginNote ?? null; }, reset: async () => { boxLog.push('reset'); } } } : {}),
    };
    return { d, said, saved, posts, postedFiles, runs, tokens, written, boxLog };
  }

  it('★ 続けて聞くと、2 回目の依頼に 1 回目の問いと答えが入る。ファイルは今のフォルダ', async () => {
    const h = harness({ lines: ['11月の売上を集計して', 'じゃあ先月は?', '/exit'] });
    expect(await chatMain(h.d)).toBe(0);
    expect(h.runs[0]).toBe('11月の売上を集計して');
    expect(h.runs[1]).toContain('問: 11月の売上を集計して\n答: 合計は 956,000 円');
    expect(h.runs[1].endsWith('じゃあ先月は?')).toBe(true);
    expect(h.said).toContain('  · Python を動かしています');
    expect(h.written[0]).toBe(path.join('/out', '集計.xlsx'));
  });

  it('★ 頼むときに本人のログインの鍵を渡す (鍵の口で本人を確かめてもらう)', async () => {
    const h = harness({ lines: ['集計して', '/exit'] });
    await chatMain(h.d);
    expect(h.tokens).toEqual(['K']);
  });

  describe('★ 部屋が多いときは名前の一部で絞る (12-20 初回は 64 部屋)', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, name: i === 7 ? '内部エージェント改善' : i === 8 ? '業務メモ' : i === 9 ? '業務改善班' : `部屋${i}` }));

    it('1 つに絞れたら、そのまま選ぶ', async () => {
      const h = harness({ state: { server: 'https://t', token: 'K', user }, rooms: many, lines: ['エージェント', '/exit'] });
      await chatMain(h.d);
      expect(h.saved.at(-1)!.room).toEqual({ id: 'r7', name: '内部エージェント改善' });
    });

    it('いくつか当たれば、その中から番号で選ぶ', async () => {
      const h = harness({ state: { server: 'https://t', token: 'K', user }, rooms: many, lines: ['業務', '2', '/exit'] });
      await chatMain(h.d);
      expect(h.said).toContain('   1. 業務メモ');
      expect(h.said).not.toContain('   1. 部屋0');
      expect(h.saved.at(-1)!.room).toEqual({ id: 'r9', name: '業務改善班' });
    });

    it('Enter だけなら全部を並べる・当たらなければ選ばない', async () => {
      const h = harness({ state: { server: 'https://t', token: 'K', user }, rooms: many, lines: ['', '1', '/exit'] });
      await chatMain(h.d);
      expect(h.saved.at(-1)!.room).toEqual({ id: 'r0', name: '部屋0' });
      const miss = harness({ state: { server: 'https://t', token: 'K', user }, rooms: many, lines: ['ない部屋'] });
      expect(await chatMain(miss.d)).toBe(1);
      expect(miss.said).toContain('「ない部屋」を名前に含む部屋がありません。');
    });
  });

  describe('★ 12-20 小野さん「A」: 箱の置き場は会話と同じ長さ (docs/18 §5.4)', () => {
    it('問いのたびに begin (番の箱を替える)、終わるときに reset (置き場を消す)。続けて聞くあいだは消さない', async () => {
      const h = harness({ box: true, lines: ['表を作って', '列を足して', '/exit'] });
      await chatMain(h.d);
      expect(h.boxLog).toEqual(['begin', 'begin', 'reset']);
    });

    it('★ /new・/room で替えたとき・/login は置き場も消す (前の部屋の添付を混ぜない)', async () => {
      const h = harness({ box: true, lines: ['表を作って', '/new', '/room', '2', '/login'] });
      await chatMain(h.d);
      expect(h.boxLog).toEqual(['begin', 'reset', 'reset', 'reset', 'reset']);   // 最後は Ctrl+D で終わるとき
    });

    it('★ 鍵が切れて別の人が入り直したら、置き場も消す', async () => {
      const other = { id: 'u2', login_id: 'E2', display_name: '佐藤' };
      let n = 0;
      const h = harness({ box: true, whoami: async (_s, t) => (t === 'NEW' ? other : ++n <= 2 ? user : null), login: async () => ({ token: 'NEW', user: other }), lines: ['表を作って', '続けて', '1', '/exit'] });   // 人が替わると部屋も選び直す
      await chatMain(h.d);
      expect(h.boxLog).toEqual(['begin', 'reset', 'begin', 'reset']);
    });

    it('置き場の中身が消えていたら、begin の文をそのまま出す', async () => {
      const h = harness({ box: true, beginNote: '(箱の中は空に戻りました)', lines: ['続けて', '/exit'] });
      await chatMain(h.d);
      expect(h.said).toContain('(箱の中は空に戻りました)');
    });

    it('箱が無い (LH_LOCAL_SHELL でない) ときも今までどおり動く', async () => {
      const h = harness({ lines: ['表を作って', '/new', '/exit'] });
      expect(await chatMain(h.d)).toBe(0);
      expect(h.runs).toEqual(['表を作って']);
    });
  });

  describe('★ 12-20 スキル (docs/18 §4.10)', () => {
    it('スキルを選ぶ問いは、前の問い (6 回まで) + 今回だけ。AI の答えは入れない', () => {
      const turns = Array.from({ length: 8 }, (_, i) => ({ q: `問${i}`, a: 'Excel で作りました' }));
      expect(skillQuestions(turns, '今回')).toEqual(['問2', '問3', '問4', '問5', '問6', '問7', '今回']);
    });

    it('run に問いを渡す', async () => {
      const seen: string[][] = [];
      const h = harness({ run: async (a) => { seen.push(a.questions); return { answer: 'Excel を作りました', files: [], skippedFiles: [], recordDir: '/r' }; }, lines: ['表を作って', 'じゃあ先月も', '/exit'] });
      await chatMain(h.d);
      expect(seen).toEqual([['表を作って'], ['表を作って', 'じゃあ先月も']]);
    });

    it('/skills: 使える物・使えない物・直前に使った物', async () => {
      const h = harness({
        run: async () => ({ answer: 'a', files: [], skippedFiles: [], recordDir: '/r', skills: { used: [{ name: 'pdf-ja', scope: 'global', hits: ['pdf'] }], dropped: [] } }),
        lines: ['PDF にして', '/skills', '/exit'],
      });
      h.d.listSkills = () => ({ enabled: true, skills: [{ name: 'pdf-ja', scope: 'global', description: 'PDF の字', mtime: '2026-12-20T06:00:00.000Z', hasQuestions: false, when: ['pdf'] }], broken: [{ name: 'bad', scope: 'room', reason: '頭がありません' }] });
      await chatMain(h.d);
      const t = h.said.join(String.fromCharCode(10));
      expect(t).toContain('pdf-ja [全部の部屋] PDF の字 (★ 測る問いが無い)');
      expect(t).toContain('bad [この部屋] 頭がありません');
      expect(t).toContain('直前の答えで使ったスキル: pdf-ja (当たった言葉: pdf)');
    });

    it('/skills: 切ってあるときはそう言う', () => {
      expect(skillsText({ enabled: false, skills: [], broken: [] }, undefined)).toContain('切ってあります');
    });
  });

  it('★ /new で会話を消す', async () => {
    const h = harness({ lines: ['一つ目', '/new', '二つ目', '/exit'] });
    await chatMain(h.d);
    expect(h.runs[1]).toBe('二つ目');
  });

  it('★ /post は直前の答えとファイルを 1 回だけ出す。答えが無ければ出さない', async () => {
    const h = harness({ lines: ['/post', '集計して', '/post', '/post', '/exit'] });
    await chatMain(h.d);
    expect(h.said).toContain('出す答えがありません。');
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]).toContain('(田中 さんが CLI で LH に聞いた答え)\n問: 集計して');
    expect(h.postedFiles).toEqual(['集計.xlsx']);
  });

  it('★ /post の前にメンバーかを確かめ、違えば出さない', async () => {
    const h = harness({ lines: ['集計して', '/post', '/exit'], isMember: async () => false });
    await chatMain(h.d);
    expect(h.posts).toHaveLength(0);
    expect(h.said.join('\n')).toContain('メンバーではないので出しません');
  });

  it('★ 長い答えは本番と同じ切り方で分け、切れ目の直後の行頭の @ も全角にする', async () => {
    const answer = 'あ'.repeat(3_990) + '\n@cc-tealus 起こすな\n' + 'い'.repeat(100);
    const h = harness({ lines: ['長く', '/post', '/exit'], run: async () => ({ answer, files: [], skippedFiles: [], recordDir: '/r' }) });
    await chatMain(h.d);
    expect(h.posts.length).toBeGreaterThan(1);
    for (const p of h.posts) { expect(p.length).toBeLessThanOrEqual(4_000); expect(p).not.toMatch(/^[ \t]*@/m); }
    expect(h.posts.join('')).toContain('＠cc-tealus 起こすな');
  });

  it('★ 文が途中まで出て失敗したら、もう一度 /post しても二重に出さない', async () => {
    let n = 0;
    const answer = 'あ'.repeat(5_000);
    const h = harness({
      lines: ['長く', '/post', '/post', '/exit'],
      run: async () => ({ answer, files: [], skippedFiles: [], recordDir: '/r' }),
      postMessage: async () => { if (n++ === 1) throw new Error('400'); },
    });
    await chatMain(h.d);
    expect(h.said.join('\n')).toContain('2 通のうち 1 通まで出ました');
    expect(h.said).toContain('出す答えがありません。');
    expect(n).toBe(2);
  });

  it('文は出てファイルだけ失敗したら、そう言う (文は二重に出さない)', async () => {
    const h = harness({ lines: ['集計して', '/post', '/post', '/exit'], postFile: async () => { throw new Error('x'); } });
    await chatMain(h.d);
    expect(h.posts).toHaveLength(1);
    expect(h.said.join('\n')).toContain('出せなかったファイル: 集計.xlsx');
  });

  it('★ 鍵が切れて別の人が入り直したら、前の人の会話を捨てる (次の依頼に入れない)', async () => {
    const other = { id: 'u2', login_id: 'E2', display_name: '佐藤' };
    let n = 0;
    const h = harness({
      lines: ['田中の問い', '佐藤の問い', '1', '/exit'],   // 2 回目の前に入り直し → 部屋を選び直す (1)
      whoami: async () => (n++ < 2 ? user : null),
      login: async () => ({ token: 'NEW', user: other }),
    });
    await chatMain(h.d);
    expect(h.runs).toHaveLength(2);
    expect(h.runs[1]).toBe('佐藤の問い');
  });

  it('★ 答えの後に人が替わってから /post しても、前の人の答えは出さない', async () => {
    const other = { id: 'u2', login_id: 'E2', display_name: '佐藤' };
    let n = 0;
    const h = harness({
      lines: ['田中の問い', '/post', '1', '/exit'],
      whoami: async () => (n++ < 2 ? user : null),
      login: async () => ({ token: 'NEW', user: other }),
    });
    await chatMain(h.d);
    expect(h.posts).toHaveLength(0);
  });

  it('★ 初めて: アドレスを聞き、ブラウザでログインし、部屋を選んで保存する (鍵は画面に出さない)', async () => {
    const h = harness({ state: null, lines: ['', '2', '/exit'] });
    expect(await chatMain(h.d)).toBe(0);
    const last = h.saved[h.saved.length - 1];
    expect(last).toEqual({ server: 'http://localhost:3000', token: 'NEW', user, room: { id: 'r2', name: '試験' } });
    expect(h.said.join('\n')).not.toContain('NEW');
  });

  it('★ 鍵が切れていたら入り直す。別の人になったら部屋を選び直す', async () => {
    const other = { id: 'u2', login_id: 'E2', display_name: '佐藤' };
    let n = 0;
    const h = harness({ lines: ['1', '/exit'], whoami: async () => (n++ === 0 ? null : other), login: async () => ({ token: 'NEW', user: other }) });
    expect(await chatMain(h.d)).toBe(0);
    expect(h.said).toContain('ログインの期限が切れています。');
    expect(h.saved[0].room).toBeUndefined();
    expect(h.saved[h.saved.length - 1]).toMatchObject({ user: other, room });
  });

  it('★ 毎回、頼む前に本人を確かめる (止めた人は走らない)', async () => {
    let n = 0;
    const h = harness({ lines: ['集計して', '/exit'], whoami: async () => (n++ === 0 ? user : null), login: async () => { throw new Error('押されませんでした'); } });
    await chatMain(h.d);
    expect(h.runs).toHaveLength(0);
    expect(h.said.join('\n')).toContain('ログインできませんでした: 押されませんでした');
  });

  it('アドレスの形が違えば止まる', async () => {
    const h = harness({ state: null, lines: ['ftp://x'] });
    expect(await chatMain(h.d)).toBe(2);
  });

  it('走らなかった回は会話に残さない', async () => {
    let n = 0;
    const h = harness({ lines: ['一つ目', '二つ目', '/exit'], run: async (a) => { h.runs.push(a.prompt); if (n++ === 0) throw new Error('メンバーではない'); return { answer: 'B', files: [], skippedFiles: [], recordDir: '/r' }; } });
    await chatMain(h.d);
    expect(h.said.join('\n')).toContain('走らせられませんでした: メンバーではない');
    expect(h.runs[1]).toBe('二つ目');
  });
});

describe('★ 12-21 /debug と /think (docs/18 §5.4「途中を詳しく見る」。小野さん「いきなり答えが出るのでデバッグできない」)', () => {
  const user = { id: 'u1', login_id: 'E1', display_name: '田中' };
  const room = { id: 'r1', name: '業務' };
  const call = (step: number, final = false): LoopEvent => ({ kind: 'call', step, timeoutMs: 180_000, final, messages: [{ role: 'user', content: '依頼の全文' }, { role: 'user', content: '(画像を添えます)', images: ['AAAA', 'BBBB'] }] });
  const events: LoopEvent[] = [
    { kind: 'harness', step: 0, note: '依頼に足した: 部屋の目録 18 行' },
    call(1),
    { kind: 'reply', step: 1, seconds: 12.3, promptTokens: 5244, outputTokens: 147, cut: false, toolCalls: 1, text: '', reasoning: '画像を見る必要がある' },
    { kind: 'tool', step: 1, name: 'get_message_media', args: { message_id: 'm1' } },
    { kind: 'result', step: 1, name: 'get_message_media', ok: true, chars: 210, head: '[画像 (image/jpeg)。下に添えます]', images: 1 },
    { kind: 'harness', step: 1, note: '画像 1 枚を添える (次の 1 回は 180 秒まで待つ)' },
    call(2),
    { kind: 'reply', step: 2, seconds: 80, promptTokens: 6400, outputTokens: 2500, cut: true, toolCalls: 0, text: '| 表の途中 |' },
    { kind: 'error', step: 3, message: 'モデルの口: 時間切れ (120 秒、m)' },
  ];

  it('レベル 0 は何も出さない・1 は考え (あれば) だけ (道具の名前の行は今までどおり onTool で出る)', () => {
    expect(events.flatMap((e) => debugLines(e, 0))).toEqual([]);
    expect(events.flatMap((e) => debugLines(e, 1))).toEqual(['  [考え] 画像を見る必要がある']);
  });

  it('レベル 2 は 1 回ごとに: 聞く・返事 (秒・量・切れた)・引数・結果の頭・ハーネス・落ちた', () => {
    const t = events.flatMap((e) => debugLines(e, 2)).join('\n');
    expect(t).toContain('◆ 依頼に足した: 部屋の目録 18 行');
    expect(t).toContain('▶ 1 手目: モデルに聞く (180 秒まで)');
    expect(t).toContain('◀ 12.3 秒・読んだ 5244・書いた 147 トークン・道具を 1 つ呼ぶ');
    expect(t).toContain('[考え] 画像を見る必要がある');
    expect(t).toContain('引数: {"message_id":"m1"}');
    expect(t).toContain('→ 210 字・画像 1 枚: [画像 (image/jpeg)。下に添えます]');
    expect(t).toContain('◆ 画像 1 枚を添える');
    expect(t).toContain('◀ 80 秒・読んだ 6400・書いた 2500 トークン・★ 書く長さの上限で切れた');
    expect(t).toContain('返事の頭: | 表の途中 |');
    expect(t).toContain('✕ 3 手目: モデルの口: 時間切れ');
  });

  it('レベル 2 の頭は 1 行・長ければ切る (画面を埋めない)', () => {
    const long = debugLines({ kind: 'result', step: 1, name: 'x', ok: false, chars: 0, head: 'あ\nい'.repeat(200), images: 0 }, 2);
    expect(long).toHaveLength(1);
    expect(long[0]).toMatch(/^    → 失敗: あ い/);
    expect(long[0].length).toBeLessThan(260);
  });

  it('レベル 3 のファイル: 渡した会話の全部 (画像は枚数だけ) と最後の返事', () => {
    const t = conversationText([{ role: 'user', content: '依頼の全文' }, { role: 'assistant', content: '', tool_calls: [{ function: { name: 'x', arguments: { a: 1 } } }] }, { role: 'tool', tool_name: 'x', content: '結果の全文' }, { role: 'user', content: '添えます', images: ['AAAA'] }], { text: '答え', reasoning: '考え' });
    expect(t).toContain('依頼の全文');
    expect(t).toContain('結果の全文');
    expect(t).toContain('### tool (x)');
    expect(t).toContain('道具の呼び出し: x {"a":1}');
    expect(t).toContain('[画像 1 枚]');
    expect(t).not.toContain('AAAA');
    expect(t).toMatch(/### 最後の返事\n\[考え\]\n考え\n\n答え/);
  });

  it('起動の引数: --debug N (0〜3)。違えば止める', () => {
    expect(parseChatArgs([])).toEqual({});
    expect(parseChatArgs(['--debug', '2'])).toEqual({ debug: 2 });
    expect(parseChatArgs(['--debug=3'])).toEqual({ debug: 3 });
    expect(parseChatArgs(['--debug', '5'])).toHaveProperty('error');
    expect(parseChatArgs(['--debug'])).toHaveProperty('error');
    expect(parseChatArgs(['--what'])).toHaveProperty('error');
    // ★ 監査 20 周目の 3: 数の無い --debug= は 0 に化けさせない・全角の数は /debug と同じく受ける
    expect(parseChatArgs(['--debug='])).toHaveProperty('error');
    expect(parseChatArgs(['--debug', '２'])).toEqual({ debug: 2 });
  });

  function harness(lines: string[], o: { debugLevel?: number; writeDebug?: ChatDeps['writeDebug']; fail?: boolean } = {}) {
    const said: string[] = [];
    const runs: Array<{ think: boolean }> = [];
    const files: string[] = [];
    let i = 0;
    const d: ChatDeps = {
      say: (l) => said.push(l),
      ask: async () => (i < lines.length ? lines[i++] : null),
      defaultServer: 'http://localhost:3000',
      load: () => ({ server: 'https://t', token: 'K', user, room }),
      save: () => undefined, clear: () => undefined,
      login: async () => ({ token: 'K', user }), whoami: async () => user, rooms: async () => [room],
      run: async (a) => {
        runs.push({ think: a.think });
        a.onTool('get_message_media');
        for (const e of events.slice(0, 8)) a.onEvent(e);
        if (o.fail) throw new Error('落ちた');
        return { answer: '答え', files: [], skippedFiles: [], recordDir: '/r' };
      },
      isMember: async () => true, postMessage: async () => undefined, postFile: async () => undefined,
      outDir: '/out', writeFile: () => undefined,
      writeDebug: o.writeDebug ?? ((text) => { files.push(text); return '/home/u/.tealus/lh-cli/debug/x.md'; }),
      ...(o.debugLevel !== undefined ? { debugLevel: o.debugLevel } : {}),
    };
    return { d, said, runs, files };
  }

  it('既定はレベル 1 (今までどおり道具の名前の行)・/debug で今のレベルを出し、/debug 2 で詳しくする', async () => {
    const h = harness(['/debug', '問い1', '/debug 2', '問い2', '/exit']);
    await chatMain(h.d);
    const t = h.said.join('\n');
    expect(t).toContain('いまのデバッグのレベル: 1');
    const [first, second] = t.split('デバッグのレベルを 2 にしました');
    expect(first).toContain('· 添付を読んでいます');
    expect(first).not.toContain('▶ 1 手目');
    expect(second).toContain('▶ 1 手目');
    expect(h.files).toHaveLength(0);
  });

  it('/debug 0 は答えだけ (道具の名前の行も出さない)・違う数は断る', async () => {
    const h = harness(['/debug 0', '問い', '/debug 9', '/debug ', '/debug 1.0', '/exit']);
    await chatMain(h.d);
    const t = h.said.join('\n');
    expect(t).not.toContain('添付を読んでいます');
    expect(t).toContain('答え');
    expect(t.match(/0〜3 の数です/g)).toHaveLength(2);   // 9 と 1.0 は断る (「/debug 」は今のレベルを出す)
    expect(t).toContain('いまのデバッグのレベル: 0');
  });

  it('レベル 3 は、最後に聞いたときの会話の全部と最後の返事をファイルに書き、場所を出す (落ちた回も書く)', async () => {
    const h = harness(['問い', '/exit'], { debugLevel: 3, fail: true });
    await chatMain(h.d);
    expect(h.files).toHaveLength(1);
    expect(h.files[0]).toContain('依頼の全文');
    expect(h.files[0]).toContain('| 表の途中 |');
    expect(h.said.join('\n')).toContain('渡した会話の全部: /home/u/.tealus/lh-cli/debug/x.md');
  });

  it('レベル 3 でファイルを書けなければ、そう言って続ける', async () => {
    const h = harness(['問い', '/exit'], { debugLevel: 3, writeDebug: () => { throw new Error('本人だけにできない'); } });
    expect(await chatMain(h.d)).toBe(0);
    expect(h.said.join('\n')).toContain('会話のファイルを書けません: 本人だけにできない');
  });

  it('/think で考えを入れる/切る。ON のあいだは問いのたびに「条件が変わる」と出す', async () => {
    const h = harness(['問い1', '/think', '問い2', '/think', '問い3', '/exit']);
    await chatMain(h.d);
    expect(h.runs.map((r) => r.think)).toEqual([false, true, false]);
    const t = h.said.join('\n');
    expect(t).toContain('考えを入れて聞きます');
    expect(t.match(/考えを入れて聞いています \(遅くなり/g)).toHaveLength(1);
    expect(t).toContain('考えを切りました');
  });
});

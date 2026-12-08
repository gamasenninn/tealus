import { describe, it, expect } from 'vitest';
import { isSentToAgent, orderAgentMentions } from '../src/utils/sentToAgent';
import type { Message } from '../src/types';

/**
 * 2026-10-24 小野さん判断: 音声を「エージェントに送る」で送ったら、元の音声の文字起こしは畳む
 * (同じ文が 2 回並ぶ違和感を消す)。見分けは読み込んだ便から決める (DB は変えない)
 */
const voice = { id: 'v1', sender_id: 'me', type: 'voice', is_deleted: false } as unknown as Message;
const reply = (over: Partial<Message> & { content: string }) =>
  ({ id: 'r1', sender_id: 'me', type: 'text', reply_to: 'v1', is_deleted: false, ...over }) as unknown as Message;

describe('isSentToAgent', () => {
  it('★ 同じ人がその音声に返信し、先頭が @アシスタント なら畳む', () => {
    expect(isSentToAgent(voice, [voice, reply({ content: '@アシスタント 調べて' })], 'アシスタント')).toBe(true);
  });
  it('先頭が @cc-〇〇 でも畳む (複数並んでいても)', () => {
    expect(isSentToAgent(voice, [voice, reply({ content: '@cc-tealus @cc-hks-portal 調べて' })], 'アシスタント')).toBe(true);
  });
  it('ほかの人の返信・人への返信・消した返信では畳まない', () => {
    expect(isSentToAgent(voice, [voice, reply({ content: '@cc-tealus x', sender_id: 'other' })], 'アシスタント')).toBe(false);
    expect(isSentToAgent(voice, [voice, reply({ content: '@田中 見ておいて' })], 'アシスタント')).toBe(false);
    expect(isSentToAgent(voice, [voice, reply({ content: '@cc-tealus x', is_deleted: true })], 'アシスタント')).toBe(false);
  });
  it('音声でなければ畳まない', () => {
    const text = { ...voice, type: 'text' } as Message;
    expect(isSentToAgent(text, [text, reply({ content: '@cc-tealus x' })], 'アシスタント')).toBe(false);
  });
});

describe('orderAgentMentions', () => {
  it('★ @アシスタント は先頭でないと応答しないので、選んだ中にあれば先頭に置く。ほかは選んだ順', () => {
    expect(orderAgentMentions(['cc-tealus', 'アシスタント', 'cc-organon'], 'アシスタント'))
      .toBe('@アシスタント @cc-tealus @cc-organon');
  });
  it('班だけなら選んだ順', () => {
    expect(orderAgentMentions(['cc-organon', 'cc-tealus'], 'アシスタント')).toBe('@cc-organon @cc-tealus');
  });
});

// ★ 2026-10-24 小野さん判断 (案 C): 「決定」をなくし、押した宛先がその場で入力欄の先頭に入る。もう一度押すと消える
import { leadingAgentMentions, replaceLeadingAgentMentions } from '../src/utils/sentToAgent';
const TARGETS = ['アシスタント', 'cc-tealus', 'cc-hks-portal'];
describe('leadingAgentMentions', () => {
  it('先頭に並んだ宛先だけを拾う (宛先でない @ や本文の途中の @ は拾わない)', () => {
    expect(leadingAgentMentions('@cc-tealus @cc-hks-portal 調べて @cc-organon', TARGETS)).toEqual(['cc-tealus', 'cc-hks-portal']);
    expect(leadingAgentMentions('@田中 @cc-tealus 調べて', TARGETS)).toEqual([]);
    expect(leadingAgentMentions('調べて', TARGETS)).toEqual([]);
  });
});
describe('replaceLeadingAgentMentions', () => {
  it('★ 先頭の宛先を選び直した並びに差し替え、本文はそのまま残す', () => {
    expect(replaceLeadingAgentMentions('@cc-tealus 調べて', ['cc-tealus', 'cc-hks-portal'], TARGETS, 'アシスタント'))
      .toBe('@cc-tealus @cc-hks-portal 調べて');
  });
  it('★ 全部外すと本文だけに戻る', () => {
    expect(replaceLeadingAgentMentions('@cc-tealus 調べて', [], TARGETS, 'アシスタント')).toBe('調べて');
  });
  it('本文だけのところに宛先を足す。@アシスタント は先頭', () => {
    expect(replaceLeadingAgentMentions('調べて', ['cc-tealus', 'アシスタント'], TARGETS, 'アシスタント'))
      .toBe('@アシスタント @cc-tealus 調べて');
  });
});

// ★ 2026-10-24 小野さん判断: 自分の音声への「エージェントに送る」は、引用の箱を出さず「🎤 音声から」を 1 行だけ出す
import { isAgentSendFromOwnVoice } from '../src/utils/sentToAgent';
describe('isAgentSendFromOwnVoice (送った文字の便の側から見る)', () => {
  const base = { id: 't1', sender_id: 'me', type: 'text', content: '@cc-tealus 調べて',
    reply_to_message: { id: 'v1', type: 'voice', sender_id: 'me', content: '調べて', sender_display_name: '私' } } as unknown as Message;
  it('★ 自分の音声への返信で、先頭が宛先なら true', () => {
    expect(isAgentSendFromOwnVoice(base, 'アシスタント')).toBe(true);
  });
  it('人の音声・文字への返信・宛先の無い返信は false (今までどおり引用の箱)', () => {
    expect(isAgentSendFromOwnVoice({ ...base, reply_to_message: { ...base.reply_to_message!, sender_id: 'other' } } as Message, 'アシスタント')).toBe(false);
    expect(isAgentSendFromOwnVoice({ ...base, reply_to_message: { ...base.reply_to_message!, type: 'text' } } as Message, 'アシスタント')).toBe(false);
    expect(isAgentSendFromOwnVoice({ ...base, content: '了解です' } as Message, 'アシスタント')).toBe(false);
  });
});

/**
 * 2026-12-08 小野さん判断: 文字の便から「エージェントに送る」で送ったときも、音声と同じに畳む
 * (元の便・引用の箱・送った本文で、同じ文が 3 回見えていた)。
 * ★ 文字の便は畳むと中身が画面から消えるので、送った便に元の文がそのまま入っているときだけ
 *   (自分の昔の便に「@cc-〇〇 これどうなった？」と返信しただけでは畳まない)
 */
import { isTextSentToAgent, isAgentSendFromOwnText } from '../src/utils/sentToAgent';
const textMsg = { id: 't1', sender_id: 'me', type: 'text', content: 'タスクに登録しておこう', is_deleted: false } as unknown as Message;
const send = (over: Partial<Message> & { content: string }) =>
  ({ id: 's1', sender_id: 'me', type: 'text', reply_to: 't1', is_deleted: false, ...over }) as unknown as Message;

describe('isTextSentToAgent', () => {
  it('★ 同じ人の返信が宛先で始まり、元の文がそのまま入っていれば畳む', () => {
    expect(isTextSentToAgent(textMsg, [textMsg, send({ content: '@cc-hks-portal タスクに登録しておこう' })], 'アシスタント')).toBe(true);
    expect(isTextSentToAgent(textMsg, [textMsg, send({ content: '@アシスタント @cc-tealus タスクに登録しておこう。今日中に' })], 'アシスタント')).toBe(true);
  });
  it('★ 元の文が入っていない返信 (ふつうの返信・直して送った) では畳まない', () => {
    expect(isTextSentToAgent(textMsg, [textMsg, send({ content: '@cc-tealus これどうなった？' })], 'アシスタント')).toBe(false);
  });
  it('ほかの人の返信・人への返信・消した返信では畳まない', () => {
    expect(isTextSentToAgent(textMsg, [textMsg, send({ content: '@cc-tealus タスクに登録しておこう', sender_id: 'other' })], 'アシスタント')).toBe(false);
    expect(isTextSentToAgent(textMsg, [textMsg, send({ content: '@田中 タスクに登録しておこう' })], 'アシスタント')).toBe(false);
    expect(isTextSentToAgent(textMsg, [textMsg, send({ content: '@cc-tealus タスクに登録しておこう', is_deleted: true })], 'アシスタント')).toBe(false);
  });
  it('文字の便でない・本文が空・消した便は畳まない', () => {
    const img = { ...textMsg, type: 'image' } as Message;
    expect(isTextSentToAgent(img, [img, send({ content: '@cc-tealus タスクに登録しておこう' })], 'アシスタント')).toBe(false);
    const empty = { ...textMsg, content: '  ' } as Message;
    expect(isTextSentToAgent(empty, [empty, send({ content: '@cc-tealus x' })], 'アシスタント')).toBe(false);
    const gone = { ...textMsg, is_deleted: true } as Message;
    expect(isTextSentToAgent(gone, [gone, send({ content: '@cc-tealus タスクに登録しておこう' })], 'アシスタント')).toBe(false);
  });
});

describe('isAgentSendFromOwnText', () => {
  const q = (over: Record<string, unknown> = {}) => ({ id: 't1', type: 'text', sender_id: 'me', content: 'タスクに登録しておこう', is_deleted: false, ...over });
  it('★ 自分の文字の便から送り、元の文がそのまま入っていれば、引用の箱の代わりに 1 行', () => {
    expect(isAgentSendFromOwnText(send({ content: '@cc-hks-portal タスクに登録しておこう', reply_to_message: q() as never }), 'アシスタント')).toBe(true);
  });
  it('元の文が入っていない・ほかの人の便・宛先で始まらない・消した便なら、引用の箱のまま', () => {
    expect(isAgentSendFromOwnText(send({ content: '@cc-tealus これどうなった？', reply_to_message: q() as never }), 'アシスタント')).toBe(false);
    expect(isAgentSendFromOwnText(send({ content: '@cc-tealus タスクに登録しておこう', reply_to_message: q({ sender_id: 'other' }) as never }), 'アシスタント')).toBe(false);
    expect(isAgentSendFromOwnText(send({ content: 'タスクに登録しておこう', reply_to_message: q() as never }), 'アシスタント')).toBe(false);
    expect(isAgentSendFromOwnText(send({ content: '@cc-tealus タスクに登録しておこう', reply_to_message: q({ is_deleted: true }) as never }), 'アシスタント')).toBe(false);
    expect(isAgentSendFromOwnText(send({ content: '@cc-tealus x', reply_to_message: q({ type: 'voice' }) as never }), 'アシスタント')).toBe(false);
  });
});

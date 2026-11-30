/**
 * lineMessageBridge unit test
 *
 * pool / Socket.IO / sharp / transcription module を mock、
 * SQL call sequence + Socket.IO broadcast + transcription trigger を verify。
 */

// Mock pool: pool.connect() → mock client
const mockClient = {
  query: jest.fn(),
  release: jest.fn(),
};
// #463 ルームの「機械の投稿も鳴らす」を引く (pool.query)。既定は鳴らさない
const mockPoolQuery = jest.fn((..._a: unknown[]) => Promise.resolve({ rows: [{ push_machine_posts: false }] }));
jest.mock('../../src/db/pool.mts', () => ({ pool: {
  connect: jest.fn(() => Promise.resolve(mockClient)),
  query: (...a: unknown[]) => mockPoolQuery(...a),
} }));

// Mock logger

// Mock sharp (寸法は services/mediaExtras が読む。リファクタリングループ 3 からこの mock が実際に使われる)
jest.mock('sharp', () => {
  return jest.fn(() => ({
    metadata: jest.fn().mockResolvedValue({ width: 100, height: 80 }),
  }));
});

// Mock transcription module
const mockTranscribeFn = jest.fn((..._args: unknown[]): Promise<void> => Promise.resolve());
jest.mock('../../src/services/transcription.mts', () => ({
  transcribeVoiceMessage: (...args: unknown[]) => mockTranscribeFn(...args),
}));

// Mock thumbnail (= Phase 2.1 video 用、ffmpeg dependency 排除)
const mockGenerateThumbnail = jest.fn((..._args: unknown[]): Promise<string> => Promise.resolve('thumbnails/x_thumb.jpg'));
jest.mock('../../src/services/thumbnail.mts', () => ({
  generateThumbnail: (...args: unknown[]) => mockGenerateThumbnail(...args),
}));

// Mock link preview (= OGP 取得で外に出るので、単体テストでは呼ばれたことだけ見る)
const mockProcessLinkPreviews = jest.fn((..._args: unknown[]): Promise<void> => Promise.resolve());
jest.mock('../../src/services/linkPreview.mts', () => ({
  processLinkPreviews: (...args: unknown[]) => mockProcessLinkPreviews(...args),
}));

// Mock push (= web-push で外に出る。media.mts と同じ組で mock する)
const mockSendPush = jest.fn((..._args: unknown[]): Promise<void> => Promise.resolve());
jest.mock('../../src/services/push.mts', () => ({
  sendPushToRoomMembers: (...args: unknown[]) => mockSendPush(...args),
}));

import type { Server } from 'socket.io';
import {
  postTextToTealus,
  postImageToTealus,
  postImagesToTealus,
  postVoiceToTealus,
  postFileToTealus,
  postVideoToTealus,
  postLocationToTealus,
} from '../../src/services/lineMessageBridge.mts';

function makeMockIo() {
  const emit = jest.fn();
  const io = { to: jest.fn(() => ({ emit })) };
  // mock io は Server の全 method を持たないため境界キャスト (テスト scaffold)
  return { io: io as unknown as Server, emit, ioTo: io.to };
}

function setupSqlSequence(rows: Array<{ rows?: unknown[] } | undefined>) {
  // rows = array of result rows for sequential queries (BEGIN + INSERTs + COMMIT)
  // ★ Option D refactor (= Day 21 PM): helper 内 sender info SELECT 削除、★ ★ sender object 引数で受け取る (= 既存 socket.user / req.user pattern 1:1 整合)
  mockClient.query.mockReset();
  let i = 0;
  mockClient.query.mockImplementation(() => {
    const r = rows[i++];
    return Promise.resolve(r || { rows: [] });
  });
}

// ★ Option D: 全 helper test で再利用する sender object (= 既存 socket.user / req.user 同型)
const TEST_SENDER = { id: 'bot-1', display_name: 'LINE Bridge', avatar_url: 'avatars/line.png' };

beforeEach(() => {
  mockClient.query.mockReset();
  mockClient.release.mockReset();
  mockTranscribeFn.mockReset();
  mockGenerateThumbnail.mockReset();
  mockGenerateThumbnail.mockResolvedValue('thumbnails/x_thumb.jpg');
  mockProcessLinkPreviews.mockReset();
  mockProcessLinkPreviews.mockResolvedValue(undefined);
  mockSendPush.mockReset();
  mockSendPush.mockResolvedValue(undefined);
});

// ★ プッシュ通知 (2026-08-14)。socket と media にしか付いておらず、LINE 経由は飛んでいなかった。
//   = Tealus しか見ていない人は、アプリを閉じている間 LINE の投稿に気づけない
//     (投稿・データは欠けない。開けばサーバの未読数から取り直すのでバッジも正しくなる)。
//   ★ text だけに付ける。実測 (直近 7 日): 出品写真・動画 は image 24.4/日・video 4.3/日 に対し
//     text は 2.6/日。画像は 3 秒間隔で連投されるので、1 枚ずつ鳴らすと実用にならない。
//   ★ webhook は付けない — docs/05 の不変条件で「message.created を発火するのは socket のみ」。
//     付けると LINE のメッセージで @cc-* が agent を起動してしまう。
describe('postTextToTealus のプッシュ通知 (2026-08-14)', () => {
  const newMsg = { id: 'msg-1', room_id: 'room-1', type: 'text', content: 'x', sender_id: 'bot-1' };
  const okSql = () => setupSqlSequence([{ rows: [] }, { rows: [newMsg] }, { rows: [] }]);

  // ★ #475: 送り先から外す人 (その部屋をいま見ている人) は送る側が引く。呼ぶ側は集合を渡さない
  test('★ メンバーへプッシュを送る (送信者名 + 本文)。見ている人の集合は渡さない', async () => {
    okSql();
    const { io } = makeMockIo();
    await postTextToTealus({ roomId: 'room-1', sender: TEST_SENDER, content: 'シバウラS440 動作確認', io });

    expect(mockSendPush).toHaveBeenCalledWith(
      'room-1',
      TEST_SENDER.id,
      expect.objectContaining({
        title: 'LINE Bridge',
        body: 'シバウラS440 動作確認',
        data: { roomId: 'room-1', messageId: 'msg-1' },
      }),
    );
    expect(mockSendPush.mock.calls[0]).toHaveLength(3);
  });

  test('本文は 100 文字で切る (socket 側と同じ扱い)', async () => {
    okSql();
    const { io } = makeMockIo();
    await postTextToTealus({ roomId: 'room-1', sender: TEST_SENDER, content: 'あ'.repeat(150), io });

    const payload = mockSendPush.mock.calls[0][2] as { body: string };
    expect(payload.body).toHaveLength(100);
  });

  test('プッシュの失敗は投稿を壊さない', async () => {
    okSql();
    mockSendPush.mockRejectedValue(new Error('web-push 失敗'));
    const { io } = makeMockIo();

    const result = await postTextToTealus({ roomId: 'room-1', sender: TEST_SENDER, content: 'x', io });
    expect(result.message).toEqual(newMsg);
  });
});

// ★ リンクプレビューは socket 経由の投稿にしか付いていなかった (socket/handlers/message.mts の 1 か所だけ)。
//   実測 (2026-08-14): link_previews 239 件はすべて socket 経由の人間 4 名のもので、
//   LINE 経由のリンク投稿 13 件はプレビュー 0 件。YouTube の OGP 自体は取れる (既存 87 件)。
//   = 経路が増えたときに、投稿に付随する処理が一緒に増えていなかった。
describe('postTextToTealus のリンクプレビュー (2026-08-14)', () => {
  const newMsg = { id: 'msg-1', room_id: 'room-1', type: 'text', content: 'x', sender_id: 'bot-1' };
  const okSql = () => setupSqlSequence([{ rows: [] }, { rows: [newMsg] }, { rows: [] }]);

  test('★ リンクを含む投稿でプレビュー生成を呼ぶ (socket 経由と同じ扱いにする)', async () => {
    okSql();
    const { io } = makeMockIo();
    const content = 'シバウラS440 動作確認の様子 https://youtu.be/Z96CUBLXZTc';
    await postTextToTealus({ roomId: 'room-1', sender: TEST_SENDER, content, io });

    expect(mockProcessLinkPreviews).toHaveBeenCalledWith('msg-1', content, io, 'room-1');
  });

  test('プレビュー生成の失敗は投稿を壊さない (非同期・投げっぱなし)', async () => {
    okSql();
    mockProcessLinkPreviews.mockRejectedValue(new Error('OGP 取得失敗'));
    const { io } = makeMockIo();

    // 投稿自体は成功して message を返す
    const result = await postTextToTealus({ roomId: 'room-1', sender: TEST_SENDER, content: 'https://x.test/a', io });
    expect(result.message).toEqual(newMsg);
  });

  test('リンクを含まなくても呼ぶ (URL 判定は linkPreview 側の責務)', async () => {
    okSql();
    const { io } = makeMockIo();
    await postTextToTealus({ roomId: 'room-1', sender: TEST_SENDER, content: 'ただのテキスト', io });

    expect(mockProcessLinkPreviews).toHaveBeenCalled();
  });
});

describe('postTextToTealus', () => {
  test('SQL INSERT + Socket.IO emit + sender object 直接 fill (= Option D pattern、Day 21 PM)', async () => {
    const newMsg = { id: 'msg-1', room_id: 'room-1', type: 'text', content: 'hello', sender_id: 'bot-1' };
    setupSqlSequence([
      { rows: [] },           // BEGIN
      { rows: [newMsg] },     // INSERT INTO messages
      { rows: [] },           // COMMIT
    ]);

    const { io, emit } = makeMockIo();
    const result = await postTextToTealus({
      roomId: 'room-1',
      sender: TEST_SENDER,
      content: 'hello',
      io,
    });

    expect(result.message).toEqual(newMsg);
    expect(io.to).toHaveBeenCalledWith('room-1');
    // ★ sender info が emit payload に含まれる (= client が reload なしで icon + name 表示)
    expect(emit).toHaveBeenCalledWith('message:new', expect.objectContaining({
      id: 'msg-1',
      sender_display_name: 'LINE Bridge',
      sender_avatar_url: 'avatars/line.png',
    }));
    expect(mockClient.release).toHaveBeenCalled();
  });

  test('roomId 未指定で throw', async () => {
    await expect(postTextToTealus({ sender: TEST_SENDER, content: 'x' } as unknown as Parameters<typeof postTextToTealus>[0])).rejects.toThrow(/roomId/);
  });

  test('sender 未指定で throw', async () => {
    await expect(postTextToTealus({ roomId: 'r', content: 'x' } as unknown as Parameters<typeof postTextToTealus>[0])).rejects.toThrow(/sender/);
  });

  test('SQL error で ROLLBACK + release + rethrow', async () => {
    mockClient.query.mockReset();
    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN') return Promise.resolve();
      if (typeof sql === 'string' && sql.includes('INSERT INTO messages')) return Promise.reject(new Error('db down'));
      if (sql === 'ROLLBACK') return Promise.resolve();
      return Promise.resolve({ rows: [] });
    });

    await expect(postTextToTealus({
      roomId: 'room-1',
      sender: TEST_SENDER,
      content: 'x',
    })).rejects.toThrow(/db down/);

    expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
    expect(mockClient.release).toHaveBeenCalled();
  });

  test('io 未指定でも成功 (= broadcast skip)', async () => {
    setupSqlSequence([{}, { rows: [{ id: 'm', room_id: 'r' }] }, {}]);
    const result = await postTextToTealus({
      roomId: 'r',
      sender: TEST_SENDER,
      content: 'x',
    });
    expect(result.message.id).toBe('m');
  });
});

describe('postImageToTealus', () => {
  test('SQL: messages + media INSERT + Socket.IO emit', async () => {
    const newMsg = { id: 'msg-img', room_id: 'room-1', type: 'image' };
    const newMedia = { id: 'media-1', message_id: 'msg-img', file_path: 'line/x.jpg' };
    setupSqlSequence([
      {},                       // BEGIN
      { rows: [newMsg] },       // INSERT INTO messages
      { rows: [newMedia] },     // INSERT INTO message_media
      {},                       // COMMIT
    ]);

    const { io, emit } = makeMockIo();
    const result = await postImageToTealus({
      roomId: 'room-1',
      sender: TEST_SENDER,
      content: 'a photo',
      mediaInfo: {
        filePath: '/tmp/x.jpg',
        relativePath: 'line/x.jpg',
        fileName: 'x.jpg',
        fileSize: 1234,
        mimeType: 'image/jpeg',
      },
      io,
    });

    expect(result.message).toEqual(newMsg);
    expect(result.media).toEqual(newMedia);
    expect(emit).toHaveBeenCalledWith('message:new', expect.objectContaining({
      id: 'msg-img',
      media: [newMedia],
    }));
  });

  test('mediaInfo 未指定で throw', async () => {
    await expect(postImageToTealus({ roomId: 'r', sender: TEST_SENDER } as unknown as Parameters<typeof postImageToTealus>[0])).rejects.toThrow(/mediaInfo/);
  });

  // ★ #531 LINE の画像にはサムネイルを作っていなかった (動画は作っていた)。一覧が原寸を読み、9,879 枚 (3.5GB) が該当
  test('★★ サムネイルを作り、保存の欄 (thumbnail_path) に入れる', async () => {
    mockGenerateThumbnail.mockResolvedValue('thumbnails/x_thumb.jpg');
    setupSqlSequence([{}, { rows: [{ id: 'm' }] }, { rows: [{ id: 'media' }] }, {}]);
    await postImageToTealus({
      roomId: 'r', sender: TEST_SENDER,
      mediaInfo: { filePath: '/tmp/x.jpg', relativePath: 'line-images/x.jpg', fileName: 'x.jpg', fileSize: 1, mimeType: 'image/jpeg' },
    });
    expect(mockGenerateThumbnail).toHaveBeenCalledWith('/tmp/x.jpg', 'image/jpeg');
    const mediaInsert = mockClient.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO message_media'))!;
    expect(String(mediaInsert[0])).toMatch(/thumbnail_path/);
    expect(mediaInsert[1]).toContain('thumbnails/x_thumb.jpg');
  });

  test('サムネイルを作れなくても投稿はする (null で続ける)', async () => {
    mockGenerateThumbnail.mockRejectedValue(new Error('sharp failed'));
    setupSqlSequence([{}, { rows: [{ id: 'm' }] }, { rows: [{ id: 'media' }] }, {}]);
    const result = await postImageToTealus({
      roomId: 'r', sender: TEST_SENDER,
      mediaInfo: { filePath: '/tmp/x.jpg', relativePath: 'p', fileName: 'f', fileSize: 1, mimeType: 'image/jpeg' },
    });
    expect(result.message.id).toBe('m');
  });
});

describe('postImagesToTealus のサムネイル (#531)', () => {
  test('★★ 何枚組でも、1 枚ずつサムネイルを作って入れる', async () => {
    mockGenerateThumbnail.mockReset();
    mockGenerateThumbnail.mockImplementation((p: unknown) => Promise.resolve(`thumbnails/${String(p).slice(5, 6)}_thumb.jpg`));
    setupSqlSequence([{}, { rows: [{ id: 'm' }] }, { rows: [{ id: 'media1' }] }, { rows: [{ id: 'media2' }] }, {}]);
    await postImagesToTealus({
      roomId: 'r', sender: TEST_SENDER,
      mediaInfos: [
        { filePath: '/tmp/a.jpg', relativePath: 'line-images/a.jpg', fileName: 'a.jpg', fileSize: 1, mimeType: 'image/jpeg' },
        { filePath: '/tmp/b.jpg', relativePath: 'line-images/b.jpg', fileName: 'b.jpg', fileSize: 1, mimeType: 'image/jpeg' },
      ],
    });
    const inserts = mockClient.query.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO message_media'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0][1]).toContain('thumbnails/a_thumb.jpg');
    expect(inserts[1][1]).toContain('thumbnails/b_thumb.jpg');
  });
});

describe('postVoiceToTealus', () => {
  test('SQL: messages + media + voice_transcriptions INSERT + Socket.IO + transcribeVoiceMessage 起動', async () => {
    const newMsg = { id: 'msg-voice', room_id: 'room-1', type: 'voice' };
    const newMedia = { id: 'media-v', message_id: 'msg-voice', file_path: 'line-voices/x.m4a' };
    setupSqlSequence([
      {},                       // BEGIN
      { rows: [newMsg] },       // INSERT INTO messages
      { rows: [newMedia] },     // INSERT INTO message_media
      {},                       // INSERT INTO voice_transcriptions
      {},                       // COMMIT
    ]);

    const { io, emit } = makeMockIo();
    const result = await postVoiceToTealus({
      roomId: 'room-1',
      sender: TEST_SENDER,
      mediaInfo: {
        filePath: '/tmp/x.m4a',
        relativePath: 'line-voices/x.m4a',
        fileName: 'x.m4a',
        fileSize: 5678,
        mimeType: 'audio/m4a',
      },
      io,
    });

    expect(result.message).toEqual(newMsg);
    expect(result.media).toEqual(newMedia);
    expect(emit).toHaveBeenCalledWith('message:new', expect.objectContaining({
      id: 'msg-voice',
      media: [newMedia],
    }));

    // ★ ★ ★ transcribeVoiceMessage 自動 trigger 確認 (= 既存 transcription pipeline + organon polyseme inject 連動)
    expect(mockTranscribeFn).toHaveBeenCalledWith(
      'msg-voice',
      'line-voices/x.m4a',
      io,
      'room-1'
    );
  });

  test('voice_transcriptions INSERT も SQL 列に含まれる (= pending status)', async () => {
    setupSqlSequence([
      {},
      { rows: [{ id: 'm', room_id: 'r', type: 'voice' }] },
      { rows: [{ id: 'media' }] },
      {},
      {},
    ]);

    await postVoiceToTealus({
      roomId: 'r',
      sender: TEST_SENDER,
      mediaInfo: { relativePath: 'p', fileName: 'f', fileSize: 1, mimeType: 'audio/m4a' } as unknown as Parameters<typeof postVoiceToTealus>[0]['mediaInfo'],
    });

    const queries = mockClient.query.mock.calls.map((c) => c[0]);
    const hasTranscriptionsInsert = queries.some((q) => typeof q === 'string' && q.includes('voice_transcriptions'));
    expect(hasTranscriptionsInsert).toBe(true);
  });

  test('mediaInfo 未指定で throw', async () => {
    await expect(postVoiceToTealus({ roomId: 'r', sender: TEST_SENDER } as unknown as Parameters<typeof postVoiceToTealus>[0])).rejects.toThrow(/mediaInfo/);
  });
});

describe('postFileToTealus (= Phase 2.1)', () => {
  // ★ 改善ループ 34: LINE で「ファイル」として届いた写真 (1.6〜6.4 MB の JPEG) にサムネイルが無く、
  //   メディアの一覧が原寸を読んでいた (本番 14 件)。画像のときだけ作る
  test('★ 画像のファイルはサムネイルを作って入れる', async () => {
    mockGenerateThumbnail.mockReset();
    mockGenerateThumbnail.mockResolvedValue('thumbnails/photo_thumb.jpg');
    setupSqlSequence([{}, { rows: [{ id: 'm' }] }, { rows: [{ id: 'media' }] }, {}]);
    await postFileToTealus({
      roomId: 'r',
      sender: TEST_SENDER,
      mediaInfo: { filePath: '/tmp/photo.jpg', relativePath: 'line-files/photo.jpg', fileName: 'photo.jpg', fileSize: 3_000_000, mimeType: 'image/jpeg' },
    });
    expect(mockGenerateThumbnail).toHaveBeenCalledWith('/tmp/photo.jpg', 'image/jpeg');
    const insert = mockClient.query.mock.calls.find((c: unknown[]) => String(c[0]).includes('INSERT INTO message_media'));
    expect(insert?.[1]).toContain('thumbnails/photo_thumb.jpg');
  });

  test('★ 画像でないファイル (PDF・動画) はサムネイルを作らない', async () => {
    mockGenerateThumbnail.mockReset();
    setupSqlSequence([{}, { rows: [{ id: 'm' }] }, { rows: [{ id: 'media' }] }, {}]);
    await postFileToTealus({
      roomId: 'r',
      sender: TEST_SENDER,
      mediaInfo: { filePath: '/tmp/a.pdf', relativePath: 'line-files/a.pdf', fileName: 'a.pdf', fileSize: 1, mimeType: 'application/pdf' },
    });
    expect(mockGenerateThumbnail).not.toHaveBeenCalled();
  });

  test('SQL: messages (type=file) + media INSERT (thumbnail/width/height 全部 null) + Socket.IO emit', async () => {
    const newMsg = { id: 'msg-file', room_id: 'room-1', type: 'file' };
    const newMedia = { id: 'media-f', message_id: 'msg-file', file_path: 'line-files/doc.pdf' };
    setupSqlSequence([
      {},                       // BEGIN
      { rows: [newMsg] },       // INSERT INTO messages
      { rows: [newMedia] },     // INSERT INTO message_media
      {},                       // COMMIT
    ]);

    const { io, emit } = makeMockIo();
    const result = await postFileToTealus({
      roomId: 'room-1',
      sender: TEST_SENDER,
      mediaInfo: {
        filePath: '/tmp/doc.pdf',
        relativePath: 'line-files/doc.pdf',
        fileName: 'doc.pdf',
        fileSize: 2048,
        mimeType: 'application/pdf',
      },
      io,
    });

    expect(result.message).toEqual(newMsg);
    expect(result.media).toEqual(newMedia);
    expect(emit).toHaveBeenCalledWith('message:new', expect.objectContaining({
      id: 'msg-file',
      media: [newMedia],
    }));
  });

  test('mediaInfo 未指定で throw', async () => {
    await expect(postFileToTealus({ roomId: 'r', sender: TEST_SENDER } as unknown as Parameters<typeof postFileToTealus>[0])).rejects.toThrow(/mediaInfo/);
  });

  test('transcribe trigger 呼ばれない (= file は transcribe 対象外、回帰防止)', async () => {
    setupSqlSequence([{}, { rows: [{ id: 'm' }] }, { rows: [{ id: 'media' }] }, {}]);
    await postFileToTealus({
      roomId: 'r',
      sender: TEST_SENDER,
      mediaInfo: { relativePath: 'p', fileName: 'f', fileSize: 1, mimeType: 'application/octet-stream' } as unknown as Parameters<typeof postFileToTealus>[0]['mediaInfo'],
    });
    expect(mockTranscribeFn).not.toHaveBeenCalled();
  });
});

describe('postVideoToTealus (= Phase 2.1)', () => {
  test('SQL: messages (type=video) + media INSERT (thumbnail_path 含む) + Socket.IO emit', async () => {
    const newMsg = { id: 'msg-video', room_id: 'room-1', type: 'video' };
    const newMedia = { id: 'media-v', message_id: 'msg-video', file_path: 'line-videos/clip.mp4' };
    setupSqlSequence([
      {},                       // BEGIN
      { rows: [newMsg] },       // INSERT INTO messages
      { rows: [newMedia] },     // INSERT INTO message_media (thumbnail_path 含む)
      {},                       // COMMIT
    ]);

    const { io, emit } = makeMockIo();
    const result = await postVideoToTealus({
      roomId: 'room-1',
      sender: TEST_SENDER,
      mediaInfo: {
        filePath: '/tmp/clip.mp4',
        relativePath: 'line-videos/clip.mp4',
        fileName: 'clip.mp4',
        fileSize: 102400,
        mimeType: 'video/mp4',
      },
      io,
    });

    expect(result.message).toEqual(newMsg);
    expect(result.media).toEqual(newMedia);
    expect(emit).toHaveBeenCalledWith('message:new', expect.objectContaining({
      id: 'msg-video',
      media: [newMedia],
    }));
  });

  test('generateThumbnail が filePath + mimeType で呼ばれる', async () => {
    setupSqlSequence([{}, { rows: [{ id: 'm' }] }, { rows: [{ id: 'media' }] }, {}]);
    await postVideoToTealus({
      roomId: 'r',
      sender: TEST_SENDER,
      mediaInfo: {
        filePath: '/tmp/clip.mp4',
        relativePath: 'line-videos/clip.mp4',
        fileName: 'clip.mp4',
        fileSize: 100,
        mimeType: 'video/mp4',
      },
    });
    expect(mockGenerateThumbnail).toHaveBeenCalledWith('/tmp/clip.mp4', 'video/mp4');
  });

  test('generateThumbnail reject 時も message INSERT 成功 (= thumbnail null fallback)', async () => {
    mockGenerateThumbnail.mockReset();
    mockGenerateThumbnail.mockRejectedValue(new Error('ffmpeg failed'));
    setupSqlSequence([{}, { rows: [{ id: 'm', type: 'video' }] }, { rows: [{ id: 'media' }] }, {}]);

    const result = await postVideoToTealus({
      roomId: 'r',
      sender: TEST_SENDER,
      mediaInfo: { filePath: '/tmp/x.mp4', relativePath: 'p', fileName: 'f', fileSize: 1, mimeType: 'video/mp4' },
    });
    expect(result.message.id).toBe('m');
  });

  test('mediaInfo 未指定で throw', async () => {
    await expect(postVideoToTealus({ roomId: 'r', sender: TEST_SENDER } as unknown as Parameters<typeof postVideoToTealus>[0])).rejects.toThrow(/mediaInfo/);
  });
});

describe('postLocationToTealus (= Phase 2.2)', () => {
  test('postTextToTealus 経由で markdown 投影 (= 📍 + 緯度経度 + Google Maps link)', async () => {
    setupSqlSequence([{}, { rows: [{ id: 'msg-loc', type: 'text' }] }, {}]);
    const { io, emit } = makeMockIo();

    const result = await postLocationToTealus({
      roomId: 'room-1',
      sender: TEST_SENDER,
      location: { title: '東京駅', address: '東京都千代田区', latitude: 35.6812, longitude: 139.7671 },
      io,
    });

    expect(result.message.id).toBe('msg-loc');
    // ★ INSERT INTO messages の SQL 呼び出し時の content arg を確認
    const insertCall = mockClient.query.mock.calls.find((c) =>
      typeof c[0] === 'string' && c[0].includes('INSERT INTO messages'));
    expect(insertCall).toBeDefined();
    const contentArg = insertCall![1][2]; // 3rd arg = content
    expect(contentArg).toContain('📍');
    expect(contentArg).toContain('東京駅');
    expect(contentArg).toContain('35.6812');
    expect(contentArg).toContain('139.7671');
    expect(contentArg).toMatch(/maps\.google\.com\/\?q=35\.6812,139\.7671/);
    expect(emit).toHaveBeenCalled();
  });

  test('title/address 両方 null でも 緯度経度のみで OK', async () => {
    setupSqlSequence([{}, { rows: [{ id: 'm', type: 'text' }] }, {}]);
    const result = await postLocationToTealus({
      roomId: 'r',
      sender: TEST_SENDER,
      location: { title: null, address: null, latitude: 0, longitude: 0 },
    });
    expect(result.message.id).toBe('m');
    const insertCall = mockClient.query.mock.calls.find((c) =>
      typeof c[0] === 'string' && c[0].includes('INSERT INTO messages'));
    expect(insertCall![1][2]).toContain('📍');
  });

  test('全 field null (= 緯度経度なし) で throw', async () => {
    await expect(postLocationToTealus({
      roomId: 'r',
      sender: TEST_SENDER,
      location: { title: null, address: null, latitude: null, longitude: null },
    })).rejects.toThrow(/location/);
  });
});

// ============================================
// postImagesToTealus (#353) — imageSet 束ね投稿
// ============================================
describe('postImagesToTealus', () => {
  const mkMediaInfo = (name: string) => ({
    filePath: `/tmp/media-test/line-images/${name}`,
    relativePath: `line-images/${name}`,
    fileName: name,
    mimeType: 'image/jpeg',
    fileSize: 100,
  });

  test('1 message + N media rows (= media.mts マルチアップロード同型) + emit に media 配列', async () => {
    const newMsg = { id: 'msg-set', room_id: 'room-1', type: 'image', sender_id: 'bot-1' };
    const mediaRow1 = { id: 'md-1', message_id: 'msg-set', file_path: 'line-images/a.jpg' };
    const mediaRow2 = { id: 'md-2', message_id: 'msg-set', file_path: 'line-images/b.jpg' };
    setupSqlSequence([
      { rows: [] },           // BEGIN
      { rows: [newMsg] },     // INSERT INTO messages
      { rows: [mediaRow1] },  // INSERT INTO message_media (1枚目)
      { rows: [mediaRow2] },  // INSERT INTO message_media (2枚目)
      { rows: [] },           // COMMIT
    ]);

    const { io, emit } = makeMockIo();
    const result = await postImagesToTealus({
      roomId: 'room-1',
      sender: TEST_SENDER,
      mediaInfos: [mkMediaInfo('a.jpg'), mkMediaInfo('b.jpg')],
      content: '[小野仙人@出品写真・動画]',
      io,
    });

    expect(result.message).toEqual(newMsg);
    expect(result.media).toEqual([mediaRow1, mediaRow2]);

    // message INSERT は 1 回だけ (= 1 メッセージに束ねる)
    const msgInserts = mockClient.query.mock.calls.filter((c) =>
      typeof c[0] === 'string' && c[0].includes('INSERT INTO messages'));
    expect(msgInserts.length).toBe(1);
    expect(msgInserts[0][1][2]).toBe('[小野仙人@出品写真・動画]'); // content = label

    // media INSERT は 2 回 (= 枚数分)
    const mediaInserts = mockClient.query.mock.calls.filter((c) =>
      typeof c[0] === 'string' && c[0].includes('INSERT INTO message_media'));
    expect(mediaInserts.length).toBe(2);

    // emit は 1 回、media 配列 2 件
    expect(emit).toHaveBeenCalledTimes(1);
    const emitted = emit.mock.calls[0][1] as { media: unknown[] };
    expect(emitted.media).toEqual([mediaRow1, mediaRow2]);
  });

  test('mediaInfos 空配列で throw', async () => {
    await expect(postImagesToTealus({
      roomId: 'room-1',
      sender: TEST_SENDER,
      mediaInfos: [],
    })).rejects.toThrow(/mediaInfos/);
  });
});

describe('LINE の写真の通知 (#463 ルームの管理者が選ぶ)', () => {
  const post = async () => {
    setupSqlSequence([{}, { rows: [{ id: 'msg-img', room_id: 'room-1', type: 'image' }] }, { rows: [{ id: 'media-1' }] }, {}]);
    const { io } = makeMockIo();
    await postImageToTealus({
      roomId: 'room-1', sender: TEST_SENDER, content: '[田中@出品]',
      mediaInfo: { filePath: '/tmp/x.jpg', relativePath: 'line/x.jpg', fileName: 'x.jpg', fileSize: 1, mimeType: 'image/jpeg' },
      io,
    });
  };
  beforeEach(() => { mockSendPush.mockClear(); mockPoolQuery.mockClear(); });

  test('既定 (設定オフ) では鳴らさない', async () => {
    await post();
    expect(mockPoolQuery).toHaveBeenCalledTimes(1);
    expect(mockSendPush).not.toHaveBeenCalled();
  });

  test('★ 設定オンなら鳴らす。本文は送り手ラベル + 種類', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ push_machine_posts: true }] });
    await post();
    expect(mockSendPush).toHaveBeenCalledTimes(1);
    expect(mockSendPush.mock.calls[0][2]).toMatchObject({ body: '[田中@出品] 📷 写真', data: { roomId: 'room-1', messageId: 'msg-img' } });
  });
});

// ★ リファクタリングループ 19 (12-01): 保存 (COMMIT) のあとで配信や通知が投げても、便は保存済みなので投げ返さない
//   (以前は音声だけが拾っていた。ほかの 5 本は ROLLBACK (効かない) して投げ、呼び手の routes/line.mts が
//   LINE の便との対応 (linkPosted) を書かずに飛ばした = その便への LINE の引用返信が引き当てられなくなった)
describe('保存のあとの失敗 (リファクタリングループ 19)', () => {
  const brokenIo = () => ({ to: jest.fn(() => { throw new Error('配信に失敗'); }) }) as unknown as Server;
  const mediaInfo = { filePath: '/tmp/a.jpg', relativePath: 'line-images/a.jpg', fileName: 'a.jpg', fileSize: 1, mimeType: 'image/jpeg' };
  const cases: Array<[string, () => Promise<{ message: unknown }>, number]> = [
    ['text', () => postTextToTealus({ roomId: 'r', sender: TEST_SENDER, content: 'こんにちは', io: brokenIo() }), 3],
    ['image', () => postImageToTealus({ roomId: 'r', sender: TEST_SENDER, mediaInfo, io: brokenIo() }), 4],
    ['images', () => postImagesToTealus({ roomId: 'r', sender: TEST_SENDER, mediaInfos: [mediaInfo], io: brokenIo() }), 4],
    ['file', () => postFileToTealus({ roomId: 'r', sender: TEST_SENDER, mediaInfo, io: brokenIo() }), 4],
    ['video', () => postVideoToTealus({ roomId: 'r', sender: TEST_SENDER, mediaInfo: { ...mediaInfo, mimeType: 'video/mp4' }, io: brokenIo() }), 4],
    ['voice', () => postVoiceToTealus({ roomId: 'r', sender: TEST_SENDER, mediaInfo: { ...mediaInfo, mimeType: 'audio/m4a' }, io: brokenIo() }), 5],
  ];
  test.each(cases)('★ %s: 配信が投げても便を返し、ROLLBACK しない', async (_kind, post, n) => {
    setupSqlSequence([{}, { rows: [{ id: 'saved' }] }, ...Array.from({ length: n - 2 }, () => ({ rows: [{ id: 'media' }] }))]);
    const result = await post();
    expect(result.message).toEqual({ id: 'saved' });
    expect(mockClient.query.mock.calls.map((c) => c[0])).not.toContain('ROLLBACK');
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  test('★ 保存の前に失敗したら ROLLBACK して投げる (今までどおり)', async () => {
    mockClient.query.mockReset();
    mockClient.query.mockImplementation((sql: unknown) => (String(sql).includes('INSERT INTO message_media') ? Promise.reject(new Error('DB')) : Promise.resolve({ rows: [{ id: 'm' }] })));
    await expect(postImageToTealus({ roomId: 'r', sender: TEST_SENDER, mediaInfo })).rejects.toThrow('DB');
    expect(mockClient.query.mock.calls.map((c) => c[0])).toContain('ROLLBACK');
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  test('★ ROLLBACK 自体が失敗しても元のエラーを投げる', async () => {
    mockClient.query.mockReset();
    mockClient.query.mockImplementation((sql: unknown) => {
      const s = String(sql);
      if (s.includes('INSERT INTO messages')) return Promise.reject(new Error('元のエラー'));
      if (s === 'ROLLBACK') return Promise.reject(new Error('接続が切れた'));
      return Promise.resolve({ rows: [] });
    });
    await expect(postTextToTealus({ roomId: 'r', sender: TEST_SENDER, content: 'x' })).rejects.toThrow('元のエラー');
  });

  test('★ ファイルで届いた画像も縦横を入れる (bot の push-file と同じ。以前はサムネイルだけ)', async () => {
    setupSqlSequence([{}, { rows: [{ id: 'm' }] }, { rows: [{ id: 'media' }] }, {}]);
    await postFileToTealus({ roomId: 'r', sender: TEST_SENDER, mediaInfo });
    const insert = mockClient.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO message_media'))!;
    expect(insert[1]).toEqual(expect.arrayContaining([100, 80]));
  });
});

/**
 * TTS core: Aivis Cloud API 合成 (自動読み上げ・読み上げボタン、ttsSpeak.mts が使う)
 *
 * ★ 12-15 構造の見直し D-1 (小野さん「使っていない」): 通話 (mediasoup) の PlainTransport へ流す送り
 *   (sendViaPlainTransport) と、それを使っていた rtc-server の CLI (tts-speak・tts-reader) は消した
 */
import https from 'node:https';

interface SynthesizeOptions {
  modelUuid: string;
  apiKey: string | undefined;
  timeout?: number;
}

/**
 * Aivis Cloud API で音声合成
 *
 * @param text 合成するテキスト
 * @returns WAV バッファ
 */
export function synthesize(text: string, { modelUuid, apiKey, timeout = 30000 }: SynthesizeOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({
      model_uuid: modelUuid,
      text,
      output_format: 'wav',
    });
    const req = https.request('https://api.aivis-project.com/v1/tts/synthesize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Content-Length': Buffer.byteLength(data),
      },
      timeout,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (res.statusCode === 200) resolve(buf);
        else reject(new Error(`TTS error ${res.statusCode}: ${buf.toString().substring(0, 200)}`));
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('TTS request timeout')); });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

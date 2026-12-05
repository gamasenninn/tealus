/**
 * アシスタントが部屋に渡せるファイルの種類 (2026-12-05 小野さん判断)。
 * ★ 12-04 から作ったファイルを添付できるようにしたが、種類は何でも通っていた。成果物の種類だけに限る
 */
import { extensionOf, isDeliverableName, notDeliverableMessage } from '../../src/services/deliverableFile.mts';

describe('isDeliverableName', () => {
  it('★ 成果物 (表・文書・画像・文字のファイル) は渡せる。大文字の拡張子も', () => {
    for (const n of ['売上.xlsx', 'report.PDF', 'グラフ.png', 'photo.JPG', 'summary.md', 'data.csv', 'output.py', '議事録.docx', 'drill.html', 'a.b.json']) {
      expect(isDeliverableName(n)).toBe(true);
    }
  });

  it('★ 実行ファイル・書庫・データベース・鍵・拡張子なしは渡せない', () => {
    for (const n of ['setup.exe', 'run.bat', 'lib.dll', 'all.zip', 'dump.sqlite', 'backup.db', 'id_rsa', 'auth.json.bak', '.env', 'report.pdf.exe', 'noext', 'trailing.']) {
      expect(isDeliverableName(n)).toBe(false);
    }
  });

  it('道が付いていても、最後の名前で見る', () => {
    expect(isDeliverableName('files/out/売上.xlsx')).toBe(true);
    expect(isDeliverableName('files/report.pdf/secret')).toBe(false);
  });
});

describe('extensionOf / notDeliverableMessage', () => {
  it('拡張子は小文字で返す。先頭の点だけの名前は拡張子なし', () => {
    expect(extensionOf('A.XLSX')).toBe('xlsx');
    expect(extensionOf('.env')).toBe('');
    expect(extensionOf('')).toBe('');
  });

  it('断る文には、何が渡せないかを書く', () => {
    expect(notDeliverableMessage('setup.exe')).toContain('.exe');
    expect(notDeliverableMessage('noext')).toContain('拡張子なし');
  });
});

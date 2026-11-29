import { holdAudio, releaseAudio } from '../../utils/audioExclusive';
import { notify } from '../../stores/confirmStore';
import { useEffect, useRef } from 'react';

interface CallWindowProps {
  callUrl: string;
  onEnd: () => void;
}

function CallWindow({ callUrl, onEnd }: CallWindowProps) {
  const winRef = useRef<Window | null>(null);

  useEffect(() => {
    // 別ウィンドウ/タブで通話画面を開く（トップレベルコンテキスト = スタンドアロンと同等の性能）
    const w = 800, h = 600;
    const left = (screen.width - w) / 2;
    const top = (screen.height - h) / 2;
    winRef.current = window.open(
      callUrl, 'tealus-call',
      `width=${w},height=${h},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no,resizable=yes`
    );

    // ★ 改善ループ 141→142: 窓を開けなかった (ポップアップを止められた等) ときは知らせる。通話は終えない
    //   (iPhone のホーム画面アプリでは開いても null が返るかもしれず、終えると相手の通話まで切れる)。
    //   音の掴みは窓が開けたときだけ取る (開けないまま掴むと、読み込み直すまで自動の読み上げが鳴らなかった)
    if (!winRef.current) {
      notify('通話の窓を開けませんでした。ブラウザのポップアップを許可してください (閉じるときは「通話中」の帯から)');
      return;
    }
    holdAudio('call');

    // ウィンドウが閉じられたら通話終了
    const timer = setInterval(() => {
      if (winRef.current?.closed) {
        clearInterval(timer);
        onEnd();
      }
    }, 1000);

    return () => {
      clearInterval(timer);
      releaseAudio('call');
      if (winRef.current && !winRef.current.closed) {
        winRef.current.close();
      }
    };
  }, [callUrl, onEnd]);

  // 親ウィンドウには何も描画しない
  return null;
}

export default CallWindow;

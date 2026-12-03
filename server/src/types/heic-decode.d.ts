// heic-decode (2.x) には型が無い。使う形だけ書く (services/heicToJpeg.mts)
declare module 'heic-decode' {
  interface DecodedImage {
    width: number;
    height: number;
    /** RGBA (1 画素 4 バイト) */
    data: Uint8ClampedArray;
  }
  export default function decode(input: { buffer: Buffer | ArrayBuffer | Uint8Array }): Promise<DecodedImage>;
}

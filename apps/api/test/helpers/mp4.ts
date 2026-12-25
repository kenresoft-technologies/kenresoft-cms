// Builds the few boxes of an MP4 that lib/video-metadata.ts reads, so a test can choose the format,
// size and length without a binary fixture. Not playable: there are no frames in it.

function u32(...values: number[]): number[] {
  return values.flatMap((value) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
}

const text = (value: string) => [...value].map((char) => char.charCodeAt(0));
const zeros = (count: number) => new Array<number>(count).fill(0);
const box = (type: string, ...content: number[][]) => {
  const body = content.flat();
  return [...u32(body.length + 8), ...text(type), ...body];
};

const UPRIGHT = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
const QUARTER_TURN = [0, 0x10000, 0, -0x10000, 0, 0, 0, 0, 0x40000000];

function track(kind: 'vide' | 'soun', codec: string, width: number, height: number, sideways: boolean): number[] {
  return box(
    'trak',
    box('tkhd', zeros(40), u32(...(sideways ? QUARTER_TURN : UPRIGHT)), u32(width * 65536, height * 65536)),
    box(
      'mdia',
      box('hdlr', zeros(8), text(kind), zeros(12)),
      box('minf', box('stbl', box('stsd', u32(0, 1), box(codec, zeros(16))))),
    ),
  );
}

export function mp4Bytes(
  options: {
    video?: string;
    audio?: string | null;
    width?: number;
    height?: number;
    seconds?: number;
    sideways?: boolean;
    payload?: number;
  } = {},
): Uint8Array {
  const { video = 'avc1', audio = 'mp4a', width = 720, height = 1280, seconds = 42.5, sideways = false, payload = 1000 } = options;
  return new Uint8Array([
    ...box('ftyp', text('isom'), u32(512), text('isomavc1')),
    // Numbered, so a test can tell which part of the file it was sent.
    ...box('mdat', Array.from({ length: payload }, (_, i) => i % 256)),
    ...box(
      'moov',
      box('mvhd', zeros(12), u32(1000, seconds * 1000), zeros(80)),
      track('vide', video, width, height, sideways),
      ...(audio ? [track('soun', audio, 0, 0, false)] : []),
    ),
  ]);
}

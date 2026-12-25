// Checks that a file really is a video every browser can play, and reads its size and length, from
// the file's own bytes. An MP4 (and an iPhone's .MOV, the same container) is a list of boxes: a
// 4-byte length, a 4-byte name, then the content, which can be more boxes. Everything needed here is
// in one small box called `moov`, so only that is read into memory, never the picture data.

const MAX_TOP_LEVEL_BOXES = 64;
// A `moov` holds a few bytes per frame. This is hours of video, far past any upload limit.
const MAX_MOOV_BYTES = 16 * 1024 * 1024;

const H264 = ['avc1', 'avc3'];
const HEVC = ['hvc1', 'hev1', 'dvh1', 'dvhe'];
const PLAYABLE_AUDIO = ['mp4a', '.mp3', 'Opus'];

const NOT_A_VIDEO = 'This is not a video the CMS can use. Upload an MP4 or MOV file.';

export interface ByteSource {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export type VideoInspection =
  | { ok: true; width: number | null; height: number | null; duration: number | null }
  | { ok: false; error: string };

interface Box {
  type: string;
  start: number;
  end: number;
}

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function fourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

// `available` is how much there is from the start of this box to the end of whatever holds it.
function readHeader(view: DataView, offset: number, available: number): { type: string; header: number; size: number } | null {
  if (view.byteLength - offset < 8) return null;
  let size = view.getUint32(offset);
  let header = 8;
  if (size === 1) {
    if (view.byteLength - offset < 16) return null;
    size = Number(view.getBigUint64(offset + 8));
    header = 16;
  } else if (size === 0) {
    size = available;
  }
  return size < header || size > available ? null : { type: fourCC(view, offset + 4), header, size };
}

function children(view: DataView, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const box = readHeader(view, offset, end - offset);
    if (!box) break;
    boxes.push({ type: box.type, start: offset + box.header, end: offset + box.size });
    offset += box.size;
  }
  return boxes;
}

function find(view: DataView, parent: Box, ...path: string[]): Box | undefined {
  let current: Box | undefined = parent;
  for (const type of path) {
    if (!current) return undefined;
    current = children(view, current.start, current.end).find((box) => box.type === type);
  }
  return current;
}

function readDuration(view: DataView, moov: Box): number | null {
  const mvhd = find(view, moov, 'mvhd');
  if (!mvhd) return null;
  const long = view.getUint8(mvhd.start) === 1;
  const timescale = view.getUint32(mvhd.start + (long ? 20 : 12));
  const length = long ? Number(view.getBigUint64(mvhd.start + 24)) : view.getUint32(mvhd.start + 16);
  // 0 or "all ones" is how a file recorded in pieces says it doesn't know its own length.
  if (!timescale || !length || length === 0xffffffff) return null;
  return Math.round((length / timescale) * 100) / 100;
}

// The size the video is shown at. A phone records sideways and stores "turn this a quarter", so
// width and height swap when the track's matrix has nothing on its diagonal.
function readSize(view: DataView, trak: Box): { width: number | null; height: number | null } {
  const tkhd = find(view, trak, 'tkhd');
  if (!tkhd) return { width: null, height: null };
  const matrix = tkhd.start + (view.getUint8(tkhd.start) === 1 ? 52 : 40);
  const width = Math.round(view.getUint32(matrix + 36) / 65536);
  const height = Math.round(view.getUint32(matrix + 40) / 65536);
  if (!width || !height) return { width: null, height: null };
  const quarterTurn = view.getInt32(matrix) === 0 && view.getInt32(matrix + 16) === 0;
  return quarterTurn ? { width: height, height: width } : { width, height };
}

function readTrack(view: DataView, trak: Box): { kind: string; codec: string } | null {
  const hdlr = find(view, trak, 'mdia', 'hdlr');
  const stsd = find(view, trak, 'mdia', 'minf', 'stbl', 'stsd');
  if (!hdlr || !stsd || stsd.end - stsd.start < 16) return null;
  return { kind: fourCC(view, hdlr.start + 8), codec: fourCC(view, stsd.start + 12) };
}

function inspectMoov(bytes: Uint8Array): VideoInspection {
  const view = viewOf(bytes);
  const moov: Box = { type: 'moov', start: 0, end: view.byteLength };
  const tracks = children(view, moov.start, moov.end)
    .filter((box) => box.type === 'trak')
    .map((trak) => ({ trak, info: readTrack(view, trak) }));

  const video = tracks.find((track) => track.info?.kind === 'vide');
  if (!video?.info) return { ok: false, error: 'This file has no picture in it. Upload a video.' };

  if (HEVC.includes(video.info.codec)) {
    return {
      ok: false,
      error:
        "This video is in the iPhone's HEVC format, which many visitors' browsers can't play. Save it as H.264 " +
        '(on an iPhone: Settings, Camera, Formats, Most Compatible, for new recordings) and upload it again.',
    };
  }
  if (!H264.includes(video.info.codec)) {
    return { ok: false, error: "This video's format doesn't play in every browser. Save it as an H.264 MP4 and upload it again." };
  }

  const audio = tracks.filter((track) => track.info?.kind === 'soun');
  if (audio.length > 0 && !audio.some((track) => PLAYABLE_AUDIO.includes(track.info!.codec))) {
    return { ok: false, error: "This video's sound won't play in every browser. Save it as an MP4 with AAC sound and upload it again." };
  }

  return { ok: true, ...readSize(view, video.trak), duration: readDuration(view, moov) };
}

export async function inspectVideo(source: ByteSource): Promise<VideoInspection> {
  try {
    let offset = 0;
    for (let i = 0; i < MAX_TOP_LEVEL_BOXES && offset + 8 <= source.size; i++) {
      const available = source.size - offset;
      const box = readHeader(viewOf(await source.read(offset, Math.min(16, available))), 0, available);
      // Every MP4 and MOV in use today opens with `ftyp`; anything else isn't one.
      if (i === 0 && box?.type !== 'ftyp') return { ok: false, error: NOT_A_VIDEO };
      if (!box) break;
      if (box.type === 'moov') {
        if (box.size > MAX_MOOV_BYTES) return { ok: false, error: NOT_A_VIDEO };
        return inspectMoov(await source.read(offset + box.header, box.size - box.header));
      }
      offset += box.size;
    }
  } catch (error) {
    // Reading past the end of a damaged box.
    if (!(error instanceof RangeError)) throw error;
  }
  return { ok: false, error: 'This video is incomplete or damaged. Try exporting or sending it again.' };
}

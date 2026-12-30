/** Read a few ISO base media boxes without bringing an entire recording into JS memory. */
import * as FileSystem from 'expo-file-system';
import { base64ToBytes } from './base64';

export interface VideoMetadata {
  durationSec?: number;
  hasAudio?: boolean;
  recordedAt?: Date;
}

const MAX_HEADER_READS = 64;
const PAGE = 4096;
const QUICKTIME_EPOCH = 2_082_844_800;

function uint64(view: DataView, pos: number): number {
  return view.getUint32(pos) * 0x1_0000_0000 + view.getUint32(pos + 4);
}

function code(view: DataView, pos: number): string {
  return String.fromCharCode(view.getUint8(pos), view.getUint8(pos + 1), view.getUint8(pos + 2), view.getUint8(pos + 3));
}

/**
 * Prefer the declared movie duration to a JS wall clock that includes recorder start/stop delays.
 * Only walk moov / trak / mdia. Seek over mdat even when it precedes moov. Reject unsupported
 * or malformed metadata softly: callers can still save, play and export the original file.
 */
export async function readVideoMetadata(uri: string, size: number): Promise<VideoMetadata> {
  if (!Number.isSafeInteger(size) || size < 32 || size > 0x7fffffff) return {};
  let page = new Uint8Array(0);
  let pageStart = 0;
  let remaining = MAX_HEADER_READS;
  const header = async (offset: number, length: number): Promise<DataView> => {
    if (offset + length > size) throw new Error('Short video header');
    if (offset < pageStart || offset + length > pageStart + page.length) {
      if (--remaining < 0) throw new Error('Too many video headers');
      const data = await FileSystem.readAsStringAsync(uri, {
        encoding: FileSystem.EncodingType.Base64,
        position: offset,
        length: Math.min(size - offset, PAGE),
      });
      page = base64ToBytes(data);
      pageStart = offset;
      if (page.length < length) throw new Error('Truncated video header');
    }
    return new DataView(page.buffer, page.byteOffset + offset - pageStart, length);
  };

  let boxes = 0;
  let hasVideo = false;
  let hasAudio = false;
  const metadata: VideoMetadata = {};
  const scan = async (start: number, end: number, parent: string): Promise<void> => {
    for (let pos = start; pos + 8 <= end;) {
      if (++boxes > 256) throw new Error('Too many video boxes');
      const basic = await header(pos, 8);
      const kind = code(basic, 4);
      const shortSize = basic.getUint32(0);
      const headerSize = shortSize === 1 ? 16 : 8;
      const length = shortSize === 1 ? uint64(await header(pos, 16), 8) : shortSize || end - pos;
      if (!Number.isSafeInteger(length) || length < headerSize || length > end - pos) throw new Error('Invalid video box');
      const payload = pos + headerSize;
      const next = pos + length;
      if ((parent === '' && kind === 'moov') || (parent === 'moov' && kind === 'trak') || (parent === 'trak' && kind === 'mdia')) {
        await scan(payload, next, kind);
        if (kind === 'moov') break;
      } else if (parent === 'moov' && kind === 'mvhd' && next - payload >= 20) {
        const version = (await header(payload, 1)).getUint8(0);
        if (version === 0 || (version === 1 && next - payload >= 32)) {
          const info = await header(payload, version ? 32 : 20);
          const scale = info.getUint32(version ? 20 : 12);
          const ticks = version ? uint64(info, 24) : info.getUint32(16);
          if (scale && ticks > 0 && ticks !== 0xffffffff && Number.isSafeInteger(ticks)) {
            metadata.durationSec = ticks / scale;
          }
          const stamp = version ? uint64(info, 4) : info.getUint32(4);
          const ms = (stamp - QUICKTIME_EPOCH) * 1000;
          if (ms > 0 && ms <= Date.now() + 24 * 3600 * 1000) metadata.recordedAt = new Date(ms);
        }
      } else if (parent === 'mdia' && kind === 'hdlr' && next - payload >= 12) {
        const handler = code(await header(payload, 12), 8);
        if (handler === 'soun') hasAudio = true;
        if (handler === 'vide') hasVideo = true;
      }
      pos = next;
    }
  };
  try {
    await scan(0, size, '');
    if (hasVideo) metadata.hasAudio = hasAudio;
  } catch {
    // Some manufacturers append proprietary atoms. Do not infer a missing audio track.
  }
  return metadata;
}

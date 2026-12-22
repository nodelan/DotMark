export interface ZipEntry {
  path: string;
  content: string | Uint8Array;
}

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let v = i;
  for (let bit = 0; bit < 8; bit++) v = (v & 1) ? (0xedb88320 ^ (v >>> 1)) : (v >>> 1);
  crcTable[i] = v >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; day: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f),
    day: (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f),
  };
}

function writeCommonHeader(
  view: DataView,
  offset: number,
  time: number,
  day: number,
  crc: number,
  dataLen: number,
  nameLen: number,
): void {
  view.setUint16(offset, 20, true); // version needed
  view.setUint16(offset + 2, 0x0800, true); // UTF-8 filename flag (method at +4 stays 0 = store)
  view.setUint16(offset + 6, time, true);
  view.setUint16(offset + 8, day, true);
  view.setUint32(offset + 10, crc, true);
  view.setUint32(offset + 14, dataLen, true);
  view.setUint32(offset + 18, dataLen, true);
  view.setUint16(offset + 22, nameLen, true);
}

export function createZip(entries: ZipEntry[], at = new Date()): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const { time, day } = dosDateTime(at);
  const prepared = entries.map(entry => {
    const nameBytes = encoder.encode(entry.path.replace(/^\/+/, ''));
    const dataBytes = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    return { nameBytes, dataBytes, crc: crc32(dataBytes) };
  });

  const localSize = prepared.reduce((sum, item) => sum + 30 + item.nameBytes.length + item.dataBytes.length, 0);
  const centralSize = prepared.reduce((sum, item) => sum + 46 + item.nameBytes.length, 0);

  // ArrayBuffer is zero-initialized, so unused/zero fields (compression=store, disk=0, attrs=0) need no writes.
  const buffer = new ArrayBuffer(localSize + centralSize + 22);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const offsets: number[] = [];

  let cursor = 0;
  for (const item of prepared) {
    offsets.push(cursor);
    view.setUint32(cursor, 0x04034b50, true);
    writeCommonHeader(view, cursor + 4, time, day, item.crc, item.dataBytes.length, item.nameBytes.length);
    cursor += 30;
    bytes.set(item.nameBytes, cursor);
    cursor += item.nameBytes.length;
    bytes.set(item.dataBytes, cursor);
    cursor += item.dataBytes.length;
  }

  const centralStart = cursor;
  prepared.forEach((item, index) => {
    view.setUint32(cursor, 0x02014b50, true);
    view.setUint16(cursor + 4, 20, true); // version made by
    writeCommonHeader(view, cursor + 6, time, day, item.crc, item.dataBytes.length, item.nameBytes.length);
    view.setUint32(cursor + 42, offsets[index]!, true);
    cursor += 46;
    bytes.set(item.nameBytes, cursor);
    cursor += item.nameBytes.length;
  });

  view.setUint32(cursor, 0x06054b50, true);
  view.setUint16(cursor + 8, prepared.length, true);
  view.setUint16(cursor + 10, prepared.length, true);
  view.setUint32(cursor + 12, centralSize, true);
  view.setUint32(cursor + 16, centralStart, true);

  return bytes;
}

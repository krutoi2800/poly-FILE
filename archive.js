// ZIP with stored entries. Read one chunk at a time for CRC-32 and keep the original blobs as parts.
const encoder = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

async function checksum(blob) {
  let crc = 0xffffffff;
  for (let offset = 0; offset < blob.size; offset += 262144) {
    const bytes = new Uint8Array(await blob.slice(offset, offset + 262144).arrayBuffer());
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function header(size) {
  const buffer = new ArrayBuffer(size);
  const view = new DataView(buffer);
  return {
    buffer,
    word: (offset, value) => view.setUint16(offset, value, true),
    long: (offset, value) => view.setUint32(offset, value, true),
  };
}

export async function makeArchive(files, date) {
  const local = [];
  const directory = [];
  const names = new Set();
  const zipTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const zipDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  let offset = 0;
  let directorySize = 0;
  for (const file of files) {
    const base = file.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_') || 'file';
    const extension = base.lastIndexOf('.');
    let unique = base;
    for (let duplicate = 2; names.has(unique.toLowerCase()); duplicate++) {
      unique = extension > 0
        ? base.slice(0, extension) + ' (' + duplicate + ')' + base.slice(extension)
        : base + ' (' + duplicate + ')';
    }
    names.add(unique.toLowerCase());
    const name = encoder.encode(unique);
    const crc = await checksum(file.blob);
    const entry = header(30);
    entry.long(0, 0x04034b50);
    entry.word(4, 20);
    entry.word(6, 0x800);
    entry.word(10, zipTime);
    entry.word(12, zipDate);
    entry.long(14, crc);
    entry.long(18, file.blob.size);
    entry.long(22, file.blob.size);
    entry.word(26, name.length);
    const central = header(46);
    central.long(0, 0x02014b50);
    central.word(4, 20);
    central.word(6, 20);
    central.word(8, 0x800);
    central.word(12, zipTime);
    central.word(14, zipDate);
    central.long(16, crc);
    central.long(20, file.blob.size);
    central.long(24, file.blob.size);
    central.word(28, name.length);
    central.long(42, offset);
    local.push(entry.buffer, name, file.blob);
    directory.push(central.buffer, name);
    offset += 30 + name.length + file.blob.size;
    directorySize += 46 + name.length;
  }
  const end = header(22);
  end.long(0, 0x06054b50);
  end.word(8, files.length);
  end.word(10, files.length);
  end.long(12, directorySize);
  end.long(16, offset);
  return new Blob([...local, ...directory, end.buffer], { type: 'application/zip' });
}

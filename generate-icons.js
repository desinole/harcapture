// Generates simple PNG icons (a red "record" dot on a blue rounded square)
// without external dependencies. Run: node generate-icons.js
const fs = require("fs");
const zlib = require("zlib");
const path = require("path");

function crc32(buf) {
  let c;
  const table = crc32.table || (crc32.table = (() => {
    const t = [];
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })());
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(size) {
  const w = size, h = size;
  // RGBA pixel buffer with a 1-byte filter prefix per row.
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  const cx = w / 2, cy = h / 2;
  const corner = size * 0.18;
  const dotR = size * 0.26;

  function rounded(x, y) {
    // distance to nearest rounded-rect edge test
    const rx = Math.min(x, w - 1 - x);
    const ry = Math.min(y, h - 1 - y);
    if (rx >= corner || ry >= corner) return true;
    const dx = corner - rx, dy = corner - ry;
    return dx * dx + dy * dy <= corner * corner;
  }

  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const o = y * (stride + 1) + 1 + x * 4;
      const inSquare = rounded(x, y);
      const d = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
      let r, g, b, a;
      if (!inSquare) {
        r = g = b = a = 0;
      } else if (d <= dotR) {
        r = 0xd1; g = 0x34; b = 0x38; a = 255; // record red
      } else {
        r = 0x0f; g = 0x6c; b = 0xbd; a = 255; // blue
      }
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type RGBA
  ihdr[10] = 0;  // compression
  ihdr[11] = 0;  // filter
  ihdr[12] = 0;  // interlace

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const dir = path.join(__dirname, "icons");
fs.mkdirSync(dir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(dir, `icon${size}.png`), makePng(size));
  console.log(`wrote icons/icon${size}.png`);
}

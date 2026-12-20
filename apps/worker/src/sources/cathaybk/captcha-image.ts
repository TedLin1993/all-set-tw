/**
 * 國泰登入驗證碼的自動辨識前處理。數字筆畫是暗紫／深藍；干擾線固定為純藍與暗紅，
 * 其餘是零散雜點。只保留筆畫並放大成黑白圖，辨識率明顯高於原圖。
 * 不補回被干擾線切斷的筆畫：干擾線常橫越數字，補線會把 6 的開口補成 0。
 */
const SCALE = 4;
const PADDING = 4;

/** 以 canvas `getImageData` 的 RGBA 像素產生供辨識用的灰階 PNG。 */
export async function cleanCathayCaptcha(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
): Promise<ArrayBuffer> {
  const stroke: boolean[] = [];
  for (let index = 0; index < width * height; index++) {
    const r = rgba[index * 4]!;
    const g = rgba[index * 4 + 1]!;
    const b = rgba[index * 4 + 2]!;
    stroke.push(
      g < 60 && b >= 51 && r <= 102 && !(r === 0 && g === 0 && b === 255),
    );
  }

  const outputWidth = (width + PADDING * 2) * SCALE;
  const outputHeight = (height + PADDING * 2) * SCALE;
  const rowLength = outputWidth + 1;
  // 每列開頭是 PNG filter byte（0），其餘先填白色。
  const rows = new Uint8Array(rowLength * outputHeight).fill(255);
  for (let y = 0; y < outputHeight; y++) rows[y * rowLength] = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!stroke[y * width + x]) continue;
      // 相鄰筆畫點少於兩個的是孤立雜點。
      let neighbors = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (
            (dx || dy) &&
            nx >= 0 &&
            nx < width &&
            ny >= 0 &&
            ny < height &&
            stroke[ny * width + nx]
          )
            neighbors++;
        }
      }
      if (neighbors < 2) continue;
      for (let sy = 0; sy < SCALE; sy++) {
        const start =
          ((y + PADDING) * SCALE + sy) * rowLength + 1 + (x + PADDING) * SCALE;
        rows.fill(0, start, start + SCALE);
      }
    }
  }

  return encodeGrayscalePng(rows, outputWidth, outputHeight);
}

async function encodeGrayscalePng(
  rows: Uint8Array<ArrayBuffer>,
  width: number,
  height: number,
) {
  const compressed = new Uint8Array(
    await new Response(
      new Blob([rows]).stream().pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  );
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bit depth
  header[9] = 0; // grayscale
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", new Uint8Array()),
  ];
  const png = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png.buffer;
}

function pngChunk(type: string, data: Uint8Array) {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  for (let index = 0; index < 4; index++)
    chunk[4 + index] = type.charCodeAt(index);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

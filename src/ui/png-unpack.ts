/**
 * Browser-side PNG Character Card V2/V3 unpacker & thumbnail generator.
 * Extracts a single `ccv3` or `chara` metadata JSON directly in the browser
 * and compresses the avatar to a lightweight thumbnail so multi-MB PNG cards
 * never blow past MCP App IPC payload limits.
 */

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function bytesToLatin1(bytes: Uint8Array, start: number, end: number): string {
  const chunk = 0x8000;
  let out = '';
  for (let i = start; i < end; i += chunk) {
    const slice = bytes.subarray(i, Math.min(end, i + chunk));
    out += String.fromCharCode(...slice);
  }
  return out;
}

const SUPPORTED_CARD_KEYWORDS = ['ccv3', 'chara', 'roleplayhubcard'] as const;

function decodeBase64ToUtf8(b64: string): string {
  const cleaned = b64.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function decodeCardPayloadText(rawPayload: string): string {
  const trimmed = rawPayload.trim();
  const jsonText = trimmed.startsWith('{') ? trimmed : decodeBase64ToUtf8(trimmed);
  // Validate JSON upfront so malformed cards fail fast with a clear message
  JSON.parse(jsonText);
  return jsonText;
}

async function inflateZlibBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前环境不支持解压 zTXt / 压缩 iTXt 元数据块');
  }
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  void writer.write(copy).then(() => writer.close(), (err) => writer.abort(err));
  const resp = new Response(stream.readable);
  return new Uint8Array(await resp.arrayBuffer());
}

interface RawPngTextEntry {
  keyword: string;
  compressed: boolean;
  bytes: Uint8Array;
  isUtf8: boolean;
}

function scanPngCardChunks(buffer: ArrayBuffer): Map<string, RawPngTextEntry> {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 8) {
    throw new Error('无效的 PNG 文件：文件长度不足');
  }
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new Error('无效的 PNG 文件：缺少 PNG 文件头签名');
    }
  }

  const view = new DataView(buffer);
  const textChunks = new Map<string, RawPngTextEntry>();
  const wanted = new Set<string>(SUPPORTED_CARD_KEYWORDS);
  let offset = 8;

  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = bytesToLatin1(bytes, offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > bytes.length) {
      break;
    }

    if (type === 'tEXt') {
      let nullIdx = -1;
      for (let i = dataStart; i < dataEnd; i += 1) {
        if (bytes[i] === 0) {
          nullIdx = i;
          break;
        }
      }
      if (nullIdx !== -1) {
        const keyword = bytesToLatin1(bytes, dataStart, nullIdx).toLowerCase();
        if (wanted.has(keyword)) {
          textChunks.set(keyword, {
            keyword,
            compressed: false,
            bytes: bytes.subarray(nullIdx + 1, dataEnd),
            isUtf8: false,
          });
        }
      }
    } else if (type === 'zTXt') {
      let nullIdx = -1;
      for (let i = dataStart; i < dataEnd; i += 1) {
        if (bytes[i] === 0) {
          nullIdx = i;
          break;
        }
      }
      if (nullIdx !== -1 && nullIdx + 2 <= dataEnd) {
        const keyword = bytesToLatin1(bytes, dataStart, nullIdx).toLowerCase();
        const method = bytes[nullIdx + 1];
        if (wanted.has(keyword) && method === 0) {
          textChunks.set(keyword, {
            keyword,
            compressed: true,
            bytes: bytes.subarray(nullIdx + 2, dataEnd),
            isUtf8: true,
          });
        }
      }
    } else if (type === 'iTXt') {
      // iTXt: keyword \0 compressionFlag(1) compressionMethod(1) langTag \0 translatedKeyword \0 text
      let nullIdx = -1;
      for (let i = dataStart; i < dataEnd; i += 1) {
        if (bytes[i] === 0) {
          nullIdx = i;
          break;
        }
      }
      if (nullIdx !== -1 && nullIdx + 3 <= dataEnd) {
        const keyword = bytesToLatin1(bytes, dataStart, nullIdx).toLowerCase();
        const compressionFlag = bytes[nullIdx + 1];
        const compressionMethod = bytes[nullIdx + 2];
        if (wanted.has(keyword) && (compressionFlag === 0 || (compressionFlag === 1 && compressionMethod === 0))) {
          let cursor = nullIdx + 3;
          let zeros = 0;
          while (cursor < dataEnd && zeros < 2) {
            if (bytes[cursor] === 0) zeros += 1;
            cursor += 1;
          }
          if (zeros === 2 && cursor < dataEnd) {
            textChunks.set(keyword, {
              keyword,
              compressed: compressionFlag === 1,
              bytes: bytes.subarray(cursor, dataEnd),
              isUtf8: true,
            });
          }
        }
      }
    }

    if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  return textChunks;
}

function pickCardEntry(
  textChunks: Map<string, RawPngTextEntry>,
  allowCompressed: boolean,
): RawPngTextEntry | undefined {
  for (const key of SUPPORTED_CARD_KEYWORDS) {
    const entry = textChunks.get(key);
    if (entry && (allowCompressed || !entry.compressed)) return entry;
  }
  return undefined;
}

export function extractCardJsonFromPngBuffer(buffer: ArrayBuffer): string {
  const textChunks = scanPngCardChunks(buffer);
  const entry = pickCardEntry(textChunks, false);
  if (!entry) {
    throw new Error('该 PNG 图片中未找到角色卡元数据（缺少 ccv3、chara 或 RoleplayHubCard 数据块）');
  }
  const rawPayload = entry.isUtf8
    ? new TextDecoder('utf-8').decode(entry.bytes)
    : bytesToLatin1(entry.bytes, 0, entry.bytes.length);
  return decodeCardPayloadText(rawPayload);
}

export async function extractCardJsonFromPngBufferAsync(buffer: ArrayBuffer): Promise<string> {
  const textChunks = scanPngCardChunks(buffer);
  const entry = pickCardEntry(textChunks, true);
  if (!entry) {
    throw new Error('该 PNG 图片中未找到角色卡元数据（缺少 ccv3、chara 或 RoleplayHubCard 数据块）');
  }
  const resolvedBytes = entry.compressed ? await inflateZlibBytes(entry.bytes) : entry.bytes;
  const rawPayload = entry.isUtf8 || entry.compressed
    ? new TextDecoder('utf-8').decode(resolvedBytes)
    : bytesToLatin1(resolvedBytes, 0, resolvedBytes.length);
  return decodeCardPayloadText(rawPayload);
}

export async function createThumbnailDataUrl(file: Blob, maxSize = 160): Promise<string | undefined> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return undefined;
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('image decode failed'));
      el.src = objectUrl;
    });

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) return undefined;

    const scale = Math.min(1, maxSize / Math.max(srcW, srcH));
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(img, 0, 0, dstW, dstH);

    const webp = canvas.toDataURL('image/webp', 0.82);
    if (webp.startsWith('data:image/webp')) {
      return webp;
    }
    return canvas.toDataURL('image/jpeg', 0.82);
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function unpackCharacterCardPng(
  file: File,
): Promise<{ jsonText: string; avatarDataUrl?: string }> {
  const buf = await file.arrayBuffer();
  const jsonText = await extractCardJsonFromPngBufferAsync(buf);
  const avatarDataUrl = await createThumbnailDataUrl(file, 160);
  return { jsonText, avatarDataUrl };
}

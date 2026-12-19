import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { CharacterCard, Lorebook, RegexScript, TavernHelperScript } from './types.js';
import { parseLorebookJson } from './lorebook-engine.js';
import { normalizeScriptButtons } from './helper-scripts.js';
import { collectRawRegexScripts, normalizeRawRegexScript } from './regex-normalize.js';
import { extractUiTemplates } from './ui-template-engine.js';

export function extractOriginsFromText(text: string, out: Set<string>): void {
  // Protocol-relative URLs need an HTML/CSS context. A JS line comment is not a resource.
  const urls = /https?:\/\/[a-z0-9.-]+(?::\d+)?|(?:\b(?:src|href)\s*=\s*['"]|\burl\(\s*['"]?)(\/\/[a-z0-9.-]+(?::\d+)?)/gi;
  for (const match of text.matchAll(urls)) {
    const m = match[1] ? 'https:' + match[1] : match[0];
    if (m.includes('w3.org') || m.includes('..')) continue;
    try {
      const u = new URL(m);
      if (
        (u.protocol === 'https:' || u.protocol === 'http:') &&
        u.hostname.includes('.') &&
        !/^\.|\.$/.test(u.hostname)
      ) {
        out.add(u.origin);
      }
    } catch {
      // ignore invalid URL
    }
  }
}

function extractExtensionOrigins(extensions: Record<string, unknown>, origins: Set<string>): void {
  const pending: unknown[] = [extensions];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') extractOriginsFromText(value, origins);
    else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      for (const child of Object.values(value)) pending.push(child);
    }
  }
}

export function addCardMediaOrigins(
  lorebook: Lorebook | undefined, extensions: Record<string, unknown> | undefined, origins: Set<string>,
): void {
  for (const entry of lorebook?.entries ?? []) extractOriginsFromText(entry.content, origins);
  if (extensions) extractExtensionOrigins(extensions, origins);
}

export function extractTavernHelperScripts(
  rawHelper: unknown,
  origins?: Set<string>,
): TavernHelperScript[] {
  let rawList: unknown[] = [];
  if (Array.isArray(rawHelper)) {
    // Support tuple-map format: [["scripts", [...]], ["variables", {...}]]
    const scriptsTuple = rawHelper.find(
      (entry) => Array.isArray(entry) && entry[0] === 'scripts' && Array.isArray(entry[1]),
    ) as [string, unknown[]] | undefined;
    if (scriptsTuple) {
      rawList = scriptsTuple[1];
    }
  } else if (rawHelper && typeof rawHelper === 'object') {
    const obj = rawHelper as Record<string, unknown>;
    if (Array.isArray(obj.scripts)) {
      rawList = obj.scripts;
    }
  }

  const out: TavernHelperScript[] = [];
  let nextIdx = 0;
  const collectScripts = (list: unknown[], parentEnabled: boolean, depth: number): void => {
    if (depth > 10 || !Array.isArray(list)) return;
    for (const item of list) {
      const idx = nextIdx++;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const payload =
        rec.value && typeof rec.value === 'object' && !Array.isArray(rec.value)
          ? (rec.value as Record<string, unknown>)
          : rec;
      const itemEnabled = parentEnabled && payload.enabled !== false;

      const isFolder =
        rec.type === 'folder' ||
        payload.type === 'folder' ||
        Array.isArray(payload.scripts) ||
        Array.isArray(payload.children);
      if (isFolder) {
        const nested = Array.isArray(payload.scripts)
          ? payload.scripts
          : Array.isArray(payload.children)
            ? payload.children
            : [];
        collectScripts(nested, itemEnabled, depth + 1);
        if (!payload.content) continue;
      }

      const content = String(payload.content ?? '');
      if (!content && !payload.name) continue;
      if (origins) extractOriginsFromText(content, origins);
      const id = [payload.id, rec.id].find((v): v is string => typeof v === 'string' && !!v.trim());
      const rawButton = payload.button as Record<string, unknown> | undefined;
      const info = typeof payload.info === 'string' ? payload.info : undefined;
      const dataObj =
        payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
          ? (payload.data as Record<string, unknown>)
          : undefined;
      out.push({
        id: id ?? `script-${idx}`,
        name: String(payload.name ?? 'Unnamed Script'),
        content,
        enabled: itemEnabled,
        ...(info !== undefined ? { info } : {}),
        ...(dataObj ? { data: dataObj } : {}),
        ...(rawButton && typeof rawButton === 'object' && !Array.isArray(rawButton) ? {
          button: { enabled: rawButton.enabled !== false, buttons: normalizeScriptButtons(rawButton.buttons) },
        } : {}),
      });
    }
  };
  collectScripts(rawList, true, 0);
  return out;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function slugifyId(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const hash = crypto.createHash('sha1').update(name + Date.now()).digest('hex').slice(0, 6);
  return `${base || 'card'}-${hash}`;
}

function decodeCardPayload(raw: Buffer): string {
  const utf8Text = raw.toString('utf8').trim();
  if (!utf8Text) {
    throw new Error('Empty character card metadata payload');
  }
  if (utf8Text.startsWith('{')) {
    JSON.parse(utf8Text);
    return utf8Text;
  }
  const compact = raw.toString('latin1').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = compact + '='.repeat((4 - (compact.length % 4)) % 4);
  const decoded = Buffer.from(padded, 'base64').toString('utf8');
  JSON.parse(decoded);
  return decoded;
}

/**
 * Extracts SillyTavern (`ccv3`/`chara`) or RP-Hub (`RoleplayHubCard`) metadata
 * from PNG `tEXt`, `zTXt`, or `iTXt` chunks (compressed or uncompressed).
 */
export function parseCharacterCardPng(buffer: Buffer, fallbackName = 'Unnamed Character'): CharacterCard {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG file: missing PNG signature');
  }

  const textChunks = new Map<string, Buffer>();
  let offset = 8;

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > buffer.length) {
      break;
    }

    const chunkData = buffer.subarray(dataStart, dataEnd);
    if (type === 'tEXt') {
      const nullIdx = chunkData.indexOf(0);
      if (nullIdx !== -1) {
        const keyword = chunkData.toString('latin1', 0, nullIdx).toLowerCase();
        textChunks.set(keyword, chunkData.subarray(nullIdx + 1));
      }
    } else if (type === 'zTXt') {
      const nullIdx = chunkData.indexOf(0);
      if (nullIdx !== -1 && nullIdx + 2 <= chunkData.length) {
        const keyword = chunkData.toString('latin1', 0, nullIdx).toLowerCase();
        const method = chunkData[nullIdx + 1];
        if (method === 0) {
          try {
            textChunks.set(keyword, zlib.inflateSync(chunkData.subarray(nullIdx + 2)));
          } catch {
            // ignore corrupted zTXt chunk
          }
        }
      }
    } else if (type === 'iTXt') {
      const nullIdx = chunkData.indexOf(0);
      if (nullIdx !== -1 && nullIdx + 3 <= chunkData.length) {
        const keyword = chunkData.toString('latin1', 0, nullIdx).toLowerCase();
        const compressionFlag = chunkData[nullIdx + 1];
        const compressionMethod = chunkData[nullIdx + 2];
        let cursor = nullIdx + 3;
        let zeros = 0;
        while (cursor < chunkData.length && zeros < 2) {
          if (chunkData[cursor] === 0) zeros += 1;
          cursor += 1;
        }
        if (zeros === 2 && cursor < chunkData.length) {
          const textBytes = chunkData.subarray(cursor);
          if (compressionFlag === 0) {
            textChunks.set(keyword, textBytes);
          } else if (compressionFlag === 1 && compressionMethod === 0) {
            try {
              textChunks.set(keyword, zlib.inflateSync(textBytes));
            } catch {
              // ignore corrupted compressed iTXt chunk
            }
          }
        }
      }
    }

    if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4; // skip CRC
  }

  const rawPayload =
    textChunks.get('ccv3') ??
    textChunks.get('chara') ??
    textChunks.get('roleplayhubcard');
  if (!rawPayload) {
    throw new Error('PNG does not contain character metadata (ccv3, chara, or RoleplayHubCard chunk)');
  }

  const jsonStr = decodeCardPayload(rawPayload);
  const parsed = JSON.parse(jsonStr);
  const avatarDataUrl = `data:image/png;base64,${buffer.toString('base64')}`;

  return parseCharacterCardJson(parsed, { avatarDataUrl, fallbackName });
}

export function parseCharacterCardJson(
  raw: unknown,
  opts?: { avatarDataUrl?: string; fallbackName?: string; id?: string },
): CharacterCard {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Character card JSON must be an object');
  }

  const obj = raw as Record<string, unknown>;
  // V2 / V3 wrap core fields inside `data`
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;

  const name = String(data.name ?? obj.name ?? opts?.fallbackName ?? 'Unnamed Character').trim();
  const avatar = data.avatar ?? obj.avatar;

  let embeddedLorebook: Lorebook | undefined;
  if (data.character_book && typeof data.character_book === 'object') {
    embeddedLorebook = parseLorebookJson(data.character_book, `${name} - Character Book`);
  }

  const tagsRaw = data.tags;
  const tags = Array.isArray(tagsRaw) ? tagsRaw.map((t) => String(t)) : [];

  // Generic extraction of card extensions: regex_scripts, tavern_helper.scripts, custom extensions, and image origins
  const ext = (data.extensions && typeof data.extensions === 'object'
    ? data.extensions
    : {}) as Record<string, unknown>;

  const origins = new Set<string>();
  const regexScripts: RegexScript[] = [];
  for (const rs of collectRawRegexScripts(obj, data, ext)) {
    if (!rs || typeof rs !== 'object' || Array.isArray(rs)) continue;
    const normalized = normalizeRawRegexScript(rs as Record<string, unknown>);
    extractOriginsFromText(normalized.replaceString, origins);
    regexScripts.push(normalized);
  }

  const tavernHelperScripts = extractTavernHelperScripts(
    ext.tavern_helper ?? ext.TavernHelper,
    origins,
  );

  const uiTemplates = extractUiTemplates(obj, data, ext);
  for (const tpl of uiTemplates) {
    extractOriginsFromText(tpl.htmlTemplate, origins);
  }

  // Preserve arbitrary non-standard extension payloads (e.g. dch_portraits, dch_maps) generically
  const customExtensions = Object.fromEntries(
    Object.entries(ext).filter(
      ([key]) =>
        key !== 'regex_scripts' &&
        key !== 'tavern_helper' &&
        key !== 'TavernHelper' &&
        key !== 'rp_hub_ui_templates',
    ),
  );

  const firstMessage = String(data.first_mes ?? data.firstMessage ?? '');
  const rawAlts = data.alternate_greetings ?? data.alternateGreetings;
  const alternateGreetings = Array.isArray(rawAlts)
    ? rawAlts.map((g) => String(g ?? '')).filter((g) => g.length > 0)
    : [];

  extractOriginsFromText(firstMessage, origins);
  addCardMediaOrigins(embeddedLorebook, customExtensions, origins);
  for (const g of alternateGreetings) {
    extractOriginsFromText(g, origins);
  }

  return {
    id: opts?.id ?? slugifyId(name),
    name,
    creator: String(data.creator ?? obj.creator ?? '').trim() || undefined,
    characterVersion: String(data.character_version ?? obj.character_version ?? '').trim() || undefined,
    description: String(data.description ?? ''),
    personality: String(data.personality ?? ''),
    scenario: String(data.scenario ?? ''),
    firstMessage,
    alternateGreetings: alternateGreetings.length > 0 ? alternateGreetings : undefined,
    messageExample: String(data.mes_example ?? data.messageExample ?? ''),
    systemPrompt: String(data.system_prompt ?? data.systemPrompt ?? ''),
    postHistoryInstructions: String(data.post_history_instructions ?? data.postHistoryInstructions ?? ''),
    creatorNotes: String(data.creator_notes ?? data.creatorNotes ?? ''),
    tags,
    avatar: typeof avatar === 'string' ? avatar : undefined,
    avatarDataUrl: opts?.avatarDataUrl,
    embeddedLorebook,
    regexScripts: regexScripts.length > 0 ? regexScripts : undefined,
    tavernHelperScripts: tavernHelperScripts.length > 0 ? tavernHelperScripts : undefined,
    uiTemplates: uiTemplates.length > 0 ? uiTemplates : undefined,
    customExtensions: Object.keys(customExtensions).length > 0 ? customExtensions : undefined,
    resourceOrigins: origins.size > 0 ? Array.from(origins) : undefined,
    importedAt: new Date().toISOString(),
  };
}

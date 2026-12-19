import type { RegexScript } from './types.js';

/**
 * Normalizes `substituteRegex` across SillyTavern numeric enums (0/1/2)
 * and RP-Hub boolean flags (false -> 0, true -> 1).
 */
export function normalizeSubstituteRegex(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (value === true) return 1;
  return 0;
}

/**
 * Converts standalone PCRE-style inline modifiers `(?s)`, `(?i)`, `(?m)` into
 * JavaScript RegExp flags without touching character classes, escaped parens,
 * or lookarounds / non-capturing / named groups.
 */
export function normalizeRegexModifiers(
  pattern: string,
  flags = 'g',
): { pattern: string; flags: string } {
  if (!pattern || !pattern.includes('(?')) {
    return { pattern, flags };
  }
  let out = '';
  const flagSet = new Set(flags.split('').filter(Boolean));
  let inCharClass = false;
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) {
      out += ch + pattern[i + 1];
      i += 2;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      out += ch;
      i += 1;
      continue;
    }
    if (!inCharClass && ch === '(' && pattern[i + 1] === '?') {
      const m = pattern.slice(i).match(/^\(\?([sim]+)\)/);
      if (m) {
        for (const f of m[1]) flagSet.add(f);
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }

  return { pattern: out, flags: Array.from(flagSet).join('') };
}

/**
 * Parses a SillyTavern slash-delimited regex literal or bare pattern with optional
 * separate flags into `{ pattern, flags }`, folding inline `(?s)`/`(?i)`/`(?m)` flags.
 */
export function splitRegexAndFlags(
  rawPattern: string,
  fallbackFlags = 'g',
): { pattern: string; flags: string } | null {
  if (!rawPattern) return null;
  const trimmed = rawPattern.trim();
  if (!trimmed) return null;

  const slashMatch = trimmed.match(/^\/([\s\S]+)\/([gimsuyd]*)$/);
  if (slashMatch) {
    return normalizeRegexModifiers(slashMatch[1], slashMatch[2]);
  }
  return normalizeRegexModifiers(trimmed, fallbackFlags);
}

/**
 * Combines `findRegex`/`regex` and optional standalone `flags`/`regexFlags`
 * into the canonical SillyTavern `/pattern/flags` representation.
 */
export function composeFindRegex(rawPattern: unknown, rawFlags?: unknown): string {
  const source = typeof rawPattern === 'string' ? rawPattern : '';
  if (!source.trim()) return '';

  const trimmed = source.trim();
  const slashMatch = trimmed.match(/^\/([\s\S]+)\/([gimsuyd]*)$/);
  if (slashMatch) {
    const normalized = normalizeRegexModifiers(slashMatch[1], slashMatch[2]);
    return `/${normalized.pattern}/${normalized.flags}`;
  }

  const explicitFlags =
    typeof rawFlags === 'string' && /^[gimsuyd]*$/.test(rawFlags.trim())
      ? rawFlags.trim()
      : undefined;
  const normalized = normalizeRegexModifiers(source, explicitFlags ?? 'g');
  return `/${normalized.pattern}/${normalized.flags}`;
}

function parsePlacementList(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isInteger(item)) {
      out.push(item);
    } else if (typeof item === 'string' && item.trim() !== '') {
      const n = Number(item);
      if (Number.isInteger(n)) out.push(n);
    }
  }
  return out;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function regexSignature(script: RegexScript): string {
  if (script.id && script.id.trim()) {
    return `id:${script.id.trim()}`;
  }
  return JSON.stringify([
    script.scriptName,
    script.findRegex,
    script.replaceString,
    script.placement,
  ]);
}

/**
 * Collects raw regex entries from all four standard SillyTavern & RP-Hub locations:
 * `data.extensions.regex_scripts`, `root.extensions.regex_scripts`,
 * `data.regex_scripts`, and `root.regex_scripts`, preserving order and deduplicating.
 */
export function collectRawRegexScripts(
  rootObj: Record<string, unknown>,
  dataObj: Record<string, unknown>,
  dataExt: Record<string, unknown>,
): unknown[] {
  const rootExt = isPlainRecord(rootObj.extensions) ? rootObj.extensions : {};
  const sources = [
    dataExt.regex_scripts,
    rootExt.regex_scripts,
    dataObj.regex_scripts,
    rootObj.regex_scripts,
  ];
  const collected: unknown[] = [];
  const seen = new Set<string>();

  for (const list of sources) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isPlainRecord(item)) continue;
      const sig = regexSignature(normalizeRawRegexScript(item));
      if (seen.has(sig)) continue;
      seen.add(sig);
      collected.push(item);
    }
  }
  return collected;
}

/**
 * Normalizes a single raw regex rule from SillyTavern or RP-Hub card formats
 * into the canonical `RegexScript` shape.
 */
export function normalizeRawRegexScript(rx: Record<string, unknown>): RegexScript {
  const rawName = rx.scriptName ?? rx.name;
  const scriptName = rawName !== undefined && rawName !== null && String(rawName).length > 0
    ? String(rawName)
    : 'Unnamed Regex';

  const rawPattern =
    typeof rx.findRegex === 'string' && rx.findRegex.length > 0
      ? rx.findRegex
      : typeof rx.regex === 'string'
        ? rx.regex
        : typeof rx.findRegex === 'string'
          ? rx.findRegex
          : '';
  const rawFlags = typeof rx.flags === 'string' ? rx.flags : typeof rx.regexFlags === 'string' ? rx.regexFlags : undefined;
  const findRegex = composeFindRegex(rawPattern, rawFlags);

  const replaceString =
    rx.replaceString !== undefined && rx.replaceString !== null
      ? String(rx.replaceString)
      : rx.replacement !== undefined && rx.replacement !== null
        ? String(rx.replacement)
        : '';

  const disabled =
    rx.disabled !== undefined && rx.disabled !== null
      ? Boolean(rx.disabled)
      : rx.enabled !== undefined && rx.enabled !== null
        ? rx.enabled === false
        : false;

  const parsedPlacement = parsePlacementList(rx.placement);
  const placement = parsedPlacement ?? [1, 2];

  const markdownOnly = Boolean(rx.markdownOnly);
  const promptOnly = Boolean(rx.promptOnly);
  const minDepth = typeof rx.minDepth === 'number' && Number.isFinite(rx.minDepth) ? rx.minDepth : null;
  const maxDepth = typeof rx.maxDepth === 'number' && Number.isFinite(rx.maxDepth) ? rx.maxDepth : null;

  return {
    id: typeof rx.id === 'string' && rx.id.trim() ? rx.id : undefined,
    scriptName,
    findRegex,
    replaceString,
    disabled,
    placement,
    trimStrings: Array.isArray(rx.trimStrings) ? rx.trimStrings.map(String) : undefined,
    markdownOnly,
    promptOnly,
    runOnEdit: rx.runOnEdit !== undefined ? Boolean(rx.runOnEdit) : undefined,
    minDepth,
    maxDepth,
    substituteRegex: normalizeSubstituteRegex(rx.substituteRegex),
  };
}

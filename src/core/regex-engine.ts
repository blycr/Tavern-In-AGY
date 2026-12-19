import type { CharacterCard, Preset, RegexScript } from './types.js';
import { evaluateMacros, type MacroContext } from './macro-engine.js';
import { findMvuBlocks } from './mvu-engine.js';
import { splitRegexAndFlags } from './regex-normalize.js';
import { blankSpans, findProtectedSpans, mergeSpans, removeSpans, type TextSpan } from './text-ranges.js';

export function resolveRegexScripts(
  globalScripts: readonly RegexScript[],
  preset?: Pick<Preset, 'regexScripts'> | null,
  card?: Pick<CharacterCard, 'regexScripts'> | null,
): RegexScript[] {
  return [...globalScripts, ...(preset?.regexScripts ?? []), ...(card?.regexScripts ?? [])];
}

export interface RegexRunOptions {
  /** SillyTavern regex placement id (1 = User Input, 2 = AI Output, etc.) */
  placement: number;
  /** 'display' = side-pane reader; 'prompt' = model context / fork resume compression */
  target: 'display' | 'prompt';
  /** 0 = latest message, 1 = previous message, etc. */
  depth: number;
  macroCtx?: MacroContext;
  /** Supply the conventional status anchor on a committed assistant floor when its renderer consumes it. */
  supplyMissingStatusPlaceholder?: boolean;
}

const COT_TAG_TOKEN_RE =
  /<(\/?)((?:[a-z0-9_-]*(?:think|thought|reason|scratchpad)[a-z0-9_-]*)|cot|report_nya)(~?)(?:\s[^>]*)?>/gi;
const PROSE_BOUNDARY_RE =
  /<\/?(?:game|content|story|narrative|prose|response|text|main_text|body_text)(?:\s[^>]*)?>/i;

/**
 * Closes a dangling top-level reasoning/CoT tag (e.g. unclosed `<think_nya>`) right before
 * a prose container boundary (`<game>`, `<content>`, `<text>`, etc.) so downstream MVU and
 * display-regex passes treat the reasoning section and narrative prose separately.
 * Properly ignores CoT/prose tag mentions inside fenced or inline code and handles replies
 * where an earlier CoT block closed normally before a subsequent unclosed CoT tag.
 */
export function closeDanglingCotTags(input: string): string {
  if (!input) return input;

  const protectedSpans = findProtectedSpans(input, {
    fencedCode: true,
    inlineCode: true,
  });
  const scannable = blankSpans(input, protectedSpans);

  const openStack: Array<{ tagName: string; suffix: string; bodyStart: number }> = [];
  COT_TAG_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = COT_TAG_TOKEN_RE.exec(scannable)) !== null) {
    const isClose = Boolean(m[1]);
    const tagName = m[2];
    const suffix = m[3] ?? '';
    if (!isClose) {
      if (/\/>\s*$/.test(m[0])) continue;
      openStack.push({ tagName, suffix, bodyStart: m.index + m[0].length });
      continue;
    }
    const closeKey = `${tagName.toLowerCase()}${suffix}`;
    for (let i = openStack.length - 1; i >= 0; i--) {
      const candidate = openStack[i];
      if (`${candidate.tagName.toLowerCase()}${candidate.suffix}` === closeKey) {
        openStack.splice(i, 1);
        break;
      }
    }
  }

  if (openStack.length === 0) return input;
  const dangling = openStack[0];
  const tail = scannable.slice(dangling.bodyStart);
  const boundary = PROSE_BOUNDARY_RE.exec(tail);
  if (!boundary) return input;

  const splitPos = dangling.bodyStart + boundary.index;
  return `${input.slice(0, splitPos)}\n</${dangling.tagName}${dangling.suffix}>\n${input.slice(splitPos)}`;
}

export type FloorSegment =
  | { kind: 'text'; content: string }
  | { kind: 'html'; html: string }
  | { kind: 'widget'; html: string; title?: string };

function escapeRegexChars(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses a SillyTavern regex string (either `/pattern/flags` or bare `pattern`),
 * folding standalone inline modifiers such as `(?s)`, `(?i)`, and `(?m)`.
 */
export function parseStRegex(rawPattern: string): RegExp | null {
  const parsed = splitRegexAndFlags(rawPattern, 'g');
  if (!parsed) return null;
  try {
    return new RegExp(parsed.pattern, parsed.flags);
  } catch {
    return null;
  }
}

/**
 * Strips RP-Hub inline image generation markers (`image###...###` and `<image>...</image>`)
 * so unrendered generation tags never leak into context when image generation is disabled.
 */
export function stripImageGenTags(text: string): string {
  if (!text) return text;
  return text
    .replace(/<image\b[^>]*>[\s\S]*?<\/image\s*>/gi, '')
    .replace(/image###((?:(?!image###|###)[^\r\n])*?)(?:###|(?=\r?\n)|$)/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function findRegexProtectedSpans(text: string): TextSpan[] {
  const spans = findProtectedSpans(text, {
    fencedCode: true,
    inlineCode: true,
    htmlDocs: true,
    svgBlocks: true,
  });
  const extraPatterns = [
    /<ui_template_updates\b[^>]*>[\s\S]*?(?:<\/ui_template_updates\s*>|$)/gi,
    /<!--[\s\S]*?(?:-->|$)/g,
    /<\/?[a-zA-Z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/g,
  ];
  for (const re of extraPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return mergeSpans(spans);
}

function replaceUnprotectedSegments(
  text: string,
  spans: TextSpan[],
  transform: (segment: string) => string,
): string {
  if (spans.length === 0) return transform(text);
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      parts.push(transform(text.slice(cursor, span.start)));
    }
    parts.push(text.slice(span.start, span.end));
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < text.length) {
    parts.push(transform(text.slice(cursor)));
  }
  return parts.join('');
}

const REPLACE_TOKEN_RE = /\{\{match\}\}|\$\$|\$&|\$<([^>]+)>|\$(\d{1,2})/gi;

function buildPreparedReplaceParts(
  rawReplace: string,
  macroCtx?: MacroContext,
): Array<{ kind: 'literal'; text: string } | { kind: 'token'; raw: string; namedRef?: string; numRef?: string }> {
  const tokens: Array<{ raw: string; namedRef?: string; numRef?: string }> = [];
  const tokenized = rawReplace.replace(
    REPLACE_TOKEN_RE,
    (raw, namedRef: string | undefined, numRef: string | undefined) => {
      const idx = tokens.length;
      tokens.push({ raw, namedRef, numRef });
      return `\u0000TAVERN_RTOK_${idx}\u0000`;
    },
  );

  // Evaluate template macros & <user>/<char> ONLY on the template skeleton,
  // so neither captured prose nor macro values containing `$&`/`$$`/`$1` are ever re-interpreted.
  let evaluated = tokenized;
  if (macroCtx) {
    if (evaluated.includes('{{')) {
      evaluated = evaluateMacros(evaluated, macroCtx);
    }
    if (/<(?:user|char)>/i.test(evaluated)) {
      evaluated = evaluated
        .replace(/<user>/gi, () => macroCtx.user)
        .replace(/<char>/gi, () => macroCtx.char);
    }
  }

  const parts: Array<{ kind: 'literal'; text: string } | { kind: 'token'; raw: string; namedRef?: string; numRef?: string }> = [];
  const sentinelRe = /\u0000TAVERN_RTOK_(\d+)\u0000/g;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = sentinelRe.exec(evaluated)) !== null) {
    if (m.index > cursor) {
      parts.push({ kind: 'literal', text: evaluated.slice(cursor, m.index) });
    }
    const tok = tokens[Number(m[1])];
    if (tok) {
      parts.push({ kind: 'token', raw: tok.raw, namedRef: tok.namedRef, numRef: tok.numRef });
    }
    cursor = m.index + m[0].length;
  }
  if (cursor < evaluated.length) {
    parts.push({ kind: 'literal', text: evaluated.slice(cursor) });
  }
  return parts;
}

function applyTrimStrings(value: string, trimStrings?: string[]): string {
  if (!trimStrings || trimStrings.length === 0 || !value) return value;
  let out = value;
  for (const t of trimStrings) {
    if (!t) continue;
    out = out.split(t).join('');
  }
  return out;
}

function shouldRunScript(script: RegexScript, opts: RegexRunOptions): boolean {
  if (script.disabled) return false;
  if (!script.findRegex || !script.findRegex.trim()) return false;

  // Standalone ST imports can explicitly select no placements. Legacy assets use [] as a wildcard.
  if ((script.strictPlacement || script.placement?.length) && !script.placement?.includes(opts.placement)) return false;

  // Target check: ST semantics
  // - markdownOnly=true, promptOnly=false -> display only
  // - markdownOnly=false, promptOnly=true -> prompt only
  // - both true or both false -> runs on both
  const md = Boolean(script.markdownOnly);
  const pr = Boolean(script.promptOnly);
  if (opts.target === 'display' && pr && !md) return false;
  if (opts.target === 'prompt' && md && !pr) return false;

  // Depth check (inclusive bounds, matching ST regex engine)
  if (typeof script.minDepth === 'number' && !Number.isNaN(script.minDepth)) {
    if (opts.depth < script.minDepth) return false;
  }
  if (typeof script.maxDepth === 'number' && !Number.isNaN(script.maxDepth)) {
    if (opts.depth > script.maxDepth) return false;
  }

  return true;
}

/**
 * Executes a list of SillyTavern regex scripts in order, honoring placement,
 * markdownOnly/promptOnly, minDepth/maxDepth, trimStrings, {{match}}, and substituteRegex.
 */
export function applyRegexScripts(
  input: string,
  scripts: RegexScript[],
  opts: RegexRunOptions,
): string {
  if (!input || !scripts || scripts.length === 0) return input;

  let text = input;
  const statusAnchor = '<StatusPlaceHolderImpl/>';
  let needsAnchor = opts.supplyMissingStatusPlaceholder && opts.target === 'display' &&
    opts.placement === 2 && !/<StatusPlaceHolderImpl\b/i.test(input);

  for (const script of scripts) {
    if (!shouldRunScript(script, opts)) continue;

    let patternStr = script.findRegex;
    if (opts.macroCtx && (script.substituteRegex === 1 || script.substituteRegex === 2)) {
      if (script.substituteRegex === 2) {
        // ESCAPED mode: escape ONLY the macro replacement values, preserving regex metacharacters in findRegex
        patternStr = patternStr.replace(/\{\{[^{}]+\}\}/g, (macroToken) =>
          escapeRegexChars(evaluateMacros(macroToken, opts.macroCtx!)),
        );
      } else {
        patternStr = evaluateMacros(patternStr, opts.macroCtx);
      }
    }

    const regex = parseStRegex(patternStr);
    if (!regex) continue;

    let rawReplace = script.replaceString ?? '';
    // In widget JavaScript, $$ may be a helper and $& may be a nested JS replacement.
    // Escape both for the legacy pass below, without changing surrounding HTML or prose.
    const widgetTemplate = /<script\b/i.test(rawReplace);
    if (widgetTemplate) {
      rawReplace = rawReplace.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, block =>
        block.replace(/\$\$|\$&/g, token => token === '$$' ? '$$$$' : '$$&'));
    }
    const trimStrings = script.trimStrings;
    const preparedParts = buildPreparedReplaceParts(rawReplace, opts.macroCtx);

    if (needsAnchor && /StatusPlaceHolderImpl/i.test(patternStr) &&
        /<(?:!doctype|html|div|details|section|script|style|iframe)\b/i.test(rawReplace)) {
      // Some saved turns lack the anchor. Let the card's own pattern decide whether
      // it can consume it here, after the preceding display rules have run.
      const candidate = text + '\n' + statusAnchor;
      const existing = regex.test(text);
      regex.lastIndex = 0;
      if (!existing) {
        const match = regex.exec(candidate);
        if (match?.[0].endsWith(statusAnchor)) {
          text = candidate;
          needsAnchor = false;
        }
        regex.lastIndex = 0;
      }
    }

    const runReplaceOn = (segment: string): string =>
      segment.replace(regex, (...args: unknown[]) => {
        const fullMatch = String(args[0] ?? '');
        const lastArg = args[args.length - 1];
        const namedGroups: Record<string, string | undefined> | null =
          lastArg && typeof lastArg === 'object' ? (lastArg as Record<string, string | undefined>) : null;
        const positionalEnd = namedGroups ? args.length - 3 : args.length - 2;

        // Extract positional capture groups (before offset, source string, and optional named groups)
        const groups: string[] = [];
        for (let i = 1; i < positionalEnd; i++) {
          const g = args[i];
          if (typeof g === 'string') {
            groups.push(applyTrimStrings(g, trimStrings));
          } else if (typeof g === 'number') {
            break;
          } else {
            groups.push('');
          }
        }

        const trimmedMatch = applyTrimStrings(fullMatch, trimStrings);

        // Single-pass assembly over pre-tokenized parts so neither captured prose
        // nor macro values containing `$&`/`$$`/`$1` are ever re-interpreted.
        const outParts: string[] = [];
        for (const part of preparedParts) {
          if (part.kind === 'literal') {
            outParts.push(part.text);
            continue;
          }
          const tok = part.raw;
          if (tok.toLowerCase() === '{{match}}') {
            outParts.push(trimmedMatch);
          } else if (tok === '$$') {
            outParts.push('$');
          } else if (tok === '$&') {
            outParts.push(trimmedMatch);
          } else if (part.namedRef !== undefined) {
            if (namedGroups && Object.prototype.hasOwnProperty.call(namedGroups, part.namedRef)) {
              outParts.push(applyTrimStrings(String(namedGroups[part.namedRef] ?? ''), trimStrings));
            } else {
              outParts.push(tok);
            }
          } else if (part.numRef !== undefined) {
            if (widgetTemplate && part.numRef === '0') {
              outParts.push(trimmedMatch);
            } else {
              const idx = Number(part.numRef) - 1;
              outParts.push(idx >= 0 && idx < groups.length ? (groups[idx] ?? '') : tok);
            }
          } else {
            outParts.push(tok);
          }
        }
        return outParts.join('');
      });

    try {
      const touchesMarkupOrFence = /[<>]/.test(patternStr) || patternStr.includes('```');
      if (touchesMarkupOrFence) {
        text = runReplaceOn(text);
      } else {
        // Allow whole-message wrapper rules (e.g. `/^([\s\S]+)$/g` -> `<div class="cp-root">$1</div>`)
        // to run once across the full floor without wrapping every inner text slice.
        regex.lastIndex = 0;
        const wholeMatch = regex.exec(text);
        regex.lastIndex = 0;
        if (wholeMatch && wholeMatch[0] === text) {
          const wrapped = runReplaceOn(text);
          if (wrapped.includes(text)) {
            text = wrapped;
            continue;
          }
        }
        const protectedSpans = findRegexProtectedSpans(text);
        text = replaceUnprotectedSegments(text, protectedSpans, runReplaceOn);
      }
    } catch {
      // Defensive: never crash on a pathological user regex
    }
  }

  return text;
}

function escapeHtmlText(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const STANDARD_HTML_TAGS = new Set([
  'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo',
  'blockquote', 'body', 'br', 'button', 'canvas', 'caption', 'center', 'cite', 'code', 'col',
  'colgroup', 'data', 'datalist', 'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt',
  'em', 'embed', 'fieldset', 'figcaption', 'figure', 'font', 'footer', 'form', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img',
  'input', 'ins', 'kbd', 'label', 'legend', 'li', 'link', 'main', 'map', 'mark', 'menu',
  'meta', 'meter', 'nav', 'noscript', 'object', 'ol', 'optgroup', 'option', 'output', 'p',
  'param', 'picture', 'pre', 'progress', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'script',
  'search', 'section', 'select', 'slot', 'small', 'source', 'span', 'strong', 'style', 'sub',
  'summary', 'sup', 'svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g',
  'defs', 'lineargradient', 'radialgradient', 'stop', 'text', 'tspan', 'use', 'symbol',
  'clippath', 'mask', 'filter', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot',
  'th', 'thead', 'time', 'title', 'tr', 'track', 'u', 'ul', 'var', 'video', 'wbr',
]);

const PROSE_WRAPPER_TAGS = new Set([
  'content', 'story', 'narrative', 'prose', 'response', 'reply', 'dialogue', 'story_text',
  'scene_text', 'game', 'interleaving', 'output', 'text', 'chapter', 'novel', 'roleplay',
  'rp', 'main_text', 'body_text',
]);

function pickTagIcon(tagLower: string): string {
  if (/think|thought|cot|reason|mind/.test(tagLower)) return '💭';
  if (/plan|outline|draft|director|stage|beat/.test(tagLower)) return '📋';
  if (/summary|recap|memory|log|chronicle/.test(tagLower)) return '📝';
  if (/status|stat|panel|hud|sheet|state/.test(tagLower)) return '📊';
  if (/option|choice|action|branch|move/.test(tagLower)) return '🧭';
  if (/review|check|audit|eval|comment|note|disclaimer|report/.test(tagLower)) return '🔍';
  if (/background|lore|world|setting|scene/.test(tagLower)) return '📜';
  return '🏷️';
}

const COT_CUSTOM_TAG_RE =
  /^(?:[a-z0-9_-]*(?:think|thought|reason|scratchpad)[a-z0-9_-]*|cot|report_nya)$/i;

function isWrappedFullHtmlDocument(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // Optional outer backtick fence (3+ ticks, optional `html` info string)
  const fenceMatch = trimmed.match(/^(`{3,})(?:html)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/i);
  const candidate = fenceMatch ? fenceMatch[2].trim() : trimmed;
  return /^(?:<!doctype\s+html\b[\s\S]*?<\/html>|<html\b[\s\S]*?<\/html>)$/i.test(candidate);
}

/**
 * Generic post-regex fallback for ANY unknown custom XML tags (from unseen presets or cards).
 * - Protects fenced code blocks and full HTML documents from modification.
 * - Unwraps generic prose container tags (e.g. `<content>`, `<narrative>`, `<story>`).
 * - Strips leftover self-closing custom placeholder tags (e.g. `<StatusPlaceHolderImpl/>`) if no regex consumed them.
 * - Folds all other non-HTML paired custom tags (`<foo_bar>...</foo_bar>`) into native zero-script `<details>` drawers
 *   so unknown preset/card metadata NEVER leaks raw into narrative prose.
 */
export function foldUnknownCustomTags(
  input: string,
  mode: 'fold' | 'keep' | 'hide' = 'fold',
  hideUnmatchedUpdates = false,
): string {
  if (!input || mode === 'keep') return input;

  // 1. Freeze protected spans (fenced/inline code, full HTML docs, <style>/<script>, and <svg> so SVG <text> stays intact)
  const protectedSpans = findProtectedSpans(input, {
    fencedCode: true,
    inlineCode: true,
    htmlDocs: true,
    svgBlocks: true,
  });

  const savedFragments: string[] = [];
  let out = '';
  let cursor = 0;
  for (const span of protectedSpans) {
    if (span.start > cursor) {
      out += input.slice(cursor, span.start);
    }
    const tokenIdx = savedFragments.length;
    savedFragments.push(input.slice(span.start, span.end));
    out += `\u0000TAVERN_PROTECTED_${tokenIdx}\u0000`;
    cursor = span.end;
  }
  if (cursor < input.length) {
    out += input.slice(cursor);
  }

  const restoreFragments = (str: string): string =>
    str.replace(/\u0000TAVERN_PROTECTED_(\d+)\u0000/g, (_m, idxStr: string) => savedFragments[Number(idxStr)] ?? '');
  if (hideUnmatchedUpdates) {
    out = removeSpans(out, findMvuBlocks(out));
  }

  // 2. Strip leftover self-closing non-HTML placeholder tags (e.g. <StatusPlaceHolderImpl/>)
  out = out.replace(/<([a-zA-Z][\w:-]*)(?:\s[^>]*)?\s*\/>/g, (full, rawTag: string) => {
    const lower = rawTag.toLowerCase();
    return STANDARD_HTML_TAGS.has(lower) ? full : '';
  });

  // 3. Iteratively unwrap prose containers and fold/hide innermost custom tag pairs (case-insensitive)
  const pairedTagRe = /<([a-zA-Z][\w:-]*)(~?)(?:\s[^>]*)?>((?:(?!<\1~?(?:\s|>))[\s\S])*?)<\/\1~?>/gi;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    out = out.replace(pairedTagRe, (full, rawTag: string, _suffix: string, inner: string) => {
      const lower = rawTag.toLowerCase();
      // Prose wrappers take precedence over STANDARD_HTML_TAGS so `<text>` unwraps outside protected `<svg>` blocks
      if (PROSE_WRAPPER_TAGS.has(lower)) {
        changed = true;
        const body = inner.trim();
        return body ? `\n${body}\n` : '';
      }
      if (STANDARD_HTML_TAGS.has(lower)) {
        return full;
      }
      const trimmedInner = inner.trim();
      changed = true;
      if (!trimmedInner || mode === 'hide') {
        return '';
      }
      const restoredInner = restoreFragments(trimmedInner);
      // If a non-CoT custom wrapper encloses ONLY a full HTML document (e.g. regex replaced
      // inner content with a status-bar HTML doc while keeping `<status_bar>...</status_bar>`),
      // unwrap the outer tag so splitFloorSegments can mount it in a sandboxed iframe instead
      // of escaping the entire HTML document into raw source text.
      if (!COT_CUSTOM_TAG_RE.test(lower) && isWrappedFullHtmlDocument(restoredInner)) {
        return `\n${trimmedInner}\n`;
      }
      const icon = pickTagIcon(lower);
      const safeBody = escapeHtmlText(restoredInner).replace(/\n/g, '<br/>');
      return `\n<details><summary>${icon} ${escapeHtmlText(rawTag)}</summary><div class="cot-body">${safeBody}</div></details>\n`;
    });
    if (!changed) break;
  }

  // 4. Restore protected blocks
  return restoreFragments(out);
}

/**
 * Strips potentially executable attributes/tags from static HTML fragments
 * intended for inline native rendering (e.g. `<details><summary>...</summary></details>`).
 * Defends against slash-separated attributes (`<img src=x/onerror=...>`, `<svg/onload=...>`),
 * embedded active containers (`<iframe>`, `<object>`, `<embed>`), and entity-encoded `javascript:` URIs.
 */
export function sanitizeStaticHtml(html: string): string {
  return html
    .replace(/<(script|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(script|iframe|object|embed)\b[^>]*\/?>/gi, '')
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (full, css: string) => {
      if (/@import|javascript:|expression\s*\(/i.test(css)) return '';
      return full;
    })
    .replace(/[\s/]+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:href|src|xlink:href|formaction|action)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (full, d?: string, s?: string, u?: string) => {
      const val = d ?? s ?? u ?? '';
      const decoded = val
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCharCode(parseInt(dec, 10)))
        .replace(/[\u0000-\u0020]+/g, '')
        .toLowerCase();
      if (decoded.startsWith('javascript:') || decoded.startsWith('vbscript:') || decoded.startsWith('data:text/html')) {
        return '';
      }
      return full;
    })
    .replace(/javascript:/gi, '');
}

function stripAtRulesForSelectorCheck(css: string): string {
  const out: string[] = [];
  let i = 0;
  let quote: string | null = null;
  while (i < css.length) {
    const ch = css[i];
    if (quote) {
      out.push(ch);
      if (ch === '\\' && i + 1 < css.length) {
        out.push(css[++i]);
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '@') {
      const rest = css.slice(i);
      const atMatch = rest.match(/^@([a-zA-Z-]+)[^{;]*(\{|;)/);
      if (atMatch) {
        const atName = atMatch[1].toLowerCase();
        const openIdx = i + atMatch[0].length - 1;
        if (atMatch[2] === ';') {
          out.push(css.slice(i, openIdx + 1));
          i = openIdx + 1;
          continue;
        }
        let depth = 1;
        let j = openIdx + 1;
        let innerQuote: string | null = null;
        while (j < css.length && depth > 0) {
          const c = css[j];
          if (innerQuote) {
            if (c === '\\') j += 1;
            else if (c === innerQuote) innerQuote = null;
          } else if (c === '"' || c === "'") {
            innerQuote = c;
          } else if (c === '{') {
            depth += 1;
          } else if (c === '}') {
            depth -= 1;
          }
          j += 1;
        }
        const blockInner = css.slice(openIdx + 1, depth === 0 ? j - 1 : j);
        if (
          atName === 'keyframes' ||
          atName === '-webkit-keyframes' ||
          atName === '-moz-keyframes' ||
          atName === 'font-face' ||
          atName === 'page'
        ) {
          i = j;
          continue;
        }
        out.push(stripAtRulesForSelectorCheck(blockInner));
        i = j;
        continue;
      }
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

/**
 * Returns true when an HTML fragment only contains tiny, scoped, script-free `<style>` tags
 * (e.g. inline dialogue decorators like `<style>.hhz-dialogue q{...}</style><div class="hhz-dialogue">...</div>`)
 * so it can render natively inline instead of swallowing surrounding narrative prose into an iframe widget.
 */
function isLightweightInlineStyleOnly(html: string): boolean {
  if (
    /<!doctype\s+html/i.test(html) ||
    /<html\b/i.test(html) ||
    /<script\b/i.test(html) ||
    /<(?:iframe|object|embed)\b/i.test(html) ||
    /[\s/]+on[a-z]+\s*=/i.test(html)
  ) {
    return false;
  }
  const styleBlocks = html.match(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi);
  if (!styleBlocks || styleBlocks.length === 0) return false;
  for (const block of styleBlocks) {
    if (block.length > 350) return false;
    const inner = block.replace(/^<style\b[^>]*>|<\/style\s*>$/gi, '');
    if (/@import|javascript:|expression\s*\(/i.test(inner)) return false;
    // Reject global page-level or bare element selectors that could leak into the host reader UI
    const strippedCss = stripAtRulesForSelectorCheck(inner.replace(/\/\*[\s\S]*?\*\//g, ''));
    const selectorRe = /(?:^|\})\s*([^{}@]+)\{/g;
    let selMatch: RegExpExecArray | null;
    while ((selMatch = selectorRe.exec(strippedCss)) !== null) {
      const selectors = selMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
      for (const sel of selectors) {
        if (/(?:^|[\s>+~])(?:html|body|:root|\*)(?=[\s.:#[>+~]|$)/i.test(sel)) return false;
        // Every top-level selector must be scoped with a class (`.foo`) or id (`#foo`)
        if (!/[.#][a-zA-Z_-]/.test(sel)) return false;
      }
    }
  }
  // Only inline-render when the lightweight <style> block is actually interleaved with
  // trailing narrative prose paragraphs; standalone/trailing styled cards still stay isolated widgets.
  const paras = html.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  let seenStylePara = false;
  for (const para of paras) {
    if (/<style\b/i.test(para)) {
      seenStylePara = true;
    } else if (seenStylePara && !/<(?:!doctype|html|style|script|div|section|aside|article|table|nav|header|footer|blockquote)\b/i.test(para)) {
      return true;
    }
  }
  return false;
}

function needsSandboxWidget(html: string): boolean {
  if (
    /<!doctype\s+html/i.test(html) ||
    /<html\b/i.test(html) ||
    /<script\b/i.test(html) ||
    /<(?:iframe|object|embed)\b/i.test(html) ||
    /[\s/]+on[a-z]+\s*=/i.test(html)
  ) {
    return true;
  }
  if (/<style\b/i.test(html)) {
    return !isLightweightInlineStyleOnly(html);
  }
  return false;
}

function extractHtmlTitle(html: string): string | undefined {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]?.trim()) return titleMatch[1].trim();
  const sumMatch = html.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
  if (sumMatch?.[1]?.trim()) {
    return sumMatch[1].replace(/<[^>]+>/g, '').trim().slice(0, 40);
  }
  return undefined;
}

function hasUnclosedContainerTag(fragment: string): boolean {
  const tags = ['div', 'section', 'article', 'aside', 'blockquote', 'style', 'table'];
  for (const tag of tags) {
    const opens = (fragment.match(new RegExp(`<${tag}\\b[^>]*>`, 'gi')) ?? []).length;
    const closes = (fragment.match(new RegExp(`<\\/${tag}>`, 'gi')) ?? []).length;
    if (opens > closes) return true;
  }
  return false;
}

function looksLikeHtmlFenceBody(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return false;
  if (/^(?:<!doctype\s+html|<html\b|<style\b|<script\b|<div\b|<section\b|<article\b|<table\b|<details\b|<svg\b)/i.test(trimmed)) {
    return true;
  }
  return /<!doctype\s+html/i.test(trimmed) && /<\/html>/i.test(trimmed);
}

interface ScannedFencedHtml {
  start: number;
  end: number;
  body: string;
}

/**
 * Scans forward from `fromIndex` for the next fenced HTML block:
 * - Supports 3+ backticks (CommonMark fence-length matching so inner ``` inside a ```` fence never truncates).
 * - Supports both explicit ```html and bare ``` fences whose body is an HTML document/fragment.
 * - For 3-backtick full HTML documents that accidentally contain an inner ``` line before `</html>`,
 *   advances past `</html>` to the closing fence so the HTML is not truncated mid-document.
 */
function findNextFencedHtmlBlock(input: string, fromIndex: number): ScannedFencedHtml | null {
  const openRe = /(?:^|\r?\n)[ \t]*(`{3,})([a-zA-Z0-9_-]*)[ \t]*\r?\n/g;
  openRe.lastIndex = fromIndex;
  let openMatch: RegExpExecArray | null;

  while ((openMatch = openRe.exec(input)) !== null) {
    const leadingNewlineLen = openMatch[0].startsWith('\r\n')
      ? 2
      : openMatch[0].startsWith('\n')
        ? 1
        : 0;
    const start = openMatch.index + leadingNewlineLen;
    const ticks = openMatch[1];
    const lang = (openMatch[2] || '').toLowerCase();
    const isHtmlLang = lang === 'html' || lang === 'htm';
    const isBare = lang === '';

    // Skip non-HTML language fences (e.g. ```js, ```python, ```json)
    if (!isHtmlLang && !isBare) continue;

    const bodyStart = openMatch.index + openMatch[0].length;
    const closeRe = new RegExp(`(?:^|\\r?\\n)[ \\t]*\`{${ticks.length},}[ \\t]*(?=\\r?\\n|$)`, 'g');
    closeRe.lastIndex = bodyStart;

    let closeMatch = closeRe.exec(input);
    if (!closeMatch) continue;

    let body = input.slice(bodyStart, closeMatch.index);

    // If a 3-backtick full HTML doc has an inner ``` before </html>, scan past </html>
    if (
      ticks.length === 3 &&
      /(?:<!doctype\s+html|<html\b)/i.test(body) &&
      !/<\/html>/i.test(body)
    ) {
      const htmlCloseIdx = input.slice(bodyStart).search(/<\/html>/i);
      if (htmlCloseIdx !== -1) {
        const afterHtmlClose = bodyStart + htmlCloseIdx + '</html>'.length;
        closeRe.lastIndex = afterHtmlClose;
        const realClose = closeRe.exec(input);
        if (realClose) {
          closeMatch = realClose;
          body = input.slice(bodyStart, closeMatch.index);
        }
      }
    }

    if (isBare && !looksLikeHtmlFenceBody(body)) {
      // Advance past this non-HTML bare fence so we don't match its closing ticks as an opening fence
      openRe.lastIndex = closeMatch.index + closeMatch[0].length;
      continue;
    }

    return {
      start,
      end: closeMatch.index + closeMatch[0].length,
      body,
    };
  }

  return null;
}

/**
 * Deterministic 3-way splitter for post-regex AI floor output:
 * 1. `widget`: Fenced ```html / bare HTML ``` blocks, full HTML documents, or any HTML containing `<style>`/`<script>`/event handlers -> sandbox iframe host
 * 2. `html`: Static lightweight HTML blocks (e.g., `<details>...</details>`) without styles/scripts -> native inline HTML
 * 3. `text`: Plain narrative / Markdown paragraphs -> Warm Ink Serif reader
 */
function unwrapContainerFencedHtml(input: string): string {
  // Handle global-wrapper regexes (e.g. `<div class='cp-root'>```...```</div>`) that trap
  // a Markdown code fence immediately inside an outer container tag.
  const wrappedRe = /^(\s*<(div|section|article|main|aside)\b[^>]*>)[ \t]*(`{3,})(?:html|htm|xml)?[ \t]*\r?\n([\s\S]*?)\r?\n\3[ \t]*(<\/\2\s*>\s*)$/i;
  const m = input.match(wrappedRe);
  if (!m) return input;
  const innerBody = m[4];
  if (!looksLikeHtmlFenceBody(innerBody)) return input;
  return `${m[1]}${innerBody}${m[5]}`;
}

export function splitFloorSegments(input: string): FloorSegment[] {
  if (!input || !input.trim()) return [];
  input = unwrapContainerFencedHtml(input);

  const segments: FloorSegment[] = [];
  const docAndDetailsRe =
    /(<!doctype\s+html[\s\S]*?<\/html>|<html\b[\s\S]*?<\/html>)|(<details\b[\s\S]*?<\/details>)/gi;

  let lastIndex = 0;

  while (lastIndex < input.length) {
    const fenced = findNextFencedHtmlBlock(input, lastIndex);

    docAndDetailsRe.lastIndex = lastIndex;
    let docMatch: RegExpExecArray | null = null;
    while ((docMatch = docAndDetailsRe.exec(input)) !== null) {
      // If this <details> sits inside an unclosed outer <div>/<section>/etc., skip splitting so the outer wrapper stays intact
      if (docMatch[2] !== undefined && hasUnclosedContainerTag(input.slice(lastIndex, docMatch.index))) {
        continue;
      }
      break;
    }

    if (!fenced && !docMatch) break;

    const useFenced = Boolean(fenced && (!docMatch || fenced.start <= docMatch.index));

    if (useFenced && fenced) {
      if (fenced.start > lastIndex) {
        const before = input.slice(lastIndex, fenced.start).trim();
        if (before) pushTextOrHtml(segments, before);
      }
      const trimmed = fenced.body.trim();
      if (needsSandboxWidget(trimmed)) {
        segments.push({ kind: 'widget', html: trimmed, title: extractHtmlTitle(trimmed) });
      } else {
        segments.push({ kind: 'html', html: sanitizeStaticHtml(trimmed) });
      }
      lastIndex = fenced.end;
    } else if (docMatch) {
      if (docMatch.index > lastIndex) {
        const before = input.slice(lastIndex, docMatch.index).trim();
        if (before) pushTextOrHtml(segments, before);
      }
      const fullDocHtml = docMatch[1];
      const detailsHtml = docMatch[2];
      if (fullDocHtml !== undefined) {
        segments.push({
          kind: 'widget',
          html: fullDocHtml.trim(),
          title: extractHtmlTitle(fullDocHtml),
        });
      } else if (detailsHtml !== undefined) {
        if (needsSandboxWidget(detailsHtml)) {
          // If a <details> wrapper encloses a full HTML document (optionally fenced with ```),
          // unwrap the inner HTML document and preserve <summary> as the widget title.
          // Keeping <details> closed inside an iframe srcDoc breaks HTML5 <!doctype>/<head>
          // and causes Chromium's `element.innerText` to return "" on closed-details descendants.
          const innerDocMatch = detailsHtml.match(/(<!doctype\s+html[\s\S]*?<\/html>|<html\b[\s\S]*?<\/html>)/i);
          const summaryTitle = extractHtmlTitle(detailsHtml);
          const widgetHtml = innerDocMatch ? innerDocMatch[1].trim() : detailsHtml.trim();
          segments.push({
            kind: 'widget',
            html: widgetHtml,
            title: summaryTitle || extractHtmlTitle(widgetHtml),
          });
        } else {
          segments.push({ kind: 'html', html: sanitizeStaticHtml(detailsHtml.trim()) });
        }
      }
      lastIndex = docMatch.index + docMatch[0].length;
    }
  }

  if (lastIndex < input.length) {
    const tail = input.slice(lastIndex).trim();
    if (tail) {
      pushTextOrHtml(segments, tail);
    }
  }

  return segments;
}

function pushTextOrHtml(segments: FloorSegment[], chunk: string): void {
  if (needsSandboxWidget(chunk)) {
    // Preserve leading plain prose before the first styled/interactive HTML block so prose stays Warm Ink Serif
    const firstHtmlTag = chunk.search(/<(?:!doctype|html|style|script|div|section|aside|article|table|nav|header|footer|blockquote)\b/i);
    if (firstHtmlTag > 0) {
      const leading = chunk.slice(0, firstHtmlTag).trim();
      const htmlPart = chunk.slice(firstHtmlTag).trim();
      if (leading) {
        segments.push({ kind: 'text', content: leading });
      }
      if (htmlPart) {
        segments.push({ kind: 'widget', html: htmlPart, title: extractHtmlTitle(htmlPart) });
      }
      return;
    }
    segments.push({ kind: 'widget', html: chunk, title: extractHtmlTitle(chunk) });
    return;
  }
  // If chunk contains inline lightweight HTML wrapper tags like <div style=...> or <table>,
  // split on blank lines (preserving multi-line open HTML containers) so surrounding plain prose
  // paragraphs stay `kind: 'text'` and keep Warm Ink Serif Markdown rendering.
  if (/<(div|section|blockquote|table|aside|article|figure|hr|style)\b/i.test(chunk)) {
    const rawParas = chunk.split(/\n{2,}/);
    const mergedParas: string[] = [];
    for (const p of rawParas) {
      const trimmed = p.trim();
      if (!trimmed) continue;
      if (mergedParas.length > 0 && hasUnclosedContainerTag(mergedParas[mergedParas.length - 1])) {
        mergedParas[mergedParas.length - 1] += `\n\n${trimmed}`;
      } else {
        mergedParas.push(trimmed);
      }
    }
    let textBuf: string[] = [];
    const flushText = () => {
      if (textBuf.length > 0) {
        segments.push({ kind: 'text', content: textBuf.join('\n\n') });
        textBuf = [];
      }
    };
    for (const para of mergedParas) {
      if (/<(div|section|blockquote|table|aside|article|figure|hr|style)\b/i.test(para)) {
        flushText();
        segments.push({ kind: 'html', html: sanitizeStaticHtml(para) });
      } else {
        textBuf.push(para);
      }
    }
    flushText();
    return;
  }
  segments.push({ kind: 'text', content: chunk });
}

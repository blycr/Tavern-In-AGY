/// <reference types="vite/client" />
import { stripLiteral } from 'strip-literal';
import jquerySource from 'jquery/dist/jquery.min.js?raw';
import jqueryLicense from 'jquery/LICENSE.txt?raw';
import { extractInitVarFromLorebooks, mergeInitVarDefaults } from '../core/mvu-engine';
import { withHelperScriptIds } from '../core/helper-scripts';
import type { TavernHelperScript } from '../core/types';
import { IFRAME_EVENT_TYPES, ST_EVENT_TYPES } from './st-context';
import { createChatApiFetch } from './sandbox-api-proxy';
import { buildSandboxExportBridgeScript } from './export-bridge';

const licensedJQuery = '/*' + jqueryLicense + '*/\n' + jquerySource;

/** Only installed for a trusted helper stage. Never replace a host-owned library. */
export function installPanelBridge(frame: HTMLIFrameElement) {
  const host = window as unknown as Record<string, unknown>;
  const cleanup: (() => void)[] = [];
  if (!('$' in host) && !('jQuery' in host)) {
    const script = document.createElement('script');
    script.textContent = licensedJQuery;
    document.head.appendChild(script);
    script.remove();
    const jquery = host.jQuery as undefined | {
      (obj: Window | Document): { off(): void };
      noConflict(deep: boolean): void;
    };
    if (typeof jquery === 'function') cleanup.push(() => {
      // Only detach listeners from the private jQuery instance installed for this stage.
      jquery(window).off();
      jquery(document).off();
      jquery.noConflict(true);
      // noConflict restores undefined, but a later mount checks property ownership.
      for (const key of ['$', 'jQuery']) if (host[key] === undefined) delete host[key];
    });
  }
  for (const name of [
    'Mvu', 'z', '_', 'YAML',
    'TavernHelper', 'registerMvuSchema', 'registerVariableSchema', 'initializeGlobal', 'waitGlobalInitialized',
    'errorCatched', 'tavern_events', 'iframe_events', 'regex_placement', 'toastr',
    'triggerSlash', 'getVariables', 'getAllVariables', 'getVariable', 'replaceVariables',
    'insertVariables', 'insertOrAssignVariables', 'deleteVariable', 'updateVariablesWith', 'getChatMessages',
    'setChatMessages', 'createChatMessages', 'deleteChatMessages', 'rotateChatMessages', 'getCurrentMessageId',
    'getLastMessageId', 'substitudeMacros', 'substituteMacros', 'eventOn', 'eventOnButton',
    'eventOnce', 'eventEmit', 'eventEmitAndWait', 'eventMakeLast', 'eventMakeFirst',
    'eventRemoveListener', 'eventClearEvent', 'eventClearListener', 'eventClearAll', 'injectPrompts',
    'uninjectPrompts', 'generate', 'generateRaw', 'formatAsTavernRegexedString', 'getWorldbookNames',
    'getCharWorldbookNames', 'getCharLorebooks', 'getLorebookSettings', 'getTavernHelperVersion', 'getTavernVersion',
    'getWorldbook', 'replaceWorldbook', 'updateWorldbookWith', 'createWorldbookEntries', 'deleteWorldbookEntries',
    'getCurrentCharacterName', 'getCharData',
  ]) {
    if (name in host) continue;
    const get = () => {
      const child = frame.contentWindow as unknown as Record<string, unknown> | null;
      return child?.[name] ?? (child?.TavernHelper as Record<string, unknown> | undefined)?.[name];
    };
    Object.defineProperty(host, name, { configurable: true, get });
    cleanup.push(() => {
      if (Object.getOwnPropertyDescriptor(host, name)?.get === get) delete host[name];
    });
  }
  return () => cleanup.forEach(dispose => dispose());
}

function sandboxJQueryScript(opaque: boolean): string {
  // The Node-side DOM fixture uses the lightweight shim. In a browser every
  // library installation runs in the child document, before its card scripts.
  if (typeof window === 'undefined') return '';
  if (opaque) {
    // Opaque prose frames cannot read their parent or load a parent blob URL.
    return '<script>' + licensedJQuery.replace(/<\/script(?=[\s/>])/gi, '<\\/script') + '</script>';
  }
  const host = window as Window & { __TAVERN_JQUERY_SOURCE__?: string };
  host.__TAVERN_JQUERY_SOURCE__ = licensedJQuery;
  return `<script>(function(){
    const library = document.createElement('script');
    library.textContent = window.parent.__TAVERN_JQUERY_SOURCE__;
    document.head.appendChild(library);
    library.remove();
  })();</script>`;
}

export interface SandboxWorldbookEntry {
  uid: string | number;
  entryKey?: string;
  name?: string;
  comment?: string;
  enabled?: boolean;
  disable?: boolean;
  content: string;
  keys?: string[];
  secondary_keys?: string[];
  constant?: boolean;
  selective?: boolean;
  selective_logic?: number;
  order?: number;
  position?: string;
  depth?: number;
  role?: string;
  case_sensitive?: boolean;
  match_whole_words?: boolean;
  exclude_recursion?: boolean;
  prevent_recursion?: boolean;
  delay_until_recursion?: boolean;
  strategy?: {
    type?: 'constant' | 'selective' | 'vectorized';
    keys?: string[];
    keys_secondary?: { logic?: string; keys?: string[] };
    scan_depth?: number | 'same_as_global';
  };
}

// The iframe passes only the active worldbooks fetched through the existing cache.
// Reuse the core parser for JSONC/YAML, ordering, macros and safe merge semantics.
export function reloadSandboxDefaults(
  books: { name: string; entries: SandboxWorldbookEntry[] }[],
  user: string, char: string, current: Record<string, unknown>,
) {
  const initialized: string[] = [];
  let defaults: Record<string, unknown> = {};
  for (const book of books) {
    const entries = book.entries.map(entry => ({
      comment: entry.comment || entry.name || '',
      keys: entry.keys ?? entry.strategy?.keys ?? [],
      order: entry.order ?? 0,
      content: entry.content,
    }));
    const parsed = extractInitVarFromLorebooks([{ entries }], user, char);
    if (!parsed) continue;
    const data = parsed.stat_data;
    const unwrapped = Object.keys(parsed).length === 1 && data && typeof data === 'object' && !Array.isArray(data)
      ? data as Record<string, unknown> : parsed;
    defaults = mergeInitVarDefaults(defaults, unwrapped);
    initialized.push(book.name);
  }
  return { initialized, stat: mergeInitVarDefaults(defaults, current) };
}

export interface SandboxWorldbookSnapshot {
  id: string;
  name: string;
  isEmbedded?: boolean;
  entries: SandboxWorldbookEntry[];
}

export interface SandboxCharData {
  name: string;
  avatar?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  first_mes?: string;
  tags?: string[];
}

export interface SandboxRegexScript {
  findRegex: string;
  replaceString: string;
  disabled?: boolean;
  placement?: number[];
  trimStrings?: string[];
  markdownOnly?: boolean;
  promptOnly?: boolean;
  minDepth?: number | null;
  maxDepth?: number | null;
}

export interface SandboxScopedVariables {
  chat?: Record<string, unknown>;
  character?: Record<string, unknown>;
  preset?: Record<string, unknown>;
  global?: Record<string, unknown>;
  script?: Record<string, Record<string, unknown>>;
}

export interface StatWriteScope {
  cardId?: string;
  chatSlot?: string;
  turnId?: string | null;
  greetingIndex?: number;
  messageVariables?: boolean;
}
export type SandboxStatUpdate = (statData: Record<string, unknown>, scope?: StatWriteScope) => void;

/** A single cross-frame floor mutation requested by card scripts (setChatMessages & friends). */
export interface SandboxMessageOp {
  kind: 'edit' | 'create' | 'delete';
  message_id?: number;
  message?: string;
  role?: 'user' | 'assistant' | 'system';
  message_ids?: number[];
}
export interface SandboxMessageResult {
  ok: boolean;
  reason?: string;
}
export type SandboxMessageMutator = (ops: SandboxMessageOp[]) => Promise<SandboxMessageResult[]>;

const MAX_SCRIPT_MESSAGE_CHARS = 200_000;

/** Validates postMessage payloads coming from card iframes before they reach the MCP tools. */
export function normalizeSandboxMessageOps(raw: unknown): SandboxMessageOp[] {
  if (!Array.isArray(raw)) return [];
  const out: SandboxMessageOp[] = [];
  for (const item of raw.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue;
    const op = item as Record<string, unknown>;
    if (op.kind === 'edit' && Number.isInteger(op.message_id) && typeof op.message === 'string') {
      out.push({ kind: 'edit', message_id: op.message_id as number, message: op.message.slice(0, MAX_SCRIPT_MESSAGE_CHARS) });
    } else if (op.kind === 'create' && typeof op.message === 'string'
      && (op.role === 'user' || op.role === 'assistant' || op.role === 'system')) {
      out.push({ kind: 'create', role: op.role, message: op.message.slice(0, MAX_SCRIPT_MESSAGE_CHARS) });
    } else if (op.kind === 'delete' && Array.isArray(op.message_ids)) {
      const ids = op.message_ids.filter((value): value is number => Number.isInteger(value)).slice(0, 200);
      if (ids.length > 0) out.push({ kind: 'delete', message_ids: ids });
    }
  }
  return out;
}

export interface SandboxShimOptions {
  widgetId: string;
  cardId?: string;
  charName: string;
  userName: string;
  chatSlot?: string;
  statData: Record<string, unknown>;
  /** Initial non-message scoped variables (chat/script/character/preset/global) synced from parent & backend */
  scopedVariables?: SandboxScopedVariables;
  /** Current floor message_id (e.g. 0 for opening, 1..N for turns) */
  currentMessageId?: number;
  /** Raw narrative of the current floor so preset widgets reading current message get original tags */
  currentNarrative?: string;
  /** All opening greetings ([firstMessage, ...alternateGreetings]) for message #0 swipes */
  greetings?: string[];
  /** Currently active opening greeting index (0-based) */
  activeGreetingIndex?: number;
  storyTurns?: Array<{ turnId?: string; index: number; userMessage?: string; userName?: string; userOnly?: true; narrative: string; statData?: Record<string, unknown> }>;
  customExtensions?: Record<string, unknown>;
  /** Active worldbooks (optional preloaded snapshots for tests/inline widgets) */
  worldbooks?: SandboxWorldbookSnapshot[];
  /** Lightweight list of active worldbook names for on-demand async getWorldbook() */
  worldbookNames?: string[];
  /** Name of the active character's primary (embedded) worldbook, if any */
  charWorldbookName?: string | null;
  /** Active character metadata for getCharData() */
  charData?: SandboxCharData;
  /** Active display regex scripts backing `formatAsTavernRegexedString()` inside the sandbox */
  regexScripts?: SandboxRegexScript[];
  /** Lightweight mode for per-floor prose beautifiers: omits full storyTurns/greetings serialization */
  liteProseMode?: boolean;
  helperRuntime?: boolean;
  previewSettlement?: boolean;
}

export interface ParsedSlashAction {
  action: 'send' | 'setInput' | 'selectGreeting';
  text: string;
  index?: number;
}

/**
 * Parses SillyTavern / JS-Slash-Runner slash commands triggered by preset/card buttons:
 * - `/send ...` or `/sendas ...` -> `{ action: 'send', text }`
 * - `/setinput ...` -> `{ action: 'setInput', text }`
 */
export function parseSlashCommandAction(rawCmd: string): ParsedSlashAction | null {
  const trimmed = String(rawCmd || '').trim();
  if (!trimmed) return null;

  const parts = trimmed.split(/\|\|/).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    if (/^\/trigger\b/i.test(part)) continue;
    const swipesGoMatch = part.match(/^\/swipes-go\s+(\d+)$/i);
    if (swipesGoMatch?.[1]) {
      const idx = Math.max(0, Number(swipesGoMatch[1]) - 1);
      return { action: 'selectGreeting', text: '', index: idx };
    }
    const setInputMatch = part.match(/^\/setinput\s+([\s\S]+)$/i);
    if (setInputMatch?.[1]?.trim()) {
      return { action: 'setInput', text: setInputMatch[1].trim() };
    }
    const sendMatch = part.match(/^\/send\s+([\s\S]+)$/i);
    if (sendMatch?.[1]?.trim()) {
      return { action: 'send', text: sendMatch[1].trim() };
    }
    const sendAsMatch = part.match(/^\/sendas\s+(?:name=(?:"[^"]*"|'[^']*'|\S+)\s+)?([\s\S]+)$/i);
    if (sendAsMatch?.[1]?.trim()) {
      return { action: 'send', text: sendAsMatch[1].trim() };
    }
  }

  if (!trimmed.startsWith('/')) {
    return { action: 'send', text: trimmed };
  }
  return null;
}

/** Back-compat helper returning only send text */
export function parseSlashCommandToMessage(rawCmd: string): string | null {
  const parsed = parseSlashCommandAction(rawCmd);
  return parsed?.text ?? null;
}

/**
 * Safely serializes arbitrary JSON for embedding inside an HTML `<script>` tag.
 * Escapes `<`, `>`, `&`, and JS line separators so embedded `</script>` or `<!--`
 * inside card extensions, greetings, or story turns can never break out of `<script>`.
 */
export function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Detects SillyTavern prose-beautifier helper scripts that style/enhance `#chat .mes .mes_text`
 * (e.g. manuscript typography, bilingual dialogue frames, interactive glossary popups),
 * excluding MVU schema scripts and massive standalone full-screen frontend hosts.
 */
export function isProseBeautifierScript(content: string): boolean {
  if (!content || content.length > 200_000) return false;
  if (/\b(?:registerMvuSchema|registerVariableSchema)\b/.test(content)) return false;
  const stylesMesText =
    /#chat\b[\s\S]{0,80}\.mes(?:_text)?\b/.test(content) ||
    /\.mes_text(?:\.[a-zA-Z0-9_-]+|\s*\{|\s+[a-zA-Z.#[]|['"`])/.test(content);
  const touchesDom =
    /\bcreateElement\b|\bMutationObserver\b|\bquerySelector(?:All)?\b|\bgetElementById\b|\bappendChild\b|\binsertAdjacentHTML\b|\binnerHTML\b|\$\s*\(|\bjQuery\b|<style\b/i.test(content);
  return stylesMesText && touchesDom;
}

function escapeHtmlBasic(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function proseTextToStMesHtml(text: string, separateLines = false): string {
  // Code spans can contain literal HTML comments. Escape every input fragment before adding markup.
  const formatText = (part: string) => escapeHtmlBasic(part)
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/“[^”\n]+”|「[^」\n]+」|『[^』\n]+』/g, '<q>$&</q>');
  let escaped = '';
  let offset = 0;
  for (const token of text.matchAll(/<!--[\s\S]*?-->|(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g)) {
    escaped += formatText(text.slice(offset, token.index));
    if (token[1]) escaped += '<code>' + escapeHtmlBasic(token[2].replace(/\r?\n/g, ' ')) + '</code>';
    offset = token.index + token[0].length;
  }
  escaped += formatText(text.slice(offset));
  const lines = escaped.split(/\r?\n/);
  const blocks: string[] = [];
  let para: string[] = [];

  const flushPara = () => {
    if (para.length === 0) return;
    const joined = para.join('<br>');
    blocks.push(`<p>${joined}</p>`);
    para = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushPara();
      continue;
    }
    if (/^[-*_]{3,}$/.test(trimmed)) {
      flushPara();
      blocks.push('<hr>');
      continue;
    }
    if (trimmed.startsWith('&gt;')) {
      flushPara();
      blocks.push('<blockquote class="story-quote">' + trimmed.replace(/^&gt;\s*/, '') + '</blockquote>');
      continue;
    }
    para.push(trimmed);
    if (separateLines) flushPara();
  }
  flushPara();
  return blocks.join('\n');
}

/**
 * Builds an isolated SillyTavern-compatible prose stage (`#chat > .mes > .mes_block > .mes_text`)
 * so card prose-beautifier scripts run safely inside `sandbox="allow-scripts"` with full DOM/CSS/event support.
 */
export function buildProseBeautifierSrcDoc(
  proseText: string,
  scripts: InlineHelperScript[],
  opts: SandboxShimOptions,
): string {
  const mesId = opts.currentMessageId ?? 0;
  const safeChar = escapeHtmlBasic(opts.charName || 'Character');
  const mesHtml = proseTextToStMesHtml(proseText);
  const scriptTags = buildInlineHelperTags(scripts);

  const bodyHtml = `<style>
#chat { width: 100%; }
#chat .mes { width: 100%; }
#chat .mes_text { font-size: 14.5px; line-height: 1.85; color: #e5d9c3; word-break: break-word; }
#chat .mes_text p { margin: 0 0 0.85em 0; }
#chat .mes_text p:last-child { margin-bottom: 0; }
#chat .mes_text q { quotes: none; color: #99c69b; }
</style>
<div id="chat">
  <div class="mes" mesid="${mesId}" is_user="false" ch_name="${safeChar}">
    <div class="mes_block">
      <div class="mes_text">${mesHtml}</div>
    </div>
  </div>
</div>
${scriptTags}
<script>
window.addEventListener('DOMContentLoaded', function(){
  try {
    if (typeof window.eventEmit === 'function' && window.tavern_events) {
      window.eventEmit(window.tavern_events.CHARACTER_MESSAGE_RENDERED, ${mesId});
    }
  } catch (e) {}
});
</script>`;

  return buildSandboxedSrcDoc(bodyHtml, { ...opts, liteProseMode: true });
}

type InlineHelperScript = Pick<TavernHelperScript, 'name' | 'content' | 'id' | 'button'>;

type BuiltinHelperModule = 'zod' | 'lodash' | 'jquery' | 'yaml' | 'mvu_zod' | 'mvu';

function getBuiltinHelperModule(specifier: string): BuiltinHelperModule | undefined {
  function npmPackage(path: string): BuiltinHelperModule | undefined {
    if (/^zod4?(?:@[\w.+~-]+)?(?:\/v4)?(?:\/\+esm)?$/.test(path)) return 'zod';
    if (/^lodash(?:-es)?(?:@[\w.+~-]+)?(?:\/\+esm)?$/.test(path)) return 'lodash';
    if (/^jquery(?:@[\w.+~-]+)?(?:\/\+esm)?$/.test(path)) return 'jquery';
    if (/^(?:js-)?yaml(?:@[\w.+~-]+)?(?:\/\+esm)?$/.test(path)) return 'yaml';
    return undefined;
  }
  if (specifier === 'mvu_zod') return 'mvu_zod';
  const bare = npmPackage(specifier);
  if (bare) return bare;
  let url: URL;
  try { url = new URL(specifier); } catch { return undefined; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return undefined;
  if (['cdn.jsdelivr.net', 'testingcf.jsdelivr.net', 'fastly.jsdelivr.net', 'gcore.jsdelivr.net'].includes(url.hostname)) {
    if (/^\/gh\/StageDog\/tavern_resource(?:@[^/]+)?\/dist\/util\/mvu_zod\.js$/i.test(url.pathname)) return 'mvu_zod';
    if (/^\/gh\/[\w.-]+\/MagVarUpdate(?:@[^/]+)?\/(?:artifact\/)?(?:bundle|index)(?:\.min)?\.m?js$/i.test(url.pathname)) return 'mvu';
    return url.pathname.startsWith('/npm/') ? npmPackage(url.pathname.slice(5)) : undefined;
  }
  if (url.hostname === 'esm.sh' || url.hostname === 'unpkg.com') return npmPackage(url.pathname.slice(1));
  return undefined;
}

/** Uses only declared identifiers from the masked source, never executable text from module URLs. */
function bindHelperImport(clause: string, expression: (member: string) => string): string[] | undefined {
  const importId = /^[$_\p{ID_Start}][$\p{ID_Continue}\u200c\u200d]*$/u;
  const bindings: string[] = [];
  function bind(local: string, member: string) {
    bindings.push('const ' + local + ' = ' + expression(member) + ';');
  }
  let remaining = clause.trim();
  if (!remaining) return bindings;
  if (!remaining.startsWith('{') && !remaining.startsWith('*')) {
    const comma = remaining.indexOf(',');
    const name = (comma < 0 ? remaining : remaining.slice(0, comma)).trim();
    if (!importId.test(name)) return undefined;
    bind(name, 'default');
    if (comma < 0) return bindings;
    remaining = remaining.slice(comma + 1).trim();
  }
  if (remaining.startsWith('*')) {
    const name = /^\*\s+as\s+(.+)$/.exec(remaining)?.[1];
    if (!name || !importId.test(name)) return undefined;
    bind(name, '*');
  } else if (remaining.startsWith('{') && remaining.endsWith('}')) {
    const members = remaining.slice(1, -1).trim().replace(/,\s*$/, '');
    if (!members) return bindings;
    for (const entry of members.split(',')) {
      const [member, alias, ...extra] = entry.trim().split(/\s+as\s+/);
      const local = alias ?? member;
      if (extra.length || !importId.test(member) || !importId.test(local)) return undefined;
      bind(local, member);
    }
  } else {
    return undefined;
  }
  return bindings;
}

// This runs in the existing per-script scope. $ is the owner-aware jQuery callback wrapper.
const INLINE_HELPER_MODULE_RESOLVER = `(module, member) => {
  let library;
  let extra;
  if (module === 'zod') { library = window.z; extra = { z: library, Zod: library }; }
  else if (module === 'lodash') { library = window._; extra = { _: library, lodash: library }; }
  else if (module === 'jquery') { library = $; extra = { $: library, jQuery: library }; }
  else if (module === 'yaml') { library = window.YAML; extra = { YAML: library, yaml: library }; }
  else if (module === 'mvu') { library = window.Mvu; extra = { Mvu: library }; }
  else if (module === 'mvu_zod') { extra = { registerMvuSchema: window.registerMvuSchema }; }
  if (!extra || (module === 'mvu_zod' ? typeof extra.registerMvuSchema !== 'function' : !library)) {
    throw new Error('Tavern Helper: built-in module unavailable: ' + module);
  }
  const defaultExport = module === 'lodash' && typeof library.default === 'function' ? library.default : library;
  if (member === '*') {
    return Object.freeze(library ? { ...library, ...extra, default: defaultExport } : { ...extra });
  }
  if (member === 'default' && library) return defaultExport;
  if (Object.hasOwn(extra, member)) return extra[member];
  if (library && Object.hasOwn(library, member)) return library[member];
  throw new Error('Tavern Helper: ' + module + ' does not provide export ' + member);
}`;

/** Only rewrite module declarations. Cards often embed example scripts in template strings. */
export function sanitizeHelperScriptForInlineStage(content: string, resolver = '__tavernImport'): string {
  const imports: string[] = [];
  let result = '';
  let cursor = 0;
  if (/(?<![\w$.])(?:import|export)\b/.test(content)) {
    const code = stripLiteral(content, { fillChar: '_' });
    // Must also catch `...;import{...}from'...'` inside minified single-line scripts:
    // anchoring on line start silently skipped every import after the first one.
    const tokens = /(?<![\w$.])(?:import|export)\b|[()[\]{}]/gm;
    const dynamicImport = /import\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/y;
    const staticImport = /import\s*(?:((?:[$\p{ID_Continue}]+\s*,?\s*)?(?:\{[^}]*\}|\*\s+as\s+[$\p{ID_Continue}]+)?)\s*from\s*)?(['"])([^'"\r\n]*)\2(?:\s*(?:with|assert)\s*\{[^}]*\})?[ \t]*;?/uy;
    const exportPrefix = /export\s*(?:(\{[^}]*\}[ \t]*;?)|(default\b)\s*|(?=(?:const|let|var|function|async\s+function|class)\b))/y;
    const namedDeclaration = /^(?:(?:async\s+)?function\b\s*\*?\s*|class\s+)(?!extends\b)[$_\p{ID_Start}]/u;
    let depth = 0;
    for (const match of code.matchAll(tokens)) {
      if (match.index < cursor) continue;
      const token = match[0].trimStart();
      if (token.length === 1) {
        depth += '([{'.includes(token) ? 1 : -1;
        continue;
      }
      // Resolve literal imports of bundled modules, including inside async functions.
      // Leave expressions, unknown URLs and native blob imports to the browser.
      if (token === 'import') {
        dynamicImport.lastIndex = match.index;
        const literal = dynamicImport.exec(code);
        if (literal) {
          const offset = match.index + literal[0].indexOf(literal[1]) + 1;
          const builtin = getBuiltinHelperModule(content.slice(offset, offset + literal[2].length));
          if (builtin) {
            result += content.slice(cursor, match.index) + 'Promise.resolve(' + resolver + '(' + JSON.stringify(builtin) + ', "*"))';
            cursor = dynamicImport.lastIndex;
            continue;
          }
        }
      }
      if (depth !== 0) continue;
      const index = match.index + match[0].length - token.length;
      const isImport = code.startsWith('import', index);
      const pattern = isImport ? staticImport : exportPrefix;
      pattern.lastIndex = index;
      const statement = pattern.exec(code);
      if (!statement) continue;
      const end = pattern.lastIndex;
      let replacement = '';
      if (isImport) {
        const offset = index + statement[0].indexOf(statement[2]) + 1;
        const specifier = content.slice(offset, offset + statement[3].length);
        const builtin = getBuiltinHelperModule(specifier);
        const clause = statement[1] ?? '';
        const bindings = builtin && bindHelperImport(clause, member =>
          resolver + '(' + JSON.stringify(builtin) + ', ' + JSON.stringify(member) + ')');
        if (bindings) {
          // Module bindings are available before the script body, including before a later import.
          imports.push(...bindings);
          replacement = '\n';
        } else if (!/^https?:\/\//i.test(specifier)) {
          continue;
        } else {
          let url: URL | undefined;
          try { url = new URL(specifier); } catch { /* report a malformed URL in this script only */ }
          if (url && url.protocol === 'https:' && !url.username && !url.password) {
            // Keep default/named/namespace/side-effect forms with validated bindings and a single awaited load.
            const local = resolver + 'Module' + imports.length;
            const remote = bindHelperImport(clause, member =>
              member === '*' ? local : local + '[' + JSON.stringify(member) + ']');
            if (remote) imports.push('const ' + local + ' = await window.__tavernImportModule(' + safeJsonForInlineScript(url.href) + ');', ...remote);
            else imports.push("throw new Error('Invalid helper import');");
          } else if (clause) {
            imports.push('throw new Error(' + safeJsonForInlineScript('无效的模块来源 ' + specifier) + ');');
          }
        }
      } else if (statement[1]) {
        replacement = '// [stripped export]\n';
      } else if (statement[2] && !namedDeclaration.test(code.slice(end))) {
        let binding = '__tavernDefaultExport';
        while (code.includes(binding)) binding += '_';
        replacement = 'const ' + binding + ' = ';
      }
      result += content.slice(cursor, index) + replacement;
      cursor = end;
    }
  }
  return ((imports.length ? imports.join('\n') + '\n' : '') + result + content.slice(cursor)).replace(/<\/script(?=[\s/>])/gi, tag => '<\\/' + tag.slice(2));
}

function buildInlineHelperTags(scripts: InlineHelperScript[]): string {
  const resolved = withHelperScriptIds(scripts);
  // In Tavern Helper each installer receives its own window. Preserve its private teardown slot
  // if two installers use the same literal in our shared stage; parent-window singletons stay shared.
  const registrations = resolved.map(({ content }) => {
    const declaration = /^[\t ]*const slot\s*=\s*(['"])(__[\w$]+__)\1;/m.exec(content);
    return declaration && /\bW\[slot\]\?\.(?:destroy|dispose)\(/.test(content) &&
      /\bW\[slot\]\s*=/.test(content) && /\b\w+\(window,/.test(content) ? declaration : null;
  });
  const slotCounts = new Map<string, number>();
  for (const match of registrations) if (match) slotCounts.set(match[2], (slotCounts.get(match[2]) ?? 0) + 1);
  const metadata = resolved.map(({ id, name, button }) => [id, { id, name, inferButtons: !button, buttons: button?.buttons ?? [] }]);
  const tags = [`<script>window.__TAVERN_SCRIPT_REGISTRY__ = new Map(${safeJsonForInlineScript(metadata)});</script>`];
  for (const [index, script] of resolved.entries()) {
    const match = registrations[index];
    let content = script.content;
    if (match && (slotCounts.get(match[2]) ?? 0) > 1) {
      content = content.slice(0, match.index) + 'const slot = ' + JSON.stringify(match[2] + ':' + script.id) + ';' +
        content.slice(match.index + match[0].length);
    }
    const id = safeJsonForInlineScript(script.id);
    const name = safeJsonForInlineScript(script.name);
    let resolver = '__tavernImport';
    while (content.includes(resolver)) resolver += '_';
    const body = sanitizeHelperScriptForInlineStage(content, resolver);
    tags.push(
      `<script>window.__TAVERN_CURRENT_SCRIPT__ = ${name}; window.__TAVERN_CURRENT_SCRIPT_ID__ = ${id};</script>`,
      `<script>
(async function(){
  const getScriptId = () => ${id};
  const getScriptName = () => ${name};
  const getButtonEvent = (name) => window.__tavernGetButtonEvent(${id}, name);
  const getScriptButtons = () => window.__tavernGetScriptButtons(${id});
  const replaceScriptButtons = (buttons) => window.__tavernReplaceScriptButtons(${id}, buttons);
  const appendInexistentScriptButtons = (buttons) => window.__tavernAppendInexistentScriptButtons(${id}, buttons);
  const { eventOn, eventOnButton, eventOnce, eventMakeFirst, eventMakeLast, $, jQuery } = window.__tavernScriptCallbacks(${name}, ${id});
  const TavernHelper = Object.assign(Object.create(window.TavernHelper), {
    getScriptId, getScriptName, getButtonEvent, getScriptButtons, replaceScriptButtons, appendInexistentScriptButtons,
    eventOn, eventOnButton, eventOnce, eventMakeFirst, eventMakeLast,
  });
  ${body.includes(resolver + '(') ? 'const ' + resolver + ' = ' + INLINE_HELPER_MODULE_RESOLVER + ';' : ''}
  try {
${body}
  } catch (e) { window.__tavernReportScriptError(${name}, e); }
})();
</script>`,
      "<script>window.__TAVERN_CURRENT_SCRIPT__ = ''; window.__TAVERN_CURRENT_SCRIPT_ID__ = '';</script>",
    );
  }
  return tags.join('\n');
}

export function buildHelperScriptsStageHtml(scripts: InlineHelperScript[]): string {
  return `<div id="tavern-helper-stage" style="min-height:1px;position:relative;"></div>\n${buildInlineHelperTags(scripts)}`;
}

// Keep imports native, including Blob modules (exports, top-level await and URL revocation).
// Load Vue on demand from jsDelivr when a card widget uses Vue or Blob URLs without bundling Vue itself.
function buildVueTag(html: string): string {
  const needsVue = /\bVue\b|\bcreateObjectURL\b/.test(html) &&
    !/<script\b[^>]*\bsrc\s*=\s*['"][^'"]*\/vue(?:@|[./-])/i.test(html);
  return needsVue ? '<script src="https://testingcf.jsdelivr.net/npm/vue@3.5.13/dist/vue.global.prod.js"></script>' : '';
}

const INLINE_MODULE_IMPORTER_SNIPPET = `
  (function(){
    const modules = new Map();
    window.__tavernImportModule = function(specifier) {
      const url = new URL(specifier);
      if (url.protocol !== 'https:' || url.username || url.password) {
        return Promise.reject(new Error('无效的模块来源 ' + specifier));
      }
      const target = url.href;
      if (modules.has(target)) return modules.get(target);
      const task = import(target).catch(function(error) {
        // Do not retry an ESM body that has already run and thrown.
        if (!/failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed/i.test(error.message)) throw error;
        return new Promise(function(resolve, reject) {
          const tag = document.createElement('script');
          tag.src = target;
          tag.onload = function(){ tag.remove(); resolve({ default: window }); };
          tag.onerror = function(){ tag.remove(); reject(error); };
          document.head.appendChild(tag);
        });
      });
      modules.set(target, task);
      task.catch(function(){ modules.delete(target); });
      return task;
    };
  })();`;

/**
 * Builds a self-contained HTML `srcDoc` with a rich, CSP-safe runtime shim supporting
 * `getCurrentMessageId()`, range-aware `getChatMessages(range)`, `getLastMessageId()`,
 * `triggerSlash('/send ...' | '/setinput ...')`, `replaceVariables`, `_` (lodash), `toastr`,
 * `window.z` (Zod v4), `window.Mvu`, `registerMvuSchema`, and `waitGlobalInitialized`.
 */
export function buildSandboxedSrcDoc(rawHtml: string, opts: SandboxShimOptions): string {
  const chatMessages = opts.liteProseMode
    ? []
    : (opts.storyTurns ?? []).map((t) => ({
        message_id: t.index,
        name: t.userOnly ? (t.userName || opts.userName) : opts.charName,
        role: t.userOnly ? 'user' : 'assistant',
        is_user: Boolean(t.userOnly),
        is_system: false,
        is_hidden: false,
        mes: t.userOnly ? (t.userMessage ?? '') : t.narrative,
        message: t.userOnly ? (t.userMessage ?? '') : t.narrative,
        data: t.statData === undefined ? undefined : { stat_data: t.statData },
        extra: {},
      }));

  const currentId =
    typeof opts.currentMessageId === 'number'
      ? opts.currentMessageId
      : chatMessages.length > 0
        ? chatMessages[chatMessages.length - 1].message_id
        : 0;
  // A historical opening has no saved turn snapshot. Its form still uses live chat variables.
  const statFloorId = currentId === 0 && (opts.storyTurns?.length ?? 0) > 0 ? null : currentId;
  const currentRow = chatMessages.find(row => row.message_id === statFloorId);
  if (currentRow) currentRow.data = { stat_data: opts.statData };

  const allGreetings = opts.liteProseMode
    ? (currentId === 0 ? (opts.greetings?.length ? opts.greetings.map(() => '') : ['']) : [])
    : Array.isArray(opts.greetings) && opts.greetings.length > 0
      ? opts.greetings
      : typeof opts.currentNarrative === 'string' && currentId === 0
        ? [opts.currentNarrative]
        : [];
  const activeGreetingIdx =
    typeof opts.activeGreetingIndex === 'number'
      ? Math.max(0, Math.min(Math.max(0, allGreetings.length - 1), opts.activeGreetingIndex))
      : 0;

  // Ensure message #0 (opening) always exists with swipes[] & swipe_id for multi-greeting cards
  if (allGreetings.length > 0) {
    const existingZero = chatMessages.findIndex((m) => m.message_id === 0);
    const zeroObj = {
      message_id: 0,
      name: opts.charName,
      role: 'assistant',
      is_user: false,
      is_system: false,
      is_hidden: false,
      mes: allGreetings[activeGreetingIdx] ?? allGreetings[0] ?? '',
      message: allGreetings[activeGreetingIdx] ?? allGreetings[0] ?? '',
      swipe_id: activeGreetingIdx,
      swipes: allGreetings,
      data: statFloorId === 0 ? { stat_data: opts.statData } : undefined,
      extra: {},
    };
    if (existingZero >= 0) {
      chatMessages[existingZero] = zeroObj;
    } else {
      chatMessages.unshift(zeroObj);
    }
  }

  // Ensure the current floor message is always present in CHAT with its raw narrative
  if (typeof opts.currentNarrative === 'string' && currentId !== 0) {
    const existingIdx = chatMessages.findIndex((m) => m.message_id === currentId);
    const currentStatData = existingIdx >= 0 ? (chatMessages[existingIdx].data?.stat_data ?? opts.statData) : opts.statData;
    const currentObj = {
      message_id: currentId,
      name: opts.charName,
      role: 'assistant',
      is_user: false,
      is_system: false,
      is_hidden: false,
      mes: opts.currentNarrative,
      message: opts.currentNarrative,
      data: { stat_data: currentStatData },
      extra: {},
    };
    if (existingIdx >= 0) {
      chatMessages[existingIdx] = currentObj;
    } else {
      chatMessages.push(currentObj);
      chatMessages.sort((a, b) => a.message_id - b.message_id);
    }
  }

  const vueTag = opts.liteProseMode ? '' : buildVueTag(rawHtml);
  const moduleImporter = opts.liteProseMode ? '' : INLINE_MODULE_IMPORTER_SNIPPET;
  const bridgeScript = sandboxJQueryScript(Boolean(opts.liteProseMode)) + `<script>
(function(){${moduleImporter}
  const WID = ${safeJsonForInlineScript(opts.widgetId)};
  let STAT = ${safeJsonForInlineScript(opts.statData ?? {})};
  const INITIAL_SCOPED_VARS = ${safeJsonForInlineScript(opts.scopedVariables ?? {})};
  const CHAR = ${safeJsonForInlineScript(opts.charName || 'Character')};
  const USER = ${safeJsonForInlineScript(opts.userName || 'User')};
  let chatId = ${safeJsonForInlineScript(opts.chatSlot || 'default')};
  const CHAT = ${safeJsonForInlineScript(chatMessages)};
  const CURRENT_ID = ${safeJsonForInlineScript(currentId)};
  let LAST_MESSAGE_ID = CHAT.length > 0 ? CHAT[CHAT.length - 1].message_id : CURRENT_ID;
  // Text handed to the composer by createChatMessages()/\/setinput, so a following /trigger can send it.
  let STAGED_INPUT = '';
  const FIXED_STAT_FLOOR = ${safeJsonForInlineScript(opts.currentMessageId === undefined ? false : statFloorId)};
  let writeTurnId = ${safeJsonForInlineScript(opts.storyTurns?.at(-1)?.turnId ?? null)};
  let writeGreetingIndex = ${safeJsonForInlineScript(opts.activeGreetingIndex ?? null)};
  function statWriteScope(){
    return { cardId: ${safeJsonForInlineScript(opts.cardId ?? '')} || undefined,
      chatSlot: chatId, turnId: writeTurnId, greetingIndex: writeGreetingIndex ?? undefined };
  }
  let LAST_PUSHED_STAT_JSON = '';
  let pendingHostWrite = null;
  const EXT = ${safeJsonForInlineScript(opts.customExtensions ?? {})};
  let WORLDBOOKS = ${safeJsonForInlineScript(opts.liteProseMode ? [] : (opts.worldbooks ?? []))};
  let WORLDBOOK_NAMES = ${safeJsonForInlineScript(
    opts.liteProseMode
      ? []
      : Array.isArray(opts.worldbookNames)
        ? opts.worldbookNames
        : (opts.worldbooks ?? []).map((b) => b.name),
  )};
  const CHAR_WORLDBOOK_NAME = ${safeJsonForInlineScript(opts.charWorldbookName ?? null)};
  const CHAR_DATA = ${safeJsonForInlineScript(opts.charData ?? { name: opts.charName || 'Character' })};
  const REGEX_SCRIPTS = ${safeJsonForInlineScript(
    (opts.regexScripts ?? []).map((r) => ({
      findRegex: r.findRegex,
      replaceString: r.replaceString,
      disabled: Boolean(r.disabled),
      placement: Array.isArray(r.placement) ? r.placement : [],
      trimStrings: Array.isArray(r.trimStrings) ? r.trimStrings : [],
          markdownOnly: Boolean(r.markdownOnly),
          promptOnly: Boolean(r.promptOnly),
          minDepth: typeof r.minDepth === 'number' ? r.minDepth : null,
          maxDepth: typeof r.maxDepth === 'number' ? r.maxDepth : null,
        })),
  )};
  const WORLDBOOK_CACHE = new Map();
  const PENDING_WB_REQS = new Map();
  const PENDING_MSG_REQS = new Map();
  let wbReqSeq = 0;
  let msgReqSeq = 0;
  if (Array.isArray(WORLDBOOKS)) {
    for (let i = 0; i < WORLDBOOKS.length; i++) {
      const b = WORLDBOOKS[i];
      if (b && b.name) {
        WORLDBOOK_CACHE.set(b.name, cloneDeep(b.entries || []));
        if (WORLDBOOK_NAMES.indexOf(b.name) === -1) WORLDBOOK_NAMES.push(b.name);
      }
    }
  }
  const LISTENERS = new Map();
  const apiRequests = new Map();
  if (typeof window.fetch === 'function') {
    const requestPrefix = Math.random().toString(36).slice(2);
    let sequence = 0;
    window.fetch = (${createChatApiFetch.toString()})(window.fetch.bind(window), function(mode, payload, signal){
      return new Promise(function(resolve, reject){
        const requestId = requestPrefix + '-' + (++sequence);
        function finish(){
          clearTimeout(timer);
          apiRequests.delete(requestId);
          if (signal) signal.removeEventListener('abort', abort);
        }
        function abort(){ finish(); reject(signal.reason); }
        const timer = setTimeout(function(){ finish(); reject(new Error('外部模型转发超时')); }, mode === 'generate' ? 190000 : 40000);
        apiRequests.set(requestId, function(result){ finish(); resolve(result); });
        if (signal && signal.aborted) return abort();
        if (signal) signal.addEventListener('abort', abort, { once: true });
        window.parent.postMessage({ widgetId: WID, type: 'tavern:apiProxy', requestId, mode, payload }, '*');
      });
    }, document.baseURI);
  }
  ${buildSandboxExportBridgeScript()}
  if (${opts.helperRuntime ? 'true' : 'false'}) {
    window.alert = text => window.parent.postMessage({ type: 'tavern:alert', widgetId: WID, text: String(text) }, '*');
  }

  function reportScriptError(scriptName, err){
    try {
      const msg = (err && typeof err === 'object' && err.message) ? String(err.message) : String(err || 'Unknown script error');
      window.parent.postMessage({ widgetId: WID, type: 'tavern:scriptError', scriptName: String(scriptName || window.__TAVERN_CURRENT_SCRIPT__ || 'script'), message: msg }, '*');
    } catch(e){}
  }
  window.__tavernReportScriptError = reportScriptError;
  window.addEventListener('error', function(evt){
    if (evt && evt.message) reportScriptError(window.__TAVERN_CURRENT_SCRIPT__ || 'runtime', evt.error || evt.message);
  });
  window.addEventListener('unhandledrejection', function(evt){
    if (evt && evt.reason) reportScriptError(window.__TAVERN_CURRENT_SCRIPT__ || 'async', evt.reason);
  });

  function cloneDeep(v){
    try { return JSON.parse(JSON.stringify(v)); } catch(e){ return v; }
  }
  function canonicalizeJson(v){
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(canonicalizeJson);
    const out = {};
    const keys = Object.keys(v).sort();
    for (let i = 0; i < keys.length; i++){
      const k = keys[i];
      if (v[k] !== undefined) out[k] = canonicalizeJson(v[k]);
    }
    return out;
  }
  function canonicalJson(v){
    try { return JSON.stringify(canonicalizeJson(v)); } catch(e){ return JSON.stringify(v); }
  }
  function getByPath(obj, path, def){
    if (obj == null || !path) return obj === undefined ? def : obj;
    const parts = Array.isArray(path) ? path : String(path).replace(/\\[(\\d+)\\]/g, '.$1').split('.').filter(Boolean);
    let cur = obj;
    for (let i = 0; i < parts.length; i++){
      if (cur == null || typeof cur !== 'object') return def;
      cur = cur[parts[i]];
    }
    return cur === undefined ? def : cur;
  }
  function reservedKey(key){
    return key === '__proto__' || key === 'constructor' || key === 'prototype';
  }
  function setByPath(obj, path, val){
    if (obj == null || !path) return obj;
    const parts = Array.isArray(path) ? path : String(path).replace(/\\[(\\d+)\\]/g, '.$1').split('.').filter(Boolean);
    if (parts.some(reservedKey)) return obj;
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++){
      const k = parts[i];
      if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    if (parts.length > 0) cur[parts[parts.length - 1]] = val;
    return obj;
  }
  function mergeDeep(target){
    for (let i = 1; i < arguments.length; i++){
      const src = arguments[i];
      if (!src || typeof src !== 'object') continue;
      Object.keys(src).forEach(function(k){
        if (reservedKey(k)) return;
        if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
          mergeDeep(target[k], src[k]);
        } else {
          target[k] = cloneDeep(src[k]);
        }
      });
    }
    return target;
  }

  function unsetByPath(obj, path){
    if (obj == null || !path) return false;
    const parts = Array.isArray(path) ? path : String(path).replace(/\\[(\\d+)\\]/g, '.$1').split('.').filter(Boolean);
    if (parts.some(reservedKey)) return false;
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++){
      if (cur == null || typeof cur !== 'object') return false;
      cur = cur[parts[i]];
    }
    if (cur == null || typeof cur !== 'object' || parts.length === 0) return false;
    const last = parts[parts.length - 1];
    if (Array.isArray(cur)) {
      const idx = Number(last);
      if (Number.isNaN(idx) || idx < 0 || idx >= cur.length) return false;
      cur.splice(idx, 1);
      return true;
    }
    if (last in cur) { delete cur[last]; return true; }
    return false;
  }

  // Expose authentic full Lodash, Zod v4 & js-yaml from parent MCP App bundle (zero external CDN dependency)
  try {
    if (!window._ && window.parent && window.parent.__TAVERN_LODASH__) {
      window._ = window.parent.__TAVERN_LODASH__;
    }
    if (!window.z && window.parent && window.parent.__TAVERN_ZOD4__) {
      window.z = window.parent.__TAVERN_ZOD4__;
    }
    if (!window.YAML && window.parent && window.parent.__TAVERN_YAML__) {
      window.YAML = window.parent.__TAVERN_YAML__;
    }
  } catch(e){}

  if (!window._) {
    window._ = {
      get: getByPath,
      set: setByPath,
      unset: unsetByPath,
      add: function(a, b){ return (Number(a) || 0) + (Number(b) || 0); },
      has: function(o, p){ return getByPath(o, p, Symbol.for('__missing__')) !== Symbol.for('__missing__'); },
      cloneDeep: cloneDeep,
      merge: mergeDeep,
      assign: Object.assign,
      isEmpty: function(v){ return v == null || (Array.isArray(v) || typeof v === 'string' ? v.length === 0 : typeof v === 'object' ? Object.keys(v).length === 0 : false); },
      isObject: function(v){ return v !== null && typeof v === 'object'; },
      isArray: Array.isArray,
      isString: function(v){ return typeof v === 'string'; },
      isNumber: function(v){ return typeof v === 'number' && !Number.isNaN(v); },
      clamp: function(n, min, max){ return Math.min(Math.max(n, min), max); },
      debounce: function(fn, wait){ let t; return function(){ const a = arguments, c = this; clearTimeout(t); t = setTimeout(function(){ fn.apply(c, a); }, wait || 100); }; },
      throttle: function(fn, wait){ let last = 0; return function(){ const now = Date.now(); if (now - last >= (wait || 100)) { last = now; return fn.apply(this, arguments); } }; },
    };
  }

  if (!window.toastr) {
    const showToast = function(msg){
      try { window.parent.postMessage({ widgetId: WID, type: 'tavern:toast', text: String(msg || '') }, '*'); } catch(e){}
    };
    window.toastr = { info: showToast, success: showToast, warning: showToast, error: showToast };
  }

  function ownedCallback(fn, ownerScript = String(window.__TAVERN_CURRENT_SCRIPT__ || ''), ownerId = String(window.__TAVERN_CURRENT_SCRIPT_ID__ || '')){
    return function(...args){
      const prevName = window.__TAVERN_CURRENT_SCRIPT__;
      const prevId = window.__TAVERN_CURRENT_SCRIPT_ID__;
      window.__TAVERN_CURRENT_SCRIPT__ = ownerScript;
      window.__TAVERN_CURRENT_SCRIPT_ID__ = ownerId;
      try {
        const result = fn.apply(this, args);
        if (result && typeof result.then === 'function') return Promise.resolve(result).catch(e => reportScriptError(ownerScript || 'async', e));
        return result;
      } catch (e) { reportScriptError(ownerScript || 'runtime', e); }
      finally {
        window.__TAVERN_CURRENT_SCRIPT__ = prevName;
        window.__TAVERN_CURRENT_SCRIPT_ID__ = prevId;
      }
    };
  }
  const MESSAGE_ID_EVENTS = new Set([
    'message_swiped',
    'message_sent',
    'message_received',
    'message_edited',
    'message_updated',
    'user_message_rendered',
    'character_message_rendered',
  ]);
  function normalizeEventArgs(evt, args){
    if (!MESSAGE_ID_EVENTS.has(evt)) return args;
    const raw = args[0];
    let parsed = NaN;
    if (typeof raw === 'number' && Number.isInteger(raw)) {
      parsed = raw;
    } else if (typeof raw === 'string' && /^-?\\d+$/.test(raw.trim())) {
      parsed = Number(raw.trim());
    }
    if (!Number.isFinite(parsed)) {
      try { console.warn('[TavernEvents] Ignored "' + evt + '" with invalid message_id:', raw); } catch {}
      return null;
    }
    const next = args.slice();
    next[0] = parsed;
    return next;
  }
  function cloneEventArgs(args){
    if (!Array.isArray(args) || args.length === 0) return [];
    return args.map(function(item){
      if (item === null || item === undefined) return item;
      const t = typeof item;
      if (t === 'string' || t === 'number' || t === 'boolean') return item;
      if (t === 'function' || t === 'symbol') return undefined;
      try { return JSON.parse(JSON.stringify(item)); } catch { return undefined; }
    });
  }
  function dispatchListeners(evt, args, seen, pending){
    const normalized = normalizeEventArgs(evt, args);
    if (!normalized) return;
    for (const entry of (LISTENERS.get(evt) || []).slice()) {
      if (entry.once) eventRemoveListener(evt, entry.fn);
      if (seen && seen.has(entry.fn)) continue;
      if (seen) seen.add(entry.fn);
      const res = entry.invoke(...normalized);
      if (pending && res && typeof res.then === 'function') pending.push(res);
    }
  }
  async function dispatchListenersAsync(evt, args, seen){
    const normalized = normalizeEventArgs(evt, args);
    if (!normalized) return;
    for (const entry of (LISTENERS.get(evt) || []).slice()) {
      if (entry.once) eventRemoveListener(evt, entry.fn);
      if (seen && seen.has(entry.fn)) continue;
      if (seen) seen.add(entry.fn);
      try {
        await entry.invoke(...normalized);
      } catch (e) {
        reportScriptError(window.__TAVERN_CURRENT_SCRIPT__ || 'runtime', e);
      }
    }
  }
  let mvuUpdateEndedDepth = 0;
  function isMvuUpdateEndedEvent(evt){
    return evt === 'mag_variable_update_ended' || evt === 'mvu_variable_update_ended';
  }
  function emitLocalTracked(evt, args){
    const aliases = MVU_ALIASES.get(evt);
    const seen = aliases ? new Set() : null;
    const pending = [];
    dispatchListeners(evt, args, seen, pending);
    for (const alias of aliases || []) {
      if (LISTENERS.get(alias)?.length) dispatchListeners(alias, args, seen, pending);
    }
    return pending;
  }
  function emitLocal(evt, args){
    const trackMvu = isMvuUpdateEndedEvent(evt);
    if (trackMvu) mvuUpdateEndedDepth += 1;
    let pending = [];
    try {
      pending = emitLocalTracked(evt, args);
    } finally {
      if (trackMvu) {
        const release = () => { mvuUpdateEndedDepth = Math.max(0, mvuUpdateEndedDepth - 1); };
        if (pending.length > 0) Promise.allSettled(pending).then(release);
        else release();
      }
    }
    return pending.length > 0 ? Promise.all(pending).then(() => undefined) : Promise.resolve();
  }
  function relayEventToHost(evt, args){
    if (evt === 'VARIABLES_UPDATED' || typeof evt !== 'string' || !evt) return;
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          widgetId: WID,
          type: 'tavern:eventBroadcast',
          event: evt,
          args: cloneEventArgs(args),
        }, '*');
      }
    } catch {}
  }
  function eventEmit(evt, ...args){
    const done = emitLocal(evt, args);
    relayEventToHost(evt, args);
    return done;
  }
  async function emitLocalAsync(evt, args){
    const trackMvu = isMvuUpdateEndedEvent(evt);
    if (trackMvu) mvuUpdateEndedDepth += 1;
    try {
      const aliases = MVU_ALIASES.get(evt);
      const seen = new Set();
      await dispatchListenersAsync(evt, args, seen);
      for (const alias of aliases || []) {
        if (LISTENERS.get(alias)?.length) await dispatchListenersAsync(alias, args, seen);
      }
    } finally {
      if (trackMvu) mvuUpdateEndedDepth = Math.max(0, mvuUpdateEndedDepth - 1);
    }
  }
  async function eventEmitAndWait(evt, ...args){
    await emitLocalAsync(evt, args);
    relayEventToHost(evt, args);
  }
  async function emitPairAndWait(primary, secondary, ...args){
    const seen = new Set();
    await dispatchListenersAsync(primary, args, seen);
    if (secondary && secondary !== primary) {
      await dispatchListenersAsync(secondary, args, seen);
    }
    const hostEvents = parentContext()?.eventSource;
    if (hostEvents && hostEvents !== eventSource && hostEvents.emit) await hostEvents.emit(secondary || primary, ...args);
  }
  const INJECTED_PROMPTS = new Map();
  let injectedPromptSeq = 0;
  function injectPrompts(prompts){
    if (!Array.isArray(prompts)) return;
    for (let i = 0; i < prompts.length; i++){
      const item = prompts[i];
      if (!item || typeof item !== 'object') continue;
      const id = (typeof item.id === 'string' && item.id.trim()) ? item.id : ('injected-' + (++injectedPromptSeq));
      INJECTED_PROMPTS.set(id, {
        id,
        content: typeof item.content === 'string' ? item.content : String(item.content ?? ''),
        position: typeof item.position === 'string' ? item.position : 'in_chat',
        depth: typeof item.depth === 'number' && Number.isFinite(item.depth) ? item.depth : 0,
        role: (item.role === 'user' || item.role === 'assistant' || item.role === 'system') ? item.role : 'system',
        should_scan: Boolean(item.should_scan),
        filter: typeof item.filter === 'function' ? item.filter : null,
      });
    }
  }
  function uninjectPrompts(ids){
    if (!Array.isArray(ids)) return;
    for (let i = 0; i < ids.length; i++){
      INJECTED_PROMPTS.delete(String(ids[i]));
    }
  }
  async function resolveActiveInjectedPrompts(){
    const out = [];
    for (const entry of INJECTED_PROMPTS.values()){
      if (!entry || entry.position === 'none') continue;
      if (typeof entry.filter === 'function'){
        let keep = true;
        try { keep = Boolean(await entry.filter()); } catch (e) { reportScriptError('injectPrompts.filter', e); keep = false; }
        if (!keep) continue;
      }
      const content = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (!content) continue;
      out.push({
        id: entry.id,
        content,
        position: entry.position,
        depth: entry.depth,
        role: entry.role,
        should_scan: entry.should_scan,
      });
    }
    return out;
  }
  function registerListener(evt, fn, mode, owner, id){
    const stop = () => eventRemoveListener(evt, fn);
    if (typeof fn !== 'function') return { stop };
    if (mode === 'first' || mode === 'last') stop();
    const list = LISTENERS.get(evt) || [];
    const priority = mode === 'first' ? -1 : mode === 'last' ? 1 : 0;
    const entry = { fn, invoke: ownedCallback(fn, owner, id), once: mode === 'once', priority };
    if (!list.some(item => item.fn === fn)) {
      if (mode === 'first') {
        list.unshift(entry);
      } else if (mode === 'last') {
        list.push(entry);
      } else {
        const firstLastIdx = list.findIndex(item => item.priority > 0);
        if (firstLastIdx >= 0) list.splice(firstLastIdx, 0, entry);
        else list.push(entry);
      }
      LISTENERS.set(evt, list);
      const scriptId = id || getScriptId();
      const registry = window.__TAVERN_SCRIPT_REGISTRY__?.get(scriptId);
      const prefix = 'script_button::' + scriptId + '::';
      if (registry?.inferButtons && typeof evt === 'string' && evt.startsWith(prefix)) {
        const name = evt.slice(prefix.length);
        if (name && !registry.buttons.some(button => button.name === name)) setButtons(scriptId, [{ name, visible: true }], true);
      }
    }
    return { stop };
  }
  function eventOn(evt, fn){ return registerListener(evt, fn, 'on'); }
  function eventOnButton(name, fn){ return registerListener(getButtonEvent(name), fn, 'on'); }
  function eventMakeLast(evt, fn){ return registerListener(evt, fn, 'last'); }
  function eventMakeFirst(evt, fn){ return registerListener(evt, fn, 'first'); }
  function eventOnce(evt, fn){ return registerListener(evt, fn, 'once'); }
  function eventRemoveListener(evt, fn){
    const list = LISTENERS.get(evt) || [];
    LISTENERS.set(evt, list.filter(entry => entry.fn !== fn));
  }
  function eventClearEvent(evt){
    LISTENERS.delete(evt);
  }
  function eventClearListener(fn){
    if (typeof fn !== 'function') return;
    LISTENERS.forEach(function(list, evt){
      const next = list.filter(entry => entry.fn !== fn);
      if (next.length > 0) LISTENERS.set(evt, next);
      else LISTENERS.delete(evt);
    });
  }
  function eventClearAll(){
    LISTENERS.clear();
  }

  function normalizeVarPath(path){
    if (Array.isArray(path)) return path[0] === 'stat_data' ? path.slice(1) : path;
    const s = String(path || '').trim();
    if (s === 'stat_data') return '';
    return s.startsWith('stat_data.') ? s.slice('stat_data.'.length) : s;
  }
  function insertMissingDeep(target, src){
    if (!src || typeof src !== 'object') return target;
    Object.keys(src).forEach(function(k){
      if (reservedKey(k)) return;
      if (!(k in target) || target[k] === undefined) {
        target[k] = cloneDeep(src[k]);
      } else if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
        insertMissingDeep(target[k], src[k]);
      }
    });
    return target;
  }

  let LAST_SCOPED_REV = 0;
  const SCOPED_VARS = {
    global: cloneDeep(INITIAL_SCOPED_VARS.global || {}),
    preset: cloneDeep(INITIAL_SCOPED_VARS.preset || {}),
    character: cloneDeep(INITIAL_SCOPED_VARS.character || {}),
    chat: cloneDeep(INITIAL_SCOPED_VARS.chat || {}),
    script: Object.assign(Object.create(null), cloneDeep(INITIAL_SCOPED_VARS.script || {})),
  };
  function getScriptScopeBucket(scriptId){
    const key = String(scriptId || getScriptId() || '__default__');
    if (!Object.prototype.hasOwnProperty.call(SCOPED_VARS.script, key)) {
      SCOPED_VARS.script[key] = {};
    }
    return SCOPED_VARS.script[key];
  }
  function setScriptScopeBucket(scriptId, nextObj){
    const key = String(scriptId || getScriptId() || '__default__');
    SCOPED_VARS.script[key] = nextObj;
    return key;
  }
  function pushScopedVarUpdate(scope, data, scriptId){
    try {
      window.parent.postMessage({
        widgetId: WID,
        type: 'tavern:updateScopedVars',
        scope: scope,
        scriptId: scriptId,
        data: cloneDeep(data || {}),
      }, '*');
    } catch(e){}
    eventEmit('VARIABLES_UPDATED', STAT);
  }
  // #19 message-level fields are transient. Scope to this chat, stable turn and swipe,
  // never to an index alone (rollback can reuse an index for a different turn).
  const localExtras = new Map();
  const wrapperKeys = new Set(['stat_data', 'display_data', 'delta_data', 'initialized_lorebooks', 'schema']);
  function extrasKey(row){
    const target = parentContext()?.rowTarget?.(row);
    if (!target) return row;
    return JSON.stringify([target.kind, target.turnId, row.swipe_id ?? 0]);
  }
  function storeExtras(row, value){
    const extras = parentContext()?.rowExtras ?? localExtras;
    const key = extrasKey(row);
    const data = Object.fromEntries(Object.entries(value).filter(([k]) => !reservedKey(k) && !wrapperKeys.has(k)));
    extras.delete(key);
    if (Object.keys(data).length) extras.set(key, cloneDeep(data));
    if (extras.size > 256) extras.delete(extras.keys().next().value);
  }
  function saveMessageExtras(option, value){
    if (option?.type === 'message' && value?.stat_data && typeof value.stat_data === 'object') {
      storeExtras(resolveMessage(option.message_id).row, value);
    }
  }
  function resolveMessage(id){
    const host = helperHostChat();
    const rows = host || CHAT;
    const latest = id === undefined || id === null || id === '' || id === 'latest';
    const num = latest ? -1 : Number(id);
    const row = latest ? rows.findLast(r => !r.is_system)
      : Number.isInteger(num) && (num < 0 ? rows.at(num) : host ? rows[num] : rows.find(r => r.message_id === num));
    if (!row && !(latest && rows.length)) throw new RangeError('Message not found: ' + String(id ?? 'latest'));
    return { row, rows, fromHost: Boolean(host) };
  }
  function requireWritableMessage(option){
    if (option?.type !== 'message') return;
    const { row, rows, fromHost } = resolveMessage(option.message_id);
    const active = rows.findLast(r => !r.is_user && !r.is_system);
    if (!row || row !== active || (!fromHost && FIXED_STAT_FLOOR !== false && FIXED_STAT_FLOOR !== row.message_id)
        || ${opts.currentMessageId !== undefined && currentId < (opts.storyTurns?.at(-1)?.index ?? currentId)}) {
      throw new Error('Only the active assistant message can update MVU variables');
    }
    if (option.swipe_id !== undefined && option.swipe_id !== 'current' && option.swipe_id !== (row.swipe_id ?? 0)) {
      throw new Error('Only the current swipe can update MVU variables');
    }
  }
  function isScopeOption(val){
    return Boolean(val && typeof val === 'object' && !Array.isArray(val) && typeof val.type === 'string');
  }
  function readScopeTarget(option){
    if (!isScopeOption(option) || option.type === 'message') {
      if (option?.type === 'message') {
        const { row, rows, fromHost } = resolveMessage(option.message_id);
        if (row?.is_user && row === rows.findLast(r => !r.is_system)) {
          return { kind: 'user_message', key: extrasKey(row), data: messageVariables(row, fromHost)[row.swipe_id ?? 0] ?? {} };
        }
        if (option.message_id === undefined || option.message_id === 'latest' || option.message_id === -1 || option.message_id === '-1') {
          return { kind: 'message', data: STAT, hasExplicitMessage: false };
        }
        const vars = row ? (messageVariables(row, fromHost)[row.swipe_id ?? 0] ?? {}) : {};
        const sd = (vars && typeof vars === 'object' && vars.stat_data && typeof vars.stat_data === 'object') ? vars.stat_data : vars;
        return { kind: 'message', data: sd || {}, hasExplicitMessage: true, rawMessageVars: vars };
      }
      return { kind: 'message', data: STAT, hasExplicitMessage: false };
    }
    const t = option.type;
    if (t === 'script') {
      return { kind: 'script', scriptId: option.script_id, data: getScriptScopeBucket(option.script_id) };
    }
    if (t === 'chat' || t === 'global' || t === 'character' || t === 'preset') {
      return { kind: t, data: SCOPED_VARS[t] };
    }
    return { kind: 'chat', data: SCOPED_VARS.chat };
  }
  function writeScopeTarget(target, nextObj, option){
    const cleaned = cloneDeep(nextObj && typeof nextObj === 'object' ? nextObj : {});
    if (target.kind === 'user_message') {
      const { row, rows } = resolveMessage(option.message_id);
      if (!row?.is_user || row !== rows.findLast(r => !r.is_system) || extrasKey(row) !== target.key ||
          (option.swipe_id != null && option.swipe_id !== 'current' && option.swipe_id !== (row.swipe_id ?? 0))) {
        throw new Error('User message changed while updating');
      }
      storeExtras(row, cleaned);
      return getVariables(option);
    }
    if (target.kind === 'message') {
      requireWritableMessage(option);
      saveMessageExtras(option, cleaned);
      const unwrapped = (cleaned.stat_data && typeof cleaned.stat_data === 'object') ? cleaned.stat_data : cleaned;
      if (Object.prototype.hasOwnProperty.call(unwrapped, 'stat_data')) {
        delete unwrapped.stat_data;
      }
      pushStatUpdate(unwrapped, undefined, option);
      return getVariables(option);
    }
    if (target.kind === 'script') {
      const resolvedKey = setScriptScopeBucket(target.scriptId, cleaned);
      pushScopedVarUpdate('script', cleaned, resolvedKey);
      return cloneDeep(cleaned);
    }
    SCOPED_VARS[target.kind] = cleaned;
    pushScopedVarUpdate(target.kind, cleaned, undefined);
    return cloneDeep(cleaned);
  }
  function getVariables(option){
    if (option?.type === 'message') {
      const { row, fromHost } = resolveMessage(option.message_id);
      if (!row) return {};
      const vars = messageVariables(row, fromHost)[row.swipe_id ?? 0];
      return vars ? cloneDeep(vars) : {};
    }
    const target = readScopeTarget(option);
    const snap = cloneDeep(target.data || {});
    if (target.kind === 'message') {
      return Object.assign({ stat_data: snap }, snap);
    }
    return snap;
  }
  function getAllVariables(){
    const statSnap = cloneDeep(STAT);
    return Object.assign(
      {},
      cloneDeep(SCOPED_VARS.global),
      cloneDeep(SCOPED_VARS.preset),
      cloneDeep(SCOPED_VARS.character),
      cloneDeep(SCOPED_VARS.chat),
      statSnap,
      { stat_data: statSnap },
    );
  }
  function getVariable(path, defOrOption, maybeDef){
    const hasOpt = isScopeOption(defOrOption);
    const target = hasOpt ? readScopeTarget(defOrOption) : readScopeTarget(undefined);
    const def = hasOpt ? maybeDef : defOrOption;
    const norm = target.kind === 'message' ? normalizeVarPath(path) : (Array.isArray(path) ? path : String(path || '').trim());
    if (!norm || (Array.isArray(norm) && norm.length === 0)) return cloneDeep(target.data || {});
    return getByPath(target.data || {}, norm, def);
  }
  function pushStatUpdate(nextStat, prevSnap = makeMvuSnapshot(STAT), option, notifyMvu = true){
    const cleaned = cloneDeep(nextStat || {});
    if (cleaned && typeof cleaned === 'object' && Object.prototype.hasOwnProperty.call(cleaned, 'stat_data')) {
      delete cleaned.stat_data;
    }
    STAT = cleaned;
    syncFloorVariables();
    const activeRow = helperHostChat()?.findLast(row => !row.is_user && !row.is_system);
    pendingHostWrite = activeRow ? { row: activeRow, swipe: activeRow.swipe_id ?? 0, stat: STAT } : null;
    LAST_PUSHED_STAT_JSON = canonicalJson(STAT);
    try {
      window.parent.postMessage({ widgetId: WID, type: 'tavern:updateStat', statData: STAT,
        scope: { ...statWriteScope(), messageVariables: option?.type === 'message' } }, '*');
    } catch(e){}
    eventEmit('VARIABLES_UPDATED', STAT);
    if (notifyMvu && mvuUpdateEndedDepth === 0) emitMvuEvent(MVU_EVENTS.VARIABLE_UPDATE_ENDED, makeMvuSnapshot(STAT), prevSnap);
  }
  function replaceVariables(next, option){
    const target = readScopeTarget(option);
    return writeScopeTarget(target, next || {}, option);
  }
  function insertVariables(patch, option){
    const target = readScopeTarget(option);
    const raw = (target.kind === 'message' && patch && typeof patch === 'object' && patch.stat_data && typeof patch.stat_data === 'object')
      ? patch.stat_data
      : (patch || {});
    const merged = insertMissingDeep(cloneDeep(target.data || {}), raw);
    return writeScopeTarget(target, merged, option);
  }
  function insertOrAssignVariables(patchOrPath, maybeValOrOption, maybeOption){
    if (typeof patchOrPath === 'string') {
      const target = readScopeTarget(maybeOption);
      const norm = target.kind === 'message' ? normalizeVarPath(patchOrPath) : patchOrPath.trim();
      const next = cloneDeep(target.data || {});
      if (!norm && maybeValOrOption && typeof maybeValOrOption === 'object') {
        return writeScopeTarget(target, maybeValOrOption, maybeOption);
      } else if (norm) {
        setByPath(next, norm, cloneDeep(maybeValOrOption));
        return writeScopeTarget(target, next, maybeOption);
      }
      return getVariables(maybeOption);
    }
    const target = readScopeTarget(maybeValOrOption);
    const raw = (target.kind === 'message' && patchOrPath && typeof patchOrPath === 'object' && patchOrPath.stat_data && typeof patchOrPath.stat_data === 'object')
      ? patchOrPath.stat_data
      : (patchOrPath || {});
    const merged = mergeDeep(cloneDeep(target.data || {}), raw);
    return writeScopeTarget(target, merged, maybeValOrOption);
  }
  function deleteVariable(path, option){
    const target = readScopeTarget(option);
    if (target.kind === 'message') requireWritableMessage(option);
    const norm = target.kind === 'message' ? normalizeVarPath(path) : (Array.isArray(path) ? path : String(path || '').trim());
    if (!norm || (Array.isArray(norm) && norm.length === 0)) {
      return { variables: getVariables(option), delete_occurred: false };
    }
    const next = cloneDeep(target.data || {});
    const occurred = unsetByPath(next, norm);
    if (occurred) writeScopeTarget(target, next, option);
    return { variables: getVariables(option), delete_occurred: occurred };
  }
  function updateVariablesWith(updater, option){
    const target = readScopeTarget(option);
    const prevSnap = cloneDeep(target.data || {});
    const prevJson = JSON.stringify(prevSnap);
    if (target.kind !== 'message') {
      const draft = cloneDeep(prevSnap);
      const slot = chatId;
      const finishScoped = (res) => {
        if (target.kind === 'chat' && (slot !== chatId || prevJson !== JSON.stringify(getVariables(option)))) {
          throw new Error('Chat variables changed while updating');
        }
        const nextObj = (res && typeof res === 'object') ? res : draft;
        return writeScopeTarget(target, nextObj, option);
      };
      try {
        const res = typeof updater === 'function' ? updater(draft) : draft;
        return res && typeof res.then === 'function' ? Promise.resolve(res).then(finishScoped) : finishScoped(res);
      } catch(e){
        reportScriptError('updateVariablesWith', e);
        return getVariables(option);
      }
    }
    requireWritableMessage(option);
    const originalScope = JSON.stringify(statWriteScope());
    const draft = Object.assign({ stat_data: cloneDeep(prevSnap) }, cloneDeep(prevSnap));
    const finish = (res) => {
      const targetObj = (res && typeof res === 'object') ? res : draft;
      const topClone = cloneDeep(targetObj);
      const sd = (targetObj.stat_data && typeof targetObj.stat_data === 'object') ? cloneDeep(targetObj.stat_data) : null;
      delete topClone.stat_data;
      const sdChanged = sd !== null && JSON.stringify(sd) !== prevJson;
      const nextStat = sdChanged || (sd && Object.keys(topClone).length === 0) ? sd : topClone;
      return writeScopeTarget(target, nextStat, option);
    };
    try {
      const res = typeof updater === 'function' ? updater(draft) : draft;
      if (res && typeof res.then === 'function') {
        return Promise.resolve(res).then((value) => {
          if (originalScope !== JSON.stringify(statWriteScope()) || prevJson !== JSON.stringify(STAT)) {
            throw new Error('MVU variables changed while the update was pending');
          }
          requireWritableMessage(option);
          return finish(value);
        });
      }
      return finish(res);
    } catch(e){
      reportScriptError('updateVariablesWith', e);
      return getVariables(option);
    }
  }

  function getCurrentMessageId(){
    const host = helperHostChat();
    if (host) {
      const idx = host.findIndex(r => !r.is_user && r.tavernTurnIndex === CURRENT_ID);
      if (idx >= 0) return idx;
    }
    return CURRENT_ID;
  }
  function getLastMessageId(){
    const chat = helperHostChat();
    return chat ? chat.length - 1 : LAST_MESSAGE_ID;
  }
  function parentContext(){
    try { return window.parent !== window ? window.parent.SillyTavern?.getContext?.() : null; } catch { return null; }
  }
  // The host chat includes the greeting and both sides of each story turn.
  // Share the same 0-based sequence across both helper and floor same-origin iframes.
  function helperHostChat(){
    const hostMessages = parentContext()?.chat;
    return Array.isArray(hostMessages) ? hostMessages : null;
  }
  function messageVariables(row, fromHost){
    const vars = baseMessageVariables(row, fromHost);
    const cache = parentContext()?.rowExtras ?? localExtras;
    if (!cache.size) return vars;
    const extras = cache.get(extrasKey(row));
    if (!extras) return vars;
    const swipe = row.swipe_id ?? 0;
    return { ...vars, [swipe]: { ...cloneDeep(extras), ...vars[swipe] } };
  }
  function baseMessageVariables(row, fromHost){
    if (fromHost) {
      const variables = row.variables ?? row.swipes_data ?? (row.data ? { [row.swipe_id ?? 0]: row.data } : {});
      if (pendingHostWrite?.row === row && pendingHostWrite.swipe === (row.swipe_id ?? 0)) {
        return { ...variables, [pendingHostWrite.swipe]: { ...variables[pendingHostWrite.swipe], stat_data: pendingHostWrite.stat } };
      }
      return variables;
    }
    if (!row.data && !row.__pendingUser) {
      const saved = parentContext()?.chat?.find(r => r.tavernTurnIndex === row.message_id);
      if (saved?.variables) return saved.variables;
    }
    return row.data ? { [row.swipe_id ?? 0]: row.data } : {};
  }
  function contextChat(){
    const host = helperHostChat();
    if (host) return host;
    for (const row of CHAT) {
      row.swipe_id ??= 0;
      const variables = messageVariables(row, false);
      row.variables = (row.swipes ?? [row.message]).map((_, i) => variables[i] ?? {});
    }
    return CHAT;
  }
  function syncFloorVariables(){
    const floorId = FIXED_STAT_FLOOR === false ? LAST_MESSAGE_ID : FIXED_STAT_FLOOR;
    const row = CHAT.find(r => r.message_id === floorId && !r.is_user && !r.is_system);
    if (row) row.data = { stat_data: cloneDeep(STAT) };
  }
  function getChatMessages(range, options){
    const hostMessages = helperHostChat();
    const messages = hostMessages ? hostMessages.map((row, i) => ({
      ...row, message_id: i, role: row.is_user ? 'user' : row.is_system ? 'system' : 'assistant', message: row.mes,
    })) : CHAT;
    let selected = selectChatRange(messages, range);
    if (options?.role && options.role !== 'all') selected = selected.filter(row => row.role === options.role);
    if (options?.hide_state === 'hidden') selected = selected.filter(row => Boolean(row.is_hidden));
    else if (options?.hide_state === 'unhidden') selected = selected.filter(row => !row.is_hidden);
    return selected.map(row => {
      const swipe = row.swipe_id ?? 0;
      const swipes = row.swipes ?? [row.message];
      const variables = messageVariables(hostMessages?.[row.message_id] ?? row, Boolean(hostMessages));
      const swipesData = swipes.map((_, i) => variables[i] ?? {});
      return cloneDeep({ extra: {}, ...row, data: swipesData[swipe] ?? {}, swipe_id: swipe, swipes, swipes_data: swipesData });
    });
  }
  function selectChatRange(messages, range){
    if (range === undefined || range === null || range === '') {
      return messages;
    }
    const tail = () => (messages.length > 0 ? [messages[messages.length - 1]] : []);
    let raw = String(range).trim();
    if (raw === '-1') return tail();
    const currentMsgId = getCurrentMessageId();
    // A bare currentMessageId macro must keep the "fall back to the newest floor" behaviour,
    // so it is resolved before generic macro substitution.
    if (raw === '{{currentMessageId}}') {
      const cur = messages.find(function(m){ return m.message_id === currentMsgId; });
      return cur ? [cur] : tail();
    }
    // SillyTavern ranges routinely embed macros, e.g. '0-{{lastMessageId}}' or '{{n}}-{{lastMessageId}}'.
    // Resolve them first so the numeric patterns below actually match instead of falling back to "all".
    if (raw.indexOf('{{') >= 0) {
      raw = raw.replace(/\\{\\{\\s*([^{}]+?)\\s*\\}\\}/g, function(full, key){
        const name = String(key).toLowerCase();
        if (name === 'lastmessageid') return String(messages.length > 0 ? messages[messages.length - 1].message_id : -1);
        if (name === 'currentmessageid') return String(currentMsgId);
        return full;
      }).trim();
    }
    if (raw.indexOf('{{') >= 0) return messages;
    if (raw === '-1') return tail();
    const asMessageId = value => value < 0 ? messages.at(value)?.message_id : value;
    const sliceByRange = function(startValue, endValue){
      const start = asMessageId(startValue);
      const end = asMessageId(endValue);
      if (start === undefined || end === undefined || start > end) return [];
      return messages.filter(function(m){ return m.message_id >= start && m.message_id <= end; });
    };
    const rangeMatch = raw.match(/^(-?\\d+)\\s*-\\s*(-?\\d+)$/);
    if (rangeMatch) {
      return sliceByRange(Number(rangeMatch[1]), Number(rangeMatch[2]));
    }
    // Open-ended ranges such as '0-' or '-5-' run through the newest floor.
    const openEndMatch = raw.match(/^(-?\\d+)\\s*-\\s*$/);
    if (openEndMatch) {
      const lastId = messages.length > 0 ? messages[messages.length - 1].message_id : undefined;
      if (lastId === undefined) return [];
      return sliceByRange(Number(openEndMatch[1]), lastId);
    }
    const num = Number(raw);
    if (!Number.isNaN(num)) {
      if (num < 0) {
        const idx = messages.length + num;
        return idx >= 0 && idx < messages.length ? [messages[idx]] : [];
      }
      const found = messages.find(function(m){ return m.message_id === num; });
      return found ? [found] : [];
    }
    return messages;
  }

  // Floor text/hide/swipe edits and floor creation/deletion live in the host: the true chat is
  // derived from the JSONL story log, never from sandbox memory. This bridge mirrors the
  // worldbook request/response pattern so scripts still get a promise they can await.
  function requestMessageMutation(ops){
    if (!Array.isArray(ops) || ops.length === 0) return Promise.resolve([]);
    // The prose beautifier runs in an isolated (cross-origin) iframe with no host bridge; fail fast
    // instead of leaving the script waiting on the 15s fallback timer.
    if (${Boolean(opts.liteProseMode)}) {
      console.warn('[TavernHelper] 正文美化沙箱不支持楼层写回，请改在卡片脚本中调用。');
      return Promise.resolve(ops.map(function(){ return { ok: false, reason: 'no-host' }; }));
    }
    if (!window.parent || window.parent === window) {
      console.warn('[TavernHelper] 楼层写回不可用：当前 iframe 没有宿主桥接。');
      return Promise.resolve(ops.map(function(){ return { ok: false, reason: 'no-host' }; }));
    }
    return new Promise(function(resolve){
      const reqId = 'msg-' + (++msgReqSeq) + '-' + Date.now();
      // Never reject: a timeout in a decorative iframe must not break the card script.
      const timer = setTimeout(function(){
        PENDING_MSG_REQS.delete(reqId);
        console.warn('[TavernHelper] 楼层写回超时，宿主未响应。');
        resolve(ops.map(function(){ return { ok: false, reason: 'timeout' }; }));
      }, 15000);
      PENDING_MSG_REQS.set(reqId, {
        resolve: function(results){
          clearTimeout(timer);
          PENDING_MSG_REQS.delete(reqId);
          resolve(Array.isArray(results) ? results : []);
        },
      });
      try {
        window.parent.postMessage({ widgetId: WID, type: 'tavern:mutateMessages', requestId: reqId, ops: ops }, '*');
      } catch(e){
        clearTimeout(timer);
        PENDING_MSG_REQS.delete(reqId);
        console.warn('[TavernHelper] 楼层写回不可用：' + String(e));
        resolve(ops.map(function(){ return { ok: false, reason: 'no-host' }; }));
      }
    });
  }

  function setChatMessages(messages, options){
    const ops = [];
    if (Array.isArray(messages)) {
      // Check the entire batch before sending even a greeting selection or a stat write.
      for (const item of messages) {
        if (!item || (!item.data?.stat_data && !Array.isArray(item.swipes_data))) continue;
        requireWritableMessage({ type: 'message', message_id: item.message_id, swipe_id: item.swipe_id });
        if (Array.isArray(item.swipes_data)) {
          const { row, fromHost } = resolveMessage(item.message_id);
          const vars = messageVariables(row, fromHost);
          if (item.swipes_data.some((data, i) => i !== (row.swipe_id ?? 0) && JSON.stringify(data ?? {}) !== JSON.stringify(vars[i] ?? {}))) {
            throw new Error('Only the current swipe can update MVU variables');
          }
        }
      }
      for (let i = 0; i < messages.length; i++){
        const item = messages[i];
        if (!item || typeof item !== 'object') continue;
        const hasVariables = item.data?.stat_data !== undefined || Array.isArray(item.swipes_data);
        if (item.message_id === 0 && typeof item.swipe_id === 'number' && !hasVariables) {
          try {
            window.parent.postMessage({ widgetId: WID, type: 'tavern:selectGreeting', index: item.swipe_id }, '*');
          } catch(e){}
        }
        let data = item.data;
        if (Array.isArray(item.swipes_data)) {
          const { row, fromHost } = resolveMessage(item.message_id);
          const swipe = row.swipe_id ?? 0;
          const before = messageVariables(row, fromHost)[swipe] ?? {};
          const supplied = item.swipes_data[swipe];
          if (supplied && (!data || JSON.stringify(supplied) !== JSON.stringify(before))) data = supplied;
        }
        if (data?.stat_data && typeof data.stat_data === 'object') {
          replaceVariables(data, { type: 'message', message_id: item.message_id, swipe_id: item.swipe_id });
        }
        if (typeof item.message !== 'string' || item.message_id === undefined || item.message_id === null) continue;
        let current;
        let resolvedId;
        try {
          const resolved = resolveMessage(item.message_id);
          const vars = messageVariables(resolved.row, resolved.fromHost)[resolved.row.swipe_id ?? 0] ?? {};
          current = typeof resolved.row.mes === 'string' ? resolved.row.mes : (typeof resolved.row.message === 'string' ? resolved.row.message : String(vars.message ?? ''));
          resolvedId = resolved.fromHost ? resolved.rows.indexOf(resolved.row) : resolved.row.message_id;
        } catch(e){
          continue;
        }
        if (typeof resolvedId !== 'number' || !Number.isInteger(resolvedId) || resolvedId < 0) continue;
        if (item.message !== current) {
          ops.push({ kind: 'edit', message_id: resolvedId, message: item.message });
        }
      }
    }
    if (ops.length === 0) return Promise.resolve();
    return requestMessageMutation(ops).then(function(results){
      warnMutationFailures('setChatMessages', results);
      return undefined;
    });
  }

  function warnMutationFailures(label, results){
    if (!Array.isArray(results)) return;
    for (let i = 0; i < results.length; i++){
      const res = results[i];
      if (res && res.ok === false && res.reason && res.reason !== 'timeout' && res.reason !== 'no-host') {
        console.warn('[TavernHelper] ' + label + ' 未生效：' + res.reason);
      }
    }
  }

  function createChatMessages(messages, options){
    const ops = [];
    if (Array.isArray(messages)) {
      for (const item of messages) {
        if (!item || typeof item !== 'object') continue;
        if (typeof item.message !== 'string') continue;
        const role = item.role === 'user' ? 'user' : item.role === 'assistant' ? 'assistant' : 'system';
        if (role === 'user') STAGED_INPUT = item.message;
        ops.push({ kind: 'create', role: role, message: item.message });
      }
    }
    if (ops.length === 0) return Promise.resolve();
    return requestMessageMutation(ops).then(function(results){
      warnMutationFailures('createChatMessages', results);
      return undefined;
    });
  }

  function deleteChatMessages(ids, options){
    const list = (Array.isArray(ids) ? ids : [ids])
      .map(function(value){
        const num = Number(value);
        if (!Number.isInteger(num)) return NaN;
        if (num < 0) {
          try {
            const resolved = resolveMessage(num);
            return resolved.fromHost ? resolved.rows.indexOf(resolved.row) : resolved.row.message_id;
          } catch(e) {
            return num;
          }
        }
        return num;
      })
      .filter(function(value){ return Number.isInteger(value); });
    if (list.length === 0) return Promise.resolve();
    return requestMessageMutation([{ kind: 'delete', message_ids: list }]).then(function(results){
      warnMutationFailures('deleteChatMessages', results);
      return undefined;
    });
  }

  function rotateChatMessages(){
    console.warn('[TavernHelper] rotateChatMessages 未支持：TavernInAGY 的楼层顺序由 JSONL 故事日志决定。');
    return Promise.resolve();
  }

  function substitudeMacros(text){
    const raw = String(text ?? '');
    const lastMsg = CHAT.length > 0 ? String(CHAT[CHAT.length - 1].message || '') : '';
    return raw.replace(/\\{\\{([^{}]+)\\}\\}/g, function(full, inner){
      const key = String(inner || '').trim();
      const lower = key.toLowerCase();
      if (lower === 'char') return CHAR;
      if (lower === 'user') return USER;
      if (lower === 'lastmessageid') return String(getLastMessageId());
      if (lower === 'currentmessageid') return String(CURRENT_ID);
      if (lower === 'lastmessage' || lower === 'lastcharmessage') return lastMsg;
      if (lower === 'newline') return '\\n';
      const getVarMatch = key.match(/^(?:getvar|getglobalvar|get_message_variable|get_chat_variable)::(.*)$/i);
      if (getVarMatch) {
        const val = getVariable(getVarMatch[1].trim(), '');
        if (val === undefined || val === null) return '';
        return typeof val === 'object' ? JSON.stringify(val) : String(val);
      }
      return full;
    });
  }
  const substituteMacros = substitudeMacros;

  function splitSlashPipeline(raw){
    const segments = [];
    let buf = '';
    let quote = '';
    let piped = false;
    for (let i = 0; i < raw.length; i++){
      const ch = raw[i];
      if (quote) {
        if (ch === '\\\\' && i + 1 < raw.length) {
          buf += ch + raw[++i];
          continue;
        }
        if (ch === quote) quote = '';
        buf += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
        continue;
      }
      if (ch === '|') {
        const isDouble = raw[i + 1] === '|';
        const trimmed = buf.trim();
        if (trimmed) segments.push({ text: trimmed, piped: piped });
        buf = '';
        piped = !isDouble;
        if (isDouble) i++;
        continue;
      }
      buf += ch;
    }
    const tail = buf.trim();
    if (tail) segments.push({ text: tail, piped: piped });
    return segments;
  }
  function parseSlashArgs(rest){
    const named = Object.create(null);
    let idx = 0;
    const len = rest.length;
    while (idx < len) {
      while (idx < len && /\\s/.test(rest[idx])) idx++;
      if (idx >= len) break;
      const m = rest.slice(idx).match(/^([a-zA-Z_][a-zA-Z0-9_-]*)=/);
      if (!m) break;
      const key = m[1].toLowerCase();
      idx += m[0].length;
      let val = '';
      if (idx < len && (rest[idx] === '"' || rest[idx] === "'")) {
        const q = rest[idx++];
        while (idx < len && rest[idx] !== q) {
          if (rest[idx] === '\\\\' && idx + 1 < len) {
            val += rest[idx + 1];
            idx += 2;
          } else {
            val += rest[idx++];
          }
        }
        if (idx < len && rest[idx] === q) idx++;
      } else {
        const start = idx;
        while (idx < len && !/\\s/.test(rest[idx])) idx++;
        val = rest.slice(start, idx);
      }
      named[key] = val;
    }
    while (idx < len && /\\s/.test(rest[idx])) idx++;
    const rawPos = rest.slice(idx).trim();
    const hasPositional = rawPos.length > 0;
    let positional = rawPos;
    if ((positional.startsWith('"') && positional.endsWith('"')) || (positional.startsWith("'") && positional.endsWith("'"))) {
      if (positional.length >= 2) positional = positional.slice(1, -1);
    }
    return { named: named, positional: positional, hasPositional: hasPositional };
  }
  function readWorldbookEntryField(entry, fieldName){
    const f = String(fieldName || 'content').toLowerCase();
    if (f === 'content') return typeof entry.content === 'string' ? entry.content : '';
    if (f === 'comment' || f === 'name') return String(entry.comment ?? entry.name ?? '');
    if (f === 'key' || f === 'keys') return Array.isArray(entry.keys) ? entry.keys.join(', ') : String(entry.keys ?? '');
    if (f === 'keysecondary' || f === 'secondary_keys') return Array.isArray(entry.secondary_keys) ? entry.secondary_keys.join(', ') : '';
    if (f === 'disable' || f === 'disabled') return String(Boolean(entry.disable ?? !entry.enabled));
    if (f === 'enabled') return String(Boolean(entry.enabled ?? !entry.disable));
    if (f === 'constant') return String(Boolean(entry.constant));
    if (f === 'selective') return String(Boolean(entry.selective));
    if (f === 'order') return String(entry.order ?? 100);
    if (f === 'depth') return String(entry.depth ?? 4);
    if (f === 'position') return String(entry.position ?? '');
    if (f === 'uid') return String(entry.uid ?? '');
    const v = entry[fieldName] !== undefined ? entry[fieldName] : entry[f];
    if (v === undefined || v === null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  function writeWorldbookEntryField(entry, fieldName, rawValue){
    const f = String(fieldName || 'content').toLowerCase();
    const s = String(rawValue ?? '');
    const toBool = function(x){
      const low = String(x).trim().toLowerCase();
      return low === 'true' || low === '1' || low === 'yes' || low === 'on';
    };
    if (f === 'content') { entry.content = s; return s; }
    if (f === 'comment' || f === 'name') { entry.comment = s; entry.name = s; return s; }
    if (f === 'key' || f === 'keys') {
      const arr = s ? s.split(',').map(function(k){ return k.trim(); }).filter(Boolean) : [];
      entry.keys = arr;
      if (entry.strategy && typeof entry.strategy === 'object') entry.strategy.keys = arr;
      return arr.join(', ');
    }
    if (f === 'keysecondary' || f === 'secondary_keys') {
      const arr = s ? s.split(',').map(function(k){ return k.trim(); }).filter(Boolean) : [];
      entry.secondary_keys = arr;
      if (entry.strategy && entry.strategy.keys_secondary) entry.strategy.keys_secondary.keys = arr;
      return arr.join(', ');
    }
    if (f === 'disable' || f === 'disabled') {
      const b = toBool(s);
      entry.disable = b;
      entry.enabled = !b;
      return String(b);
    }
    if (f === 'enabled') {
      const b = toBool(s);
      entry.enabled = b;
      entry.disable = !b;
      return String(b);
    }
    if (f === 'constant') {
      const b = toBool(s);
      entry.constant = b;
      entry.selective = !b;
      if (entry.strategy && typeof entry.strategy === 'object') entry.strategy.type = b ? 'constant' : 'selective';
      return String(b);
    }
    if (f === 'selective') {
      const b = toBool(s);
      entry.selective = b;
      return String(b);
    }
    if (f === 'order' || f === 'depth') {
      const num = Number(s);
      if (!Number.isNaN(num)) entry[f] = num;
      return String(entry[f]);
    }
    entry[fieldName] = s;
    return s;
  }

  async function triggerSlash(cmd){
    const raw = String(cmd || '').trim();
    if (!raw) return '';
    const segments = splitSlashPipeline(raw);
    let lastResult = '';
    const forwarded = [];
    let hasSendCommand = false;
    for (let i = 0; i < segments.length; i++){
      const seg = segments[i];
      const part = seg.text.replace(/\\{\\{pipe\\}\\}/gi, lastResult);
      const setVarNamed = part.match(/^\\/setvar\\s+key=([^\\s]+)\\s+([\\s\\S]+)$/i);
      const setVarSimple = !setVarNamed && part.match(/^\\/setvar\\s+([^\\s=]+)\\s+([\\s\\S]+)$/i);
      if (setVarNamed || setVarSimple) {
        const m = setVarNamed || setVarSimple;
        const k = m[1].replace(/^["']|["']$/g, '');
        const vRaw = substitudeMacros(m[2].trim());
        const num = Number(vRaw);
        const val = (vRaw !== '' && !Number.isNaN(num) && /^-?\\d+(?:\\.\\d+)?$/.test(vRaw)) ? num : vRaw;
        insertOrAssignVariables(k, val);
        lastResult = String(val);
        continue;
      }
      const addVarMatch = part.match(/^\\/addvar\\s+(?:key=)?([^\\s]+)\\s+([\\s\\S]+)$/i);
      if (addVarMatch) {
        const k = addVarMatch[1].replace(/^["']|["']$/g, '');
        const delta = Number(substitudeMacros(addVarMatch[2].trim()));
        const prev = Number(getVariable(k, 0)) || 0;
        const nextVal = Number.isNaN(delta) ? prev : prev + delta;
        insertOrAssignVariables(k, nextVal);
        lastResult = String(nextVal);
        continue;
      }
      const getVarMatch = part.match(/^\\/getvar\\s+(?:key=)?([^\\s]+)$/i);
      if (getVarMatch) {
        const k = getVarMatch[1].replace(/^["']|["']$/g, '');
        const val = getVariable(k, '');
        lastResult = val == null ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val));
        continue;
      }
      const echoMatch = part.match(/^\\/echo(?:\\s+([\\s\\S]+))?$/i);
      if (echoMatch) {
        const msgText = substitudeMacros((echoMatch[1] !== undefined ? echoMatch[1].trim() : (seg.piped ? lastResult : '')));
        if (window.toastr && typeof window.toastr.info === 'function') window.toastr.info(msgText);
        lastResult = msgText;
        continue;
      }
      if (/^\\/(?:getcharbook|getchatbook)\\b/i.test(part)) {
        lastResult = resolveWorldbookName('');
        continue;
      }
      const findEntryMatch = part.match(/^\\/findentry(?:\\s+([\\s\\S]*))?$/i);
      if (findEntryMatch) {
        const parsed = parseSlashArgs(substitudeMacros(findEntryMatch[1] || ''));
        const book = resolveWorldbookName(parsed.named.file || parsed.named.book || '');
        const field = (parsed.named.field || 'comment').toLowerCase();
        const fuzzy = String(parsed.named.fuzzy || '').toLowerCase() === 'true';
        const query = (parsed.positional || (seg.piped ? lastResult : '')).trim();
        try {
          const entries = await getWorldbook(book);
          const qLow = query.toLowerCase();
          const hit = entries.find(function(e){
            if (field === 'key' || field === 'keys') {
              const arr = Array.isArray(e.keys) ? e.keys : [];
              return arr.some(function(k){
                const kl = String(k).toLowerCase();
                return fuzzy ? kl.includes(qLow) : kl === qLow;
              });
            }
            const v = readWorldbookEntryField(e, field);
            return fuzzy ? v.toLowerCase().includes(qLow) : v === query || v.toLowerCase() === qLow;
          });
          lastResult = hit ? String(hit.uid) : '';
        } catch {
          lastResult = '';
        }
        continue;
      }
      const getEntryMatch = part.match(/^\\/getentryfield(?:\\s+([\\s\\S]*))?$/i);
      if (getEntryMatch) {
        const parsed = parseSlashArgs(substitudeMacros(getEntryMatch[1] || ''));
        const book = resolveWorldbookName(parsed.named.file || parsed.named.book || '');
        const field = parsed.named.field || 'content';
        const uid = String(parsed.named.uid || parsed.positional || (seg.piped ? lastResult : '')).trim();
        try {
          const entries = await getWorldbook(book);
          const hit = entries.find(function(e){ return String(e.uid) === uid; });
          lastResult = hit ? readWorldbookEntryField(hit, field) : '';
        } catch {
          lastResult = '';
        }
        continue;
      }
      const setEntryMatch = part.match(/^\\/setentryfield(?:\\s+([\\s\\S]*))?$/i);
      if (setEntryMatch) {
        const usedPipeMacro = /\\{\\{pipe\\}\\}/i.test(seg.text);
        const parsed = parseSlashArgs(substitudeMacros(setEntryMatch[1] || ''));
        const book = resolveWorldbookName(parsed.named.file || parsed.named.book || '');
        const field = parsed.named.field || 'content';
        let uid = parsed.named.uid ? String(parsed.named.uid).trim() : '';
        const hasExplicitVal = parsed.named.value !== undefined || parsed.hasPositional;
        let value = parsed.named.value !== undefined ? parsed.named.value : parsed.positional;
        if (!uid && value) {
          const splitUid = value.match(/^([^\\s]+)(?:\\s+([\\s\\S]*))?$/);
          if (splitUid) {
            uid = splitUid[1];
            value = splitUid[2] !== undefined ? splitUid[2] : (seg.piped && !usedPipeMacro ? lastResult : '');
          }
        } else if (!hasExplicitVal && seg.piped && !usedPipeMacro) {
          value = lastResult;
        }
        try {
          const entries = await getWorldbook(book);
          const hit = entries.find(function(e){ return String(e.uid) === uid; });
          if (hit) {
            lastResult = writeWorldbookEntryField(hit, field, value);
            await replaceWorldbook(book, entries);
          } else {
            lastResult = '';
          }
        } catch {
          lastResult = '';
        }
        continue;
      }
      const createEntryMatch = part.match(/^\\/createentry(?:\\s+([\\s\\S]*))?$/i);
      if (createEntryMatch) {
        const parsed = parseSlashArgs(substitudeMacros(createEntryMatch[1] || ''));
        const book = resolveWorldbookName(parsed.named.file || parsed.named.book || '');
        const keyStr = parsed.named.key || parsed.named.keys || '';
        const keysArr = keyStr ? keyStr.split(',').map(function(k){ return k.trim(); }).filter(Boolean) : [];
        const comment = parsed.named.comment || parsed.named.name || keysArr[0] || '';
        const content = parsed.positional || (seg.piped ? lastResult : '');
        try {
          const res = await createWorldbookEntries(book, [{ name: comment, comment: comment, keys: keysArr, content: content }]);
          lastResult = res && res.new_entries && res.new_entries[0] ? String(res.new_entries[0].uid) : '';
        } catch {
          lastResult = '';
        }
        continue;
      }
      const setInputMatch = part.match(/^\\/setinput\\s+([\\s\\S]+)$/i);
      if (setInputMatch) STAGED_INPUT = substitudeMacros(setInputMatch[1].trim());
      if (/^\\/(?:send|sendas)\\b/i.test(part)) {
        hasSendCommand = true;
      } else if (/^\\/trigger\\b/i.test(part) && hasSendCommand) {
        // Our /send already triggers generation; swallow trailing /trigger in the same chain cleanly.
        continue;
      } else if (/^\\/trigger\\b/i.test(part)) {
        // SillyTavern's /trigger sends whatever is currently in the composer. Card scripts almost
        // always reach here right after createChatMessages() or /setinput, so replay that text.
        const staged = String(STAGED_INPUT || '');
        if (!staged.trim()) {
          console.warn('[TavernSlash] /trigger 需要先用 createChatMessages 或 /setinput 提供输入文本。');
          continue;
        }
        const waitForReply = /\\bawait\\s*=\\s*true\\b/i.test(part);
        if (waitForReply) console.warn('[TavernSlash] /trigger await=true 暂无法等待生成结束，已按非等待方式发送。');
        // A preceding /setinput would win the host's first-match dispatch, so fold it into this send.
        for (let f = forwarded.length - 1; f >= 0; f--){
          if (/^\\/setinput\\b/i.test(forwarded[f])) forwarded.splice(f, 1);
        }
        forwarded.push('/send ' + staged);
        STAGED_INPUT = '';
        hasSendCommand = true;
        continue;
      }
      if (part.startsWith('/') && !/^\\/(?:send|sendas|setinput|swipes-go|trigger)\\b/i.test(part)) {
        console.warn('[TavernSlash] Unsupported slash command:', part);
      }
      forwarded.push(part);
    }
    if (forwarded.length > 0) {
      try {
        window.parent.postMessage({ widgetId: WID, type: 'tavern:slash', cmd: forwarded.join(' || ') }, '*');
      } catch(e){}
    }
    return lastResult;
  }
  function parseSandboxRegex(rawPattern){
    if (!rawPattern) return null;
    const trimmed = String(rawPattern).trim();
    if (!trimmed) return null;
    const m = trimmed.match(/^\\/([\\s\\S]+)\\/([gimsuyd]*)$/);
    let pat = m ? m[1] : trimmed;
    let fl = m ? m[2] : 'g';
    for (const mod of ['s', 'i', 'm']){
      const marker = '(?' + mod + ')';
      if (pat.indexOf(marker) !== -1){
        pat = pat.split(marker).join('');
        if (fl.indexOf(mod) === -1) fl += mod;
      }
    }
    try {
      return new RegExp(pat, fl);
    } catch {
      return null;
    }
  }
  const regex_placement = {
    MD_DISPLAY: 0,
    USER_INPUT: 1,
    AI_OUTPUT: 2,
    SLASH_COMMAND: 3,
    WORLD_INFO: 5,
    REASONING: 6,
  };
  function resolveRegexPlacement(placement){
    if (typeof placement === 'number' && !Number.isNaN(placement)) return placement;
    if (typeof placement === 'string') {
      const k = placement.trim().toUpperCase();
      if (Object.prototype.hasOwnProperty.call(regex_placement, k)) return regex_placement[k];
      const num = Number(k);
      if (!Number.isNaN(num)) return num;
    }
    return regex_placement.AI_OUTPUT;
  }
  function formatAsTavernRegexedString(str, placement, viewOrOption, maybeOption){
    let out = String(str ?? '');
    if (!out || !Array.isArray(REGEX_SCRIPTS) || REGEX_SCRIPTS.length === 0) return out;
    const targetPlacement = resolveRegexPlacement(placement);
    const option = (typeof viewOrOption === 'object' && viewOrOption !== null)
      ? viewOrOption
      : (typeof maybeOption === 'object' && maybeOption !== null ? maybeOption : {});
    const isPrompt = typeof viewOrOption === 'string'
      ? viewOrOption.trim().toLowerCase() === 'prompt'
      : Boolean(option.is_prompt);
    const depth = typeof option.depth === 'number' ? option.depth : 0;
    for (let i = 0; i < REGEX_SCRIPTS.length; i++){
      const sc = REGEX_SCRIPTS[i];
      if (!sc || sc.disabled || !sc.findRegex) continue;
      if (Array.isArray(sc.placement) && sc.placement.length > 0 && sc.placement.indexOf(targetPlacement) === -1) continue;
      if (!isPrompt && sc.promptOnly && !sc.markdownOnly) continue;
      if (isPrompt && sc.markdownOnly && !sc.promptOnly) continue;
      if (typeof sc.minDepth === 'number' && depth < sc.minDepth) continue;
      if (typeof sc.maxDepth === 'number' && depth > sc.maxDepth) continue;
      const re = parseSandboxRegex(sc.findRegex);
      if (!re) continue;
      const rawReplace = String(sc.replaceString ?? '');
      const trims = Array.isArray(sc.trimStrings) ? sc.trimStrings : [];
      try {
        out = out.replace(re, function(){
          const args = Array.prototype.slice.call(arguments);
          let matched = String(args[0] ?? '');
          for (let t = 0; t < trims.length; t++){
            if (trims[t]) matched = matched.split(trims[t]).join('');
          }
          let rep = rawReplace.split('{{match}}').join(matched);
          rep = rep.replace(/\\$(\\d+)/g, function(full, gIdx){
            const idx = Number(gIdx);
            if (idx === 0) return matched;
            const val = args[idx];
            return typeof val === 'string' ? val : '';
          });
          return substitudeMacros(rep);
        });
      } catch(e){
        reportScriptError('formatAsTavernRegexedString', e);
      }
    }
    return out;
  }

  function resolveWorldbookName(name){
    const target = String(name || '').trim();
    if (target) return target;
    if (CHAR_WORLDBOOK_NAME) return CHAR_WORLDBOOK_NAME;
    return WORLDBOOK_NAMES.length > 0 ? WORLDBOOK_NAMES[0] : '';
  }
  function normalizeWorldbookEntryInput(raw, fallbackUid){
    const obj = (raw && typeof raw === 'object') ? cloneDeep(raw) : {};
    const uid = obj.uid !== undefined && obj.uid !== null && String(obj.uid) !== '' ? obj.uid : String(fallbackUid);
    const name = typeof obj.name === 'string' ? obj.name : (typeof obj.comment === 'string' ? obj.comment : '');
    const comment = typeof obj.comment === 'string' ? obj.comment : name;
    const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : (typeof obj.disable === 'boolean' ? !obj.disable : true);
    const stratKeys = obj.strategy && Array.isArray(obj.strategy.keys) ? obj.strategy.keys : null;
    const keys = Array.isArray(obj.keys) ? obj.keys.map(String) : (stratKeys ? stratKeys.map(String) : []);
    const stratSec = obj.strategy && obj.strategy.keys_secondary && Array.isArray(obj.strategy.keys_secondary.keys) ? obj.strategy.keys_secondary.keys : null;
    const secondaryKeys = Array.isArray(obj.secondary_keys) ? obj.secondary_keys.map(String) : (stratSec ? stratSec.map(String) : []);
    const constant = typeof obj.constant === 'boolean' ? obj.constant : (obj.strategy && obj.strategy.type === 'constant');
    return Object.assign({}, obj, {
      uid: uid,
      name: name,
      comment: comment,
      enabled: enabled,
      disable: !enabled,
      content: typeof obj.content === 'string' ? obj.content : '',
      keys: keys,
      secondary_keys: secondaryKeys,
      constant: Boolean(constant),
      selective: obj.selective !== undefined ? Boolean(obj.selective) : !constant,
      order: typeof obj.order === 'number' ? obj.order : 100,
      strategy: Object.assign({ type: constant ? 'constant' : 'selective', keys: keys, keys_secondary: { logic: 'and_any', keys: secondaryKeys } }, obj.strategy || {}),
    });
  }
  function getWorldbookNames(){
    return WORLDBOOK_NAMES.slice();
  }
  function getCharWorldbookNames(){
    const primary = CHAR_WORLDBOOK_NAME || null;
    const additional = WORLDBOOK_NAMES.filter(function(n){ return n !== primary; });
    return { primary: primary, additional: additional };
  }
  function getCharLorebooks(){
    return getCharWorldbookNames();
  }
  function getLorebookSettings(){
    return {
      selected_global_lorebooks: WORLDBOOK_NAMES.slice(),
      scan_depth: 4,
      context_percentage: 25,
      budget_cap: 0,
      min_activations: 0,
      max_depth: 0,
      max_recursion_steps: 2,
      insertion_strategy: 'character_first',
      include_names: true,
      recursive: true,
      case_sensitive: false,
      match_whole_words: false,
      use_group_scoring: false,
      overflow_alert: false,
    };
  }
  function getTavernHelperVersion(){
    return '4.12.2';
  }
  function getTavernVersion(){
    return '1.12.14';
  }
  function getWorldbook(name){
    const target = resolveWorldbookName(name);
    if (!target) return Promise.reject(new Error('Worldbook name is empty'));
    if (WORLDBOOK_CACHE.has(target)) {
      return Promise.resolve(cloneDeep(WORLDBOOK_CACHE.get(target)));
    }
    if (!window.parent || window.parent === window) {
      return Promise.reject(new Error('Worldbook host bridge unavailable: ' + target));
    }
    return new Promise(function(resolve, reject){
      const reqId = 'wb-' + (++wbReqSeq) + '-' + Date.now();
      const timer = setTimeout(function(){
        PENDING_WB_REQS.delete(reqId);
        reject(new Error('Timed out loading worldbook: ' + target));
      }, 12000);
      PENDING_WB_REQS.set(reqId, {
        bookName: target,
        resolve: function(entries, found){
          clearTimeout(timer);
          if (found && Array.isArray(entries)) {
            WORLDBOOK_CACHE.set(target, cloneDeep(entries));
            resolve(cloneDeep(entries));
          } else {
            reject(new Error('Worldbook not found: ' + target));
          }
        },
      });
      try {
        window.parent.postMessage({
          widgetId: WID,
          type: 'tavern:worldbookGet',
          requestId: reqId,
          bookName: target,
        }, '*');
      } catch(e){
        clearTimeout(timer);
        PENDING_WB_REQS.delete(reqId);
        reject(e);
      }
    });
  }
  function replaceWorldbook(name, entries, options){
    const target = resolveWorldbookName(name);
    if (!target) return Promise.reject(new Error('Worldbook name is required'));
    if (!Array.isArray(entries)) {
      return Promise.reject(new Error('replaceWorldbook requires an array of entries'));
    }
    if (!WORLDBOOK_CACHE.has(target)) {
      return Promise.reject(new Error('Worldbook must be loaded via getWorldbook() before replacing: ' + target));
    }
    const prevEntries = WORLDBOOK_CACHE.get(target);
    const allowEmpty = Boolean(options && options.allowEmpty === true);
    if (entries.length === 0 && Array.isArray(prevEntries) && prevEntries.length > 0 && !allowEmpty) {
      return Promise.reject(new Error('Refusing to empty non-empty worldbook "' + target + '" without { allowEmpty: true }'));
    }
    const prevNormalized = Array.isArray(prevEntries)
      ? prevEntries.map(function(e, idx){
          return normalizeWorldbookEntryInput(e, 'wb-prev-' + idx);
        })
      : null;
    const normalized = entries.map(function(e, idx){
      return normalizeWorldbookEntryInput(e, 'wb-' + Date.now() + '-' + idx);
    });
    if (prevNormalized && canonicalJson(prevNormalized) === canonicalJson(normalized)) {
      return Promise.resolve(cloneDeep(normalized));
    }
    WORLDBOOK_CACHE.set(target, cloneDeep(normalized));
    try {
      window.parent.postMessage({
        widgetId: WID,
        type: 'tavern:worldbookReplace',
        bookName: target,
        entries: normalized,
        allowEmpty: allowEmpty,
      }, '*');
    } catch(e){}
    return Promise.resolve(cloneDeep(normalized));
  }
  async function updateWorldbookWith(name, updater){
    const target = resolveWorldbookName(name);
    const current = await getWorldbook(target);
    if (typeof updater !== 'function') return current;
    const next = await updater(current);
    const finalEntries = Array.isArray(next) ? next : current;
    return replaceWorldbook(target, finalEntries);
  }
  async function createWorldbookEntries(name, newEntries){
    const target = resolveWorldbookName(name);
    const current = await getWorldbook(target);
    const added = (Array.isArray(newEntries) ? newEntries : []).map(function(e, idx){
      return normalizeWorldbookEntryInput(e, 'wb-' + Date.now() + '-' + idx + '-' + Math.random().toString(36).slice(2, 6));
    });
    const next = current.concat(added);
    const saved = await replaceWorldbook(target, next);
    return { worldbook: saved, new_entries: cloneDeep(added) };
  }
  async function deleteWorldbookEntries(name, predicateOrUids){
    const target = resolveWorldbookName(name);
    const current = await getWorldbook(target);
    const isFn = typeof predicateOrUids === 'function';
    const uidSet = !isFn && Array.isArray(predicateOrUids) ? new Set(predicateOrUids.map(String)) : null;
    const kept = [];
    const deleted = [];
    for (let i = 0; i < current.length; i++){
      const entry = current[i];
      const shouldDelete = isFn ? Boolean(predicateOrUids(entry)) : (uidSet ? uidSet.has(String(entry.uid)) : false);
      if (shouldDelete) deleted.push(entry);
      else kept.push(entry);
    }
    const saved = await replaceWorldbook(target, kept, { allowEmpty: deleted.length > 0 });
    return { worldbook: saved, deleted_entries: cloneDeep(deleted) };
  }

  window.__TAVERN_SCRIPT_REGISTRY__ = new Map();
  function getScriptId(){ return String(window.__TAVERN_CURRENT_SCRIPT_ID__ || WID); }
  function buttonEvent(id, name){ return 'script_button::' + id + '::' + String(name || ''); }
  function scriptButtons(id){ return cloneDeep(window.__TAVERN_SCRIPT_REGISTRY__.get(id)?.buttons || []); }
  function setButtons(id, buttons, append){
    if (!Array.isArray(buttons)) return;
    const registry = window.__TAVERN_SCRIPT_REGISTRY__;
    const script = registry.get(id) || { id, name: getScriptName(), buttons: [] };
    const next = append ? script.buttons.slice() : [];
    for (const button of buttons) {
      if (button && typeof button.name === 'string' && button.name && (!append || !next.some(b => b.name === button.name))) {
        next.push({ name: button.name, visible: button.visible !== false });
      }
    }
    if (JSON.stringify(script.buttons) === JSON.stringify(next)) return;
    script.buttons = next;
    registry.set(id, script);
    window.parent.postMessage({ widgetId: WID, type: 'tavern:scriptButtonsSync', scriptId: id, buttons: next }, '*');
  }
  window.__tavernGetButtonEvent = buttonEvent;
  window.__tavernGetScriptButtons = scriptButtons;
  window.__tavernReplaceScriptButtons = (id, buttons) => setButtons(id, buttons, false);
  window.__tavernAppendInexistentScriptButtons = (id, buttons) => setButtons(id, buttons, true);
  const getButtonEvent = name => buttonEvent(getScriptId(), name);
  const getScriptButtons = () => scriptButtons(getScriptId());
  const replaceScriptButtons = buttons => setButtons(getScriptId(), buttons, false);
  const appendInexistentScriptButtons = buttons => setButtons(getScriptId(), buttons, true);
  function getScriptName(){ return String(window.__TAVERN_CURRENT_SCRIPT__ || 'tavern-helper'); }
  function getIframeName(){ return WID; }
  function getCurrentCharacterName(){ return CHAR; }
  function getCharData(){
    return {
      name: CHAR,
      avatar: CHAR_DATA.avatar || CHAR + '.png',
      description: CHAR_DATA.description || '',
      personality: CHAR_DATA.personality || '',
      scenario: CHAR_DATA.scenario || '',
      first_mes: CHAR_DATA.first_mes || '',
      tags: Array.isArray(CHAR_DATA.tags) ? CHAR_DATA.tags.slice() : [],
      data: {
        name: CHAR,
        description: CHAR_DATA.description || '',
        personality: CHAR_DATA.personality || '',
        scenario: CHAR_DATA.scenario || '',
        first_mes: CHAR_DATA.first_mes || '',
        tags: Array.isArray(CHAR_DATA.tags) ? CHAR_DATA.tags.slice() : [],
        extensions: { ...cloneDeep(EXT), world: EXT.world || CHAR_WORLDBOOK_NAME || '' },
      },
    };
  }

  // ---- Script-driven completion (TavernHelper.generate / generateRaw) ----
  // TavernInAGY has no default backend completion channel, so both functions require the card to
  // supply an OpenAI-compatible endpoint via custom_api (opt-in: 设置 → 允许外部模型 API 转发).
  function pickFirstString(){
    for (let i = 0; i < arguments.length; i++){
      const value = arguments[i];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  }
  function resolveCustomApi(customApi, params){
    const src = (customApi && typeof customApi === 'object') ? customApi : {};
    const raw = (params && typeof params === 'object') ? params : {};
    return {
      custom_url: pickFirstString(src.apiurl, src.api_url, src.url, src.custom_url, raw.custom_url, raw.reverse_proxy),
      proxy_password: pickFirstString(src.key, src.apiKey, src.api_key, src.password, src.proxy_password, raw.proxy_password),
      model: pickFirstString(src.model, raw.model),
    };
  }
  function generationHistory(maxHistory){
    let rows = [];
    try { rows = getChatMessages('0-{{lastMessageId}}'); } catch(e){ rows = []; }
    const limit = typeof maxHistory === 'number' && maxHistory >= 0 ? Math.floor(maxHistory) : rows.length;
    const selected = limit >= rows.length ? rows : rows.slice(rows.length - limit);
    const out = [];
    for (let i = 0; i < selected.length; i++){
      const row = selected[i];
      const content = typeof row.message === 'string' ? row.message : '';
      if (!content) continue;
      out.push({ role: row.role === 'user' ? 'user' : row.role === 'system' ? 'system' : 'assistant', content: content });
    }
    return out;
  }
  function buildGenerationMessages(params){
    const ordered = Array.isArray(params.ordered_prompts) ? params.ordered_prompts : null;
    const out = [];
    const push = function(role, content){
      const text = substitudeMacros(String(content == null ? '' : content));
      if (!text) return;
      out.push({ role: role === 'user' || role === 'assistant' ? role : 'system', content: text });
    };
    if (!ordered || ordered.length === 0){
      if (typeof params.user_input === 'string' && params.user_input.trim()) {
        push('user', params.user_input);
      } else {
        const history = generationHistory(params.max_chat_history);
        for (let i = 0; i < history.length; i++) out.push(history[i]);
      }
      return out;
    }
    for (let i = 0; i < ordered.length; i++){
      const item = ordered[i];
      if (typeof item === 'string'){
        const key = item.trim().toLowerCase();
        if (key === 'chat_history') {
          const history = generationHistory(params.max_chat_history);
          for (let h = 0; h < history.length; h++) out.push(history[h]);
        } else if (key === 'user_input') {
          push('user', params.user_input);
        } else if (key === 'char_description') {
          push('system', CHAR_DATA.description);
        } else if (key === 'char_personality') {
          push('system', CHAR_DATA.personality);
        } else if (key === 'scenario') {
          push('system', CHAR_DATA.scenario);
        } else if (key === 'world_info_before' || key === 'world_info_after' || key === 'persona_description' || key === 'dialogue_examples') {
          // Not assembled here: TavernInAGY injects world info through its own prompt pipeline.
        } else {
          console.warn('[TavernHelper] generate: 未支持的 ordered_prompts 标识 ' + item);
        }
        continue;
      }
      if (item && typeof item === 'object' && typeof item.content === 'string') push(item.role, item.content);
    }
    return out;
  }
  async function runScriptGeneration(params, isRaw){
    const request = (params && typeof params === 'object') ? params : {};
    const generationId = pickFirstString(request.generation_id) || ('gen-' + Date.now());
    const api = resolveCustomApi(request.custom_api, request);
    const label = isRaw ? 'generateRaw' : 'generate';
    if (!api.custom_url) {
      const reason = label + ' 需要卡片在 custom_api.apiurl 中填写外部模型地址；TavernInAGY 不提供默认补全通道。';
      console.warn('[TavernHelper] ' + reason);
      throw new Error(reason);
    }
    const messages = buildGenerationMessages(request);
    const injects = (!isRaw && Array.isArray(request.injects)) ? request.injects : [];
    for (let i = 0; i < injects.length; i++){
      const injection = injects[i];
      if (!injection || typeof injection.content !== 'string' || !injection.content.trim()) continue;
      const depth = typeof injection.depth === 'number' && injection.depth >= 0 ? Math.floor(injection.depth) : 0;
      const index = Math.max(0, messages.length - depth);
      messages.splice(index, 0, {
        role: injection.role === 'user' || injection.role === 'assistant' ? injection.role : 'system',
        content: substitudeMacros(injection.content),
      });
    }
    if (messages.length === 0) throw new Error(label + ' 没有可发送的消息');
    try { await emitPairAndWait(iframe_events.GENERATION_STARTED, null, generationId); } catch(e){}
    let text = '';
    let failure = '';
    try {
      const payload = { messages: messages, model: api.model || '', stream: false, custom_url: api.custom_url };
      if (api.proxy_password) payload.proxy_password = api.proxy_password;
      const response = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      let body = null;
      try { body = await response.json(); } catch(e){ body = null; }
      if (!response.ok) {
        failure = (body && body.error && body.error.message) || ('HTTP ' + response.status);
      } else {
        const choice = body && Array.isArray(body.choices) ? body.choices[0] : null;
        let content = choice ? (choice.message ? choice.message.content : choice.text) : (body ? body.text : '');
        if (Array.isArray(content)) content = content.map(function(part){ return part && typeof part.text === 'string' ? part.text : ''; }).join('');
        text = typeof content === 'string' ? content : '';
      }
    } catch(e){
      failure = String(e && e.message ? e.message : e);
    }
    if (request.should_stream) {
      try { await emitPairAndWait(iframe_events.STREAM_TOKEN_RECEIVED_FULLY, null, text, generationId); } catch(e){}
    }
    try { await emitPairAndWait(iframe_events.GENERATION_ENDED, null, text, generationId); } catch(e){}
    if (failure) {
      console.warn('[TavernHelper] ' + label + ' 失败：' + failure);
      throw new Error(failure);
    }
    return text;
  }
  function generate(params){ return runScriptGeneration(params, false); }
  function generateRaw(params){ return runScriptGeneration(params, true); }

  const TavernHelper = {
    getVariables,
    getAllVariables,
    getVariable,
    replaceVariables,
    insertVariables,
    insertOrAssignVariables,
    deleteVariable,
    updateVariablesWith,
    getChatMessages,
    setChatMessages,
    createChatMessages,
    deleteChatMessages,
    rotateChatMessages,
    getCurrentMessageId,
    getLastMessageId,
    initializeGlobal,
    waitGlobalInitialized,
    triggerSlash,
    substitudeMacros,
    substituteMacros,
    eventOn,
    eventOnButton,
    eventOnce,
    eventEmit,
    eventEmitAndWait,
    eventMakeLast,
    eventMakeFirst,
    eventRemoveListener,
    eventClearEvent,
    eventClearListener,
    eventClearAll,
    injectPrompts,
    uninjectPrompts,
    generate,
    generateRaw,
    formatAsTavernRegexedString,
    getWorldbookNames,
    getCharWorldbookNames,
    getCharLorebooks,
    getLorebookSettings,
    getTavernHelperVersion,
    getTavernVersion,
    getWorldbook,
    replaceWorldbook,
    updateWorldbookWith,
    createWorldbookEntries,
    deleteWorldbookEntries,
    getLorebookEntries: getWorldbook,
    setLorebookEntries: replaceWorldbook,
    createLorebookEntries: createWorldbookEntries,
    deleteLorebookEntries: deleteWorldbookEntries,
    registerVariableSchema: registerVariableSchemaUiOnly,
    getScriptId,
    getScriptName,
    getButtonEvent,
    getScriptButtons,
    replaceScriptButtons,
    appendInexistentScriptButtons,
    getIframeName,
    getCurrentCharacterName,
    getCharData,
  };
  function buildChatMetadataSnapshot(){
    return { variables: getVariables({ type: 'chat' }) };
  }
  const eventTypes = ${safeJsonForInlineScript(ST_EVENT_TYPES)};
  const eventSource = { on: eventOn, once: eventOnce, makeFirst: eventMakeFirst, makeLast: eventMakeLast, off: eventRemoveListener, removeListener: eventRemoveListener, emit: eventEmit, emitAndWait: eventEmitAndWait };
  const getRequestHeaders = () => ({ 'Content-Type': 'application/json' });
  const fallbackSettings = { regexBinding: {}, variables: { global: {} } };
  const SillyTavern = {
    get extensionSettings(){ return window.parent === window ? fallbackSettings : parentContext()?.extensionSettings ?? fallbackSettings; },
    saveSettingsDebounced: () => parentContext()?.saveSettingsDebounced?.(),
    name1: USER,
    name2: CHAR,
    characterId: 0,
    groupId: null,
    get chatId(){ return chatId; },
    onlineStatus: 'connected',
    isSendPress: false,
    getCurrentChatId: () => chatId,
    get characters(){ return [getCharData()]; },
    get chat(){ return contextChat(); },
    get chatMetadata(){ return buildChatMetadataSnapshot(); },
    getContext: function(){
      const host = parentContext();
      return {
        ...(host && { loadWorldInfo: host.loadWorldInfo, saveWorldInfo: host.saveWorldInfo, reloadWorldInfoEditor: host.reloadWorldInfoEditor,
          chatCompletionSettings: host.chatCompletionSettings, getTokenCountAsync: host.getTokenCountAsync,
          ToolManager: host.ToolManager, registerFunctionTool: host.registerFunctionTool,
          unregisterFunctionTool: host.unregisterFunctionTool, canPerformToolCalls: host.canPerformToolCalls }),
        name1: USER,
        name2: CHAR,
        characterId: 0,
        groupId: null,
        chatId,
        onlineStatus: 'connected',
        isSendPress: false,
        getCurrentChatId: () => chatId,
        eventSource, eventTypes, getRequestHeaders,
        extensionSettings: SillyTavern.extensionSettings,
        saveSettingsDebounced: SillyTavern.saveSettingsDebounced,
        characters: [getCharData()],
        chat: contextChat(),
        chatMetadata: buildChatMetadataSnapshot(),
      };
    },
  };

  const REGISTERED_SCHEMAS = [];
  function runRegisteredSchemas(inputStat, emitUpdateIfChanged){
    if (REGISTERED_SCHEMAS.length === 0 || !inputStat || typeof inputStat !== 'object') return inputStat;
    let current = cloneDeep(inputStat);
    const beforeJson = canonicalJson(current);
    for (let i = 0; i < REGISTERED_SCHEMAS.length; i++){
      const schema = REGISTERED_SCHEMAS[i];
      if (!schema || typeof schema.safeParse !== 'function') continue;
      try {
        const res = schema.safeParse(current);
        if (res && res.success && res.data && typeof res.data === 'object') {
          current = res.data;
        }
      } catch(e){
        console.error('[MVU Zod schema]', e);
      }
    }
    const afterJson = canonicalJson(current);
    if (afterJson !== beforeJson) {
      STAT = cloneDeep(current);
      syncFloorVariables();
      if (emitUpdateIfChanged) {
        LAST_PUSHED_STAT_JSON = afterJson;
        try {
          window.parent.postMessage({ widgetId: WID, type: 'tavern:updateStat', statData: STAT, scope: statWriteScope() }, '*');
        } catch(e){}
      }
    }
    return current;
  }

  const MVU_EVENTS = {
    BEFORE_MESSAGE_UPDATE: 'mag_before_message_update',
    COMMAND_PARSED: 'mag_command_parsed',
    VARIABLE_INITIALIZED: 'mag_variable_initialized',
    VARIABLE_UPDATE_STARTED: 'mag_variable_update_started',
    SINGLE_VARIABLE_UPDATED: 'mag_variable_updated',
    VARIABLE_UPDATE_ENDED: 'mag_variable_update_ended',
    MESSAGE_RECEIVED: eventTypes.MESSAGE_RECEIVED,
    MESSAGE_SENT: eventTypes.MESSAGE_SENT,
  };

  const MVU_ALIASES = new Map([
    [MVU_EVENTS.BEFORE_MESSAGE_UPDATE, ['mvu_before_message_update']],
    [MVU_EVENTS.COMMAND_PARSED, ['mvu_command_parsed']],
    [MVU_EVENTS.VARIABLE_INITIALIZED, ['mag_variable_initiailized', 'mvu_variable_initialized']],
    [MVU_EVENTS.VARIABLE_UPDATE_STARTED, ['mvu_variable_update_started']],
    [MVU_EVENTS.SINGLE_VARIABLE_UPDATED, ['mvu_single_variable_updated']],
    [MVU_EVENTS.VARIABLE_UPDATE_ENDED, ['mvu_variable_update_ended']],
    // Backward-compatible aliases for scripts written against pre-v0.8.6 uppercase/legacy event names
    [eventTypes.CHAT_CHANGED, ['chat_changed', 'CHAT_CHANGED']],
    [eventTypes.MESSAGE_RECEIVED, ['MESSAGE_RECEIVED']],
    [eventTypes.MESSAGE_SENT, ['MESSAGE_SENT']],
    [eventTypes.MESSAGE_UPDATED, ['MESSAGE_UPDATED']],
    [eventTypes.MESSAGE_EDITED, ['MESSAGE_EDITED']],
    [eventTypes.MESSAGE_SWIPED, ['MESSAGE_SWIPED']],
    [eventTypes.MESSAGE_DELETED, ['MESSAGE_DELETED']],
    [eventTypes.GENERATION_STARTED, ['GENERATION_STARTED']],
    [eventTypes.GENERATION_ENDED, ['GENERATION_ENDED']],
    [eventTypes.GENERATION_STOPPED, ['GENERATION_STOPPED']],
    [eventTypes.USER_MESSAGE_RENDERED, ['USER_MESSAGE_RENDERED']],
    [eventTypes.CHARACTER_MESSAGE_RENDERED, ['CHARACTER_MESSAGE_RENDERED']],
  ]);

  function makeMvuSnapshot(statObj){
    const s = cloneDeep(statObj || {});
    return {
      stat_data: s,
      display_data: cloneDeep(s),
      delta_data: {},
      initialized_lorebooks: {},
    };
  }

  function emitMvuEvent(evtName, detailObj){
    const extra = Array.prototype.slice.call(arguments, 1);
    const trackMvu = isMvuUpdateEndedEvent(evtName);
    if (trackMvu) mvuUpdateEndedDepth += 1;
    let pending = [];
    try {
      pending = emitLocalTracked(evtName, extra);
      try {
        if (typeof document !== 'undefined' && typeof CustomEvent !== 'undefined') {
          document.dispatchEvent(new CustomEvent(evtName, { detail: detailObj }));
        }
      } catch(e){}
    } finally {
      if (trackMvu) {
        const release = () => { mvuUpdateEndedDepth = Math.max(0, mvuUpdateEndedDepth - 1); };
        if (pending.length > 0) Promise.allSettled(pending).then(release);
        else release();
      }
    }
  }

  let mvuInitEmitted = false;
  function registerMvuSchema(schemaOrFactory){
    let schema = schemaOrFactory;
    if (typeof schemaOrFactory === 'function') {
      try { schema = schemaOrFactory(); } catch(e){ console.error('[MVU Zod schema factory]', e); return false; }
    }
    if (!schema || typeof schema.safeParse !== 'function') return false;
    REGISTERED_SCHEMAS.push(schema);
    try {
      window.parent.postMessage({ widgetId: WID, type: 'tavern:schemaRegistered', count: REGISTERED_SCHEMAS.length }, '*');
    } catch(e){}
    if (STAT && Object.keys(STAT).length > 0) {
      runRegisteredSchemas(STAT, true);
      if (!mvuInitEmitted) {
        mvuInitEmitted = true;
        emitMvuEvent(MVU_EVENTS.VARIABLE_INITIALIZED, makeMvuSnapshot(STAT), CURRENT_ID);
      }
    }
    return true;
  }

  // SillyTavern's registerVariableSchema(schema, {type}) only feeds the variable-manager
  // panel's JSON editor; it never takes part in runtime variable updates. Forwarding it to
  // registerMvuSchema used to push a { stat_data: ... }-shaped schema into REGISTERED_SCHEMAS,
  // where a successful safeParse would replace STAT with a zod-stripped clone. Keep it an
  // explicit no-op instead (registerMvuSchema remains the only runtime schema entry point).
  function registerVariableSchemaUiOnly(schema, option){
    try {
      console.debug('[TavernInAGY] registerVariableSchema is UI-only in SillyTavern; ignored at runtime.',
        option && typeof option === 'object' && option.type ? '(type=' + option.type + ')' : '');
    } catch(e){}
    return true;
  }

  const Mvu = {
    events: MVU_EVENTS,
    z: window.z,
    async reloadInitVar(draft){
      if (!draft || typeof draft !== 'object' || typeof window.parent.__TAVERN_RELOAD_DEFAULTS__ !== 'function') return false;
      const books = await Promise.all(getWorldbookNames().map(async name => ({ name, entries: await getWorldbook(name) })));
      const { initialized, stat } = window.parent.__TAVERN_RELOAD_DEFAULTS__(books, USER, CHAR, draft.stat_data || {});
      if (!initialized.length) return false;
      draft.stat_data = cloneDeep(stat);
      draft.initialized_lorebooks ??= {};
      for (const name of initialized) {
        if (!reservedKey(name) && !Object.hasOwn(draft.initialized_lorebooks, name)) draft.initialized_lorebooks[name] = [];
      }
      return true;
    },
    registerMvuSchema: registerMvuSchema,
    getMvuData: function(option){
      if (option && typeof option === 'object' && (option.type === 'message' || typeof option.message_id === 'number' || typeof option.message_id === 'string')) {
        const vars = getVariables(Object.assign({}, option, { type: 'message' }));
        return Object.assign(makeMvuSnapshot(vars.stat_data), vars);
      }
      return makeMvuSnapshot(STAT);
    },
    replaceMvuData: function(next, option){
      requireWritableMessage(option);
      const prevSnap = makeMvuSnapshot(STAT);
      const unwrapped = (next && typeof next === 'object' && next.stat_data && typeof next.stat_data === 'object') ? next.stat_data : next;
      const derived = runRegisteredSchemas(unwrapped || {}, false);
      saveMessageExtras(option, next);
      pushStatUpdate(derived, prevSnap, option);
      return makeMvuSnapshot(STAT);
    },
    setMvuVariable: function(mvuData, path, value){
      const target = (mvuData && typeof mvuData === 'object' && mvuData.stat_data) ? mvuData.stat_data : mvuData;
      if (target && typeof target === 'object') {
        const previous = getByPath(target, path);
        setByPath(target, path, value);
        if (previous !== value) emitMvuEvent(MVU_EVENTS.SINGLE_VARIABLE_UPDATED, target, path, previous, value);
      }
      return mvuData;
    },
    getRecordFromMvuData: function(mvuData, path){
      const target = (mvuData && typeof mvuData === 'object' && mvuData.stat_data) ? mvuData.stat_data : mvuData;
      return getByPath(target, path);
    },
  };

  function getSharedGlobalHost(){
    try {
      if (window.parent && window.parent !== window && window.parent.document) return window.parent;
    } catch {}
    return window;
  }
  const sharedGlobalHost = getSharedGlobalHost();
  if (${Boolean(!opts.liteProseMode && !opts.helperRuntime && rawHtml.includes('DSHStatus435'))} && sharedGlobalHost !== window) {
    // The Daliang status page opens in a second iframe and looks for the pack API
    // on its launcher. The pack helper publishes it on the app document.
    const baseGallery = Object.freeze({ gallery: base => base });
    Object.defineProperty(window, 'DSHLocalPacks', {
      configurable: true,
      get: () => sharedGlobalHost.DSHLocalPacks || baseGallery
    });
  }
  const sharedGlobals = sharedGlobalHost.__TAVERN_SHARED_GLOBALS__ || (sharedGlobalHost.__TAVERN_SHARED_GLOBALS__ = new Map());
  const sharedPendingGlobals = sharedGlobalHost.__TAVERN_PENDING_GLOBALS__ || (sharedGlobalHost.__TAVERN_PENDING_GLOBALS__ = new Map());
  const ownPublishedGlobals = new Set();

  function waitGlobalInitialized(name){
    if (name in window) return Promise.resolve(window[name]);
    if (sharedGlobals.has(name)) {
      const val = sharedGlobals.get(name);
      try { window[name] = val; } catch {}
      return Promise.resolve(val);
    }
    if (sharedGlobalHost !== window && name in sharedGlobalHost) {
      const val = sharedGlobalHost[name];
      try { window[name] = val; } catch {}
      return Promise.resolve(val);
    }
    if (!sharedPendingGlobals.has(name)) {
      let resolve;
      const promise = new Promise(function(done){ resolve = done; });
      sharedPendingGlobals.set(name, { promise, resolve });
    }
    return sharedPendingGlobals.get(name).promise.then(function(val){
      try { window[name] = val; } catch {}
      return val;
    });
  }

  function initializeGlobal(name, value){
    window[name] = value;
    sharedGlobals.set(name, value);
    if (sharedGlobalHost !== window) {
      try {
        sharedGlobalHost[name] = value;
        ownPublishedGlobals.add(name);
      } catch {}
    }
    const waiting = sharedPendingGlobals.get(name);
    if (waiting) {
      sharedPendingGlobals.delete(name);
      waiting.resolve(value);
    }
  }
  window.addEventListener('pagehide', function(){
    for (const name of ownPublishedGlobals) {
      try {
        if (sharedGlobals.get(name) === window[name]) sharedGlobals.delete(name);
        if (sharedGlobalHost[name] === window[name]) delete sharedGlobalHost[name];
      } catch {}
    }
    ownPublishedGlobals.clear();
  }, { once: true });

  function errorCatched(fn){
    if (typeof fn !== 'function') return fn;
    return function(){
      try {
        const res = fn.apply(this, arguments);
        if (res && typeof res.catch === 'function') {
          return res.catch(function(err){ console.error('[Sandbox errorCatched]', err); });
        }
        return res;
      } catch (err) {
        console.error('[Sandbox errorCatched]', err);
      }
    };
  }

  // Lightweight jQuery-compatible shim for SillyTavern status bars & cards (cross-iframe safe)
  function createJQueryShim(){
    function isDomNode(v){
      return Boolean(v && typeof v === 'object' && (v.nodeType === 1 || v.nodeType === 9 || v.nodeType === 11));
    }
    function isWindowLike(v){
      return Boolean(v && typeof v === 'object' && v.window === v);
    }
    function ownerDocOf(node){
      if (!node) return document;
      if (node.nodeType === 9) return node;
      if (node.ownerDocument) return node.ownerDocument;
      if (node.document && node.document.nodeType === 9) return node.document;
      return document;
    }
    function toEls(sel, root){
      if (!sel) return [];
      if (sel._isJq) return sel._els.slice();
      if (isDomNode(sel) || isWindowLike(sel)) return [sel];
      if (Array.isArray(sel) || (typeof sel === 'object' && typeof sel.length === 'number' && typeof sel !== 'function')) return Array.from(sel);
      if (typeof sel === 'string') {
        const s = sel.trim();
        if (s.startsWith('<')) {
          const targetDoc = ownerDocOf(root);
          const tpl = targetDoc.createElement('template');
          tpl.innerHTML = s;
          return Array.from(tpl.content.children);
        }
        try { return Array.from((root || document).querySelectorAll(s)); } catch { return []; }
      }
      return [];
    }
    function camelToKebab(k){ return String(k).replace(/[A-Z]/g, function(m){ return '-' + m.toLowerCase(); }); }
    function wrap(els){
      const arr = Array.isArray(els) ? els.filter(Boolean) : [];
      const obj = {
        _isJq: true,
        _els: arr,
        length: arr.length,
        get: function(i){ return i === undefined ? arr.slice() : arr[i < 0 ? arr.length + i : i]; },
        eq: function(i){ const idx = i < 0 ? arr.length + i : i; return wrap(arr[idx] ? [arr[idx]] : []); },
        first: function(){ return wrap(arr.length ? [arr[0]] : []); },
        last: function(){ return wrap(arr.length ? [arr[arr.length - 1]] : []); },
        each: function(fn){ for (let i = 0; i < arr.length; i++){ if (fn.call(arr[i], i, arr[i]) === false) break; } return obj; },
        map: function(fn){ return wrap(arr.map(function(el, i){ return fn.call(el, i, el); }).filter(function(x){ return x !== null && x !== undefined; })); },
        find: function(sel){
          const out = [];
          for (const el of arr) { if (el && el.querySelectorAll) out.push(...Array.from(el.querySelectorAll(sel))); }
          return wrap(Array.from(new Set(out)));
        },
        children: function(sel){
          const out = [];
          for (const el of arr) {
            for (const c of Array.from((el && el.children) || [])) {
              if (!sel || (c.matches && c.matches(sel))) out.push(c);
            }
          }
          return wrap(out);
        },
        parent: function(sel){
          const out = [];
          for (const el of arr) {
            const p = el && el.parentElement;
            if (p && (!sel || (p.matches && p.matches(sel)))) out.push(p);
          }
          return wrap(Array.from(new Set(out)));
        },
        closest: function(sel){
          const out = [];
          for (const el of arr) {
            const c = el && el.closest ? el.closest(sel) : null;
            if (c) out.push(c);
          }
          return wrap(Array.from(new Set(out)));
        },
        siblings: function(sel){
          const out = [];
          for (const el of arr) {
            const p = el && el.parentElement;
            if (!p) continue;
            for (const c of Array.from(p.children)) {
              if (c !== el && (!sel || (c.matches && c.matches(sel)))) out.push(c);
            }
          }
          return wrap(Array.from(new Set(out)));
        },
        text: function(val){
          if (val === undefined) return arr.map(function(el){ return el.textContent || ''; }).join('');
          for (const el of arr) el.textContent = String(val);
          return obj;
        },
        html: function(val){
          if (val === undefined) return arr[0] ? arr[0].innerHTML : '';
          for (const el of arr) el.innerHTML = String(val);
          return obj;
        },
        val: function(val){
          if (val === undefined) return arr[0] ? arr[0].value : undefined;
          for (const el of arr) el.value = val;
          return obj;
        },
        attr: function(name, val){
          if (typeof name === 'object' && name) {
            for (const [k, v] of Object.entries(name)) obj.attr(k, v);
            return obj;
          }
          if (val === undefined) return arr[0] && arr[0].getAttribute ? arr[0].getAttribute(name) : undefined;
          for (const el of arr) { if (el.setAttribute) el.setAttribute(name, String(val)); }
          return obj;
        },
        removeAttr: function(name){ for (const el of arr){ if (el.removeAttribute) el.removeAttribute(name); } return obj; },
        prop: function(name, val){
          if (val === undefined) return arr[0] ? arr[0][name] : undefined;
          for (const el of arr) el[name] = val;
          return obj;
        },
        data: function(key, val){
          if (key === undefined) return arr[0] && arr[0].dataset ? Object.assign({}, arr[0].dataset) : {};
          const attrName = 'data-' + camelToKebab(key);
          if (val === undefined) {
            const el = arr[0];
            if (!el) return undefined;
            if (el._jqData && key in el._jqData) return el._jqData[key];
            const raw = el.getAttribute ? el.getAttribute(attrName) : null;
            if (raw === null) return undefined;
            if (raw === 'true') return true;
            if (raw === 'false') return false;
            if (raw !== '' && !Number.isNaN(Number(raw))) return Number(raw);
            return raw;
          }
          for (const el of arr) {
            if (!el._jqData) el._jqData = {};
            el._jqData[key] = val;
            if (typeof val !== 'object' && el.setAttribute) el.setAttribute(attrName, String(val));
          }
          return obj;
        },
        css: function(prop, val){
          if (typeof prop === 'object' && prop) {
            for (const [k, v] of Object.entries(prop)) obj.css(k, v);
            return obj;
          }
          if (val === undefined) {
            if (!arr[0]) return '';
            const view = (arr[0].ownerDocument && arr[0].ownerDocument.defaultView) || window;
            return view.getComputedStyle(arr[0]).getPropertyValue(camelToKebab(prop));
          }
          for (const el of arr) { if (el.style) el.style[prop] = String(val); }
          return obj;
        },
        addClass: function(cls){
          const parts = String(cls || '').trim().split(/\s+/).filter(Boolean);
          for (const el of arr) { if (el.classList) parts.forEach(function(c){ el.classList.add(c); }); }
          return obj;
        },
        removeClass: function(cls){
          const parts = String(cls || '').trim().split(/\s+/).filter(Boolean);
          for (const el of arr) {
            if (!el.classList) continue;
            if (parts.length === 0) el.className = '';
            else parts.forEach(function(c){ el.classList.remove(c); });
          }
          return obj;
        },
        toggleClass: function(cls, force){
          const parts = String(cls || '').trim().split(/\s+/).filter(Boolean);
          for (const el of arr) {
            if (!el.classList) continue;
            parts.forEach(function(c){ force === undefined ? el.classList.toggle(c) : el.classList.toggle(c, Boolean(force)); });
          }
          return obj;
        },
        hasClass: function(cls){ return arr.some(function(el){ return el.classList && el.classList.contains(cls); }); },
        on: function(evts, selOrFn, maybeFn){
          const delegate = typeof selOrFn === 'string' ? selOrFn : null;
          const handler = delegate ? maybeFn : selOrFn;
          if (typeof handler !== 'function') return obj;
          const names = String(evts || '').trim().split(/\s+/).filter(Boolean);
          for (const el of arr) {
            if (!el.addEventListener) continue;
            if (!el._jqListeners) el._jqListeners = [];
            for (const rawName of names) {
              const evtName = rawName.split('.')[0];
              const listener = delegate
                ? function(e){
                    const matched = e.target && e.target.closest ? e.target.closest(delegate) : null;
                    if (matched && el.contains(matched)) handler.call(matched, e);
                  }
                : function(e){ handler.call(el, e); };
              el.addEventListener(evtName, listener);
              el._jqListeners.push({ rawName, evtName, handler, listener });
            }
          }
          return obj;
        },
        off: function(evts, handler){
          const names = evts ? String(evts).trim().split(/\s+/).filter(Boolean) : null;
          for (const el of arr) {
            if (!el._jqListeners) continue;
            el._jqListeners = el._jqListeners.filter(function(item){
              const nameMatch = !names || names.some(function(n){ return n === item.rawName || n === item.evtName; });
              const fnMatch = !handler || item.handler === handler;
              if (nameMatch && fnMatch) {
                el.removeEventListener(item.evtName, item.listener);
                return false;
              }
              return true;
            });
          }
          return obj;
        },
        one: function(evts, fn){
          if (typeof fn !== 'function') return obj;
          const wrapped = function(e){ obj.off(evts, wrapped); return fn.call(this, e); };
          return obj.on(evts, wrapped);
        },
        click: function(fn){ return typeof fn === 'function' ? obj.on('click', fn) : obj.trigger('click'); },
        trigger: function(evtName){
          for (const el of arr) { if (el.dispatchEvent) el.dispatchEvent(new Event(evtName, { bubbles: true })); }
          return obj;
        },
        empty: function(){ for (const el of arr) el.innerHTML = ''; return obj; },
        append: function(content){
          for (const el of arr) {
            if (typeof content === 'string') el.insertAdjacentHTML('beforeend', content);
            else for (const child of toEls(content)) el.appendChild(child);
          }
          return obj;
        },
        prepend: function(content){
          for (const el of arr) {
            if (typeof content === 'string') el.insertAdjacentHTML('afterbegin', content);
            else for (const child of toEls(content).reverse()) el.insertBefore(child, el.firstChild);
          }
          return obj;
        },
        remove: function(){ for (const el of arr){ if (el.parentNode) el.parentNode.removeChild(el); } return obj; },
        show: function(){ for (const el of arr){ if (el.style) el.style.display = ''; } return obj; },
        hide: function(){ for (const el of arr){ if (el.style) el.style.display = 'none'; } return obj; },
        toggle: function(force){
          for (const el of arr) {
            if (!el.style) continue;
            const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
            const hidden = force !== undefined ? !force : view.getComputedStyle(el).display === 'none';
            el.style.display = hidden ? '' : 'none';
          }
          return obj;
        },
        ready: function(fn){
          if (typeof fn !== 'function') return obj;
          const targetDoc = ownerDocOf(arr[0]);
          const callback = ownedCallback(fn);
          if (targetDoc && targetDoc.readyState === 'loading') {
            targetDoc.addEventListener('DOMContentLoaded', () => callback(jQ), { once: true });
          } else {
            callback(jQ);
          }
          return obj;
        },
        is: function(sel){ return arr.some(function(el){ return el.matches && el.matches(sel); }); },
      };
      for (let i = 0; i < arr.length; i++) obj[i] = arr[i];
      return obj;
    }
    function jQ(sel, ctx){
      if (typeof sel === 'function') {
        const callback = ownedCallback(sel);
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', () => callback(jQ), { once: true });
        } else {
          callback(jQ);
        }
        return wrap([document]);
      }
      return wrap(toEls(sel, ctx));
    }
    jQ.fn = {};
    jQ.extend = Object.assign;
    return jQ;
  }

  const jQueryShim = typeof window.jQuery === 'function' ? window.jQuery : createJQueryShim();
  if (jQueryShim.fn?.jquery) {
    const nativeReady = jQueryShim.fn.ready;
    jQueryShim.fn.ready = function(fn){
      const targetDocument = this[0];
      if (typeof fn !== 'function' || targetDocument?.nodeType !== 9 || targetDocument === document) {
        return nativeReady.apply(this, arguments);
      }
      // Card-created inner frames often use base$(theirDocument).ready(...).
      // jQuery's native ready queue belongs to the outer library instance.
      const notify = () => fn.call(targetDocument, jQueryShim);
      if (targetDocument.readyState === 'loading') targetDocument.addEventListener('DOMContentLoaded', notify, { once: true });
      else setTimeout(notify, 0);
      return this;
    };
  }
  window.__tavernScriptCallbacks = function(owner, id){
    // Lexical entry points also retain the registering script after a top-level await.
    const scopedJQ = new Proxy(jQueryShim, {
      apply(target, receiver, args){
        if (typeof args[0] === 'function') args[0] = ownedCallback(args[0], owner, id);
        const result = Reflect.apply(target, receiver, args);
        if (target.fn?.jquery && args[0]?.nodeType === 9) {
          const ready = result.ready;
          result.ready = function(fn){
            return ready.call(this, typeof fn === 'function' ? ownedCallback(fn, owner, id) : fn);
          };
        }
        return result;
      },
    });
    return {
      $: scopedJQ, jQuery: scopedJQ,
      eventOn: (evt, fn) => registerListener(evt, fn, 'on', owner, id),
      eventOnButton: (name, fn) => registerListener(buttonEvent(id, name), fn, 'on', owner, id),
      eventOnce: (evt, fn) => registerListener(evt, fn, 'once', owner, id),
      eventMakeFirst: (evt, fn) => registerListener(evt, fn, 'first', owner, id),
      eventMakeLast: (evt, fn) => registerListener(evt, fn, 'last', owner, id),
    };
  };

  // Safe in-memory localStorage fallback inside opaque-origin sandbox="allow-scripts" iframes
  try {
    window.localStorage.getItem('__tavern_ls_probe__');
  } catch {
    const memStore = new Map();
    const fakeStorage = {
      getItem: function(k){ return memStore.has(String(k)) ? memStore.get(String(k)) : null; },
      setItem: function(k, v){ memStore.set(String(k), String(v)); },
      removeItem: function(k){ memStore.delete(String(k)); },
      clear: function(){ memStore.clear(); },
      key: function(i){ return Array.from(memStore.keys())[i] ?? null; },
      get length(){ return memStore.size; },
    };
    try { Object.defineProperty(window, 'localStorage', { value: fakeStorage, configurable: true }); } catch {}
  }

  const tavern_events = eventTypes;
  const iframe_events = ${safeJsonForInlineScript(IFRAME_EVENT_TYPES)};
  TavernHelper.tavern_events = tavern_events;
  TavernHelper.iframe_events = iframe_events;

  window.triggerSlash = triggerSlash;
  window.getVariables = getVariables;
  window.getAllVariables = getAllVariables;
  window.getVariable = getVariable;
  window.replaceVariables = replaceVariables;
  window.insertVariables = insertVariables;
  window.insertOrAssignVariables = insertOrAssignVariables;
  window.deleteVariable = deleteVariable;
  window.updateVariablesWith = updateVariablesWith;
  window.getChatMessages = getChatMessages;
  window.setChatMessages = setChatMessages;
  window.createChatMessages = createChatMessages;
  window.deleteChatMessages = deleteChatMessages;
  window.rotateChatMessages = rotateChatMessages;
  window.getCurrentMessageId = getCurrentMessageId;
  window.getLastMessageId = getLastMessageId;
  window.substitudeMacros = substitudeMacros;
  window.substituteMacros = substituteMacros;
  window.eventOn = eventOn;
  window.eventOnButton = eventOnButton;
  window.eventOnce = eventOnce;
  window.eventEmit = eventEmit;
  window.eventEmitAndWait = eventEmitAndWait;
  window.eventMakeLast = eventMakeLast;
  window.eventMakeFirst = eventMakeFirst;
  window.eventRemoveListener = eventRemoveListener;
  window.eventClearEvent = eventClearEvent;
  window.eventClearListener = eventClearListener;
  window.eventClearAll = eventClearAll;
  window.injectPrompts = injectPrompts;
  window.uninjectPrompts = uninjectPrompts;
  window.generate = generate;
  window.generateRaw = generateRaw;
  window.getWorldbookNames = getWorldbookNames;
  window.getCharWorldbookNames = getCharWorldbookNames;
  window.getCharLorebooks = getCharLorebooks;
  window.getLorebookSettings = getLorebookSettings;
  window.getTavernHelperVersion = getTavernHelperVersion;
  window.getTavernVersion = getTavernVersion;
  window.getWorldbook = getWorldbook;
  window.replaceWorldbook = replaceWorldbook;
  window.updateWorldbookWith = updateWorldbookWith;
  window.createWorldbookEntries = createWorldbookEntries;
  window.deleteWorldbookEntries = deleteWorldbookEntries;
  window.getLorebookEntries = getWorldbook;
  window.setLorebookEntries = replaceWorldbook;
  window.createLorebookEntries = createWorldbookEntries;
  window.deleteLorebookEntries = deleteWorldbookEntries;
  window.getScriptId = getScriptId;
  window.getScriptName = getScriptName;
  Object.assign(window, { getButtonEvent, getScriptButtons, replaceScriptButtons, appendInexistentScriptButtons, getRequestHeaders });
  window.getIframeName = getIframeName;
  window.getCurrentCharacterName = getCurrentCharacterName;
  window.getCharData = getCharData;
  window.TavernHelper = TavernHelper;
  window.SillyTavern = SillyTavern;
  window.Mvu = Mvu;
  window.registerMvuSchema = registerMvuSchema;
  window.registerVariableSchema = registerVariableSchemaUiOnly;
  window.initializeGlobal = initializeGlobal;
  window.waitGlobalInitialized = waitGlobalInitialized;
  window.errorCatched = errorCatched;
  window.tavern_events = tavern_events;
  window.iframe_events = iframe_events;
  window.regex_placement = regex_placement;
  TavernHelper.regex_placement = regex_placement;
  window.jQuery = jQueryShim;
  window.$ = jQueryShim;

  try {
    const parentEvents = window.parent.SillyTavern?.getContext().eventSource;
    if (parentEvents && window.parent !== window) {
      const updated = (name, entries) => {
        WORLDBOOK_CACHE.set(name, cloneDeep(entries));
        emitLocal(eventTypes.WORLDINFO_UPDATED, [name, entries]);
      };
      parentEvents.on(eventTypes.WORLDINFO_UPDATED, updated);
      window.addEventListener('pagehide', () => parentEvents.removeListener(eventTypes.WORLDINFO_UPDATED, updated), { once: true });
    }
  } catch { /* Opaque floor frames use their own worldbook bridge. */ }

  let activeGenAbort = null;
  window.addEventListener('message', function(evt){
    const msg = evt && evt.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'tavern:previewSettlement') {
      if (!${Boolean(opts.helperRuntime && opts.previewSettlement)} || evt.source !== window.parent ||
          !writeTurnId || msg.turnId !== writeTurnId) return;
      const scope = statWriteScope();
      const snapshot = makeMvuSnapshot(STAT);
      const previous = helperHostChat()?.slice(0, -1).findLast(row => !row.is_user && !row.is_system);
      const before = previous?.variables?.[previous.swipe_id ?? 0]?.stat_data ?? STAT;
      void emitLocalAsync(MVU_EVENTS.VARIABLE_UPDATE_ENDED, [snapshot, makeMvuSnapshot(before)]).then(() => {
        if (JSON.stringify(scope) !== JSON.stringify(statWriteScope())) return;
        window.parent.postMessage({ widgetId: WID, type: 'tavern:settlementPreview', scope, statData: snapshot.stat_data }, '*');
      });
      return;
    }
    if (msg.type === 'tavern:hostEvent' && typeof msg.event === 'string' && msg.event) {
      if (evt.source !== window.parent && evt.source !== window) return;
      if (typeof msg.originWidgetId === 'string' && msg.originWidgetId && msg.originWidgetId === WID) return;
      // Once any floor is sent (by a script or by the user typing), the staged /trigger text is
      // consumed; keeping it would let a later bare /trigger resend an old line.
      if (msg.event === tavern_events.MESSAGE_SENT) STAGED_INPUT = '';
      const done = emitLocal(msg.event, Array.isArray(msg.args) ? msg.args : []);
      postH();
      if (done && typeof done.then === 'function') done.then(postH, postH);
      return;
    }
    if (msg.type === 'tavern:apiProxyResponse' || msg.type === 'tavern:scriptButtonClick' || msg.type === 'tavern:prepareGeneration') {
      if (evt.source !== window.parent && evt.source !== window) return;
      if (msg.type === 'tavern:apiProxyResponse') {
        if (msg.widgetId === WID) apiRequests.get(msg.requestId)?.(msg);
      } else if (msg.type === 'tavern:scriptButtonClick') {
        if (typeof msg.scriptId === 'string' && typeof msg.buttonName === 'string') {
          emitLocal(buttonEvent(msg.scriptId, msg.buttonName), []);
        }
      } else if (typeof msg.requestId === 'string') {
        const reqId = msg.requestId;
        const userText = typeof msg.userText === 'string' ? msg.userText : '';
        const genType = typeof msg.generationType === 'string' && msg.generationType ? msg.generationType : 'normal';
        if (activeGenAbort) {
          try { activeGenAbort.abort(); } catch {}
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        activeGenAbort = controller;
        (async function(){
          try {
            // Strip any stale pending user placeholder from an earlier cancelled send
            for (let i = CHAT.length - 1; i >= 0; i--){
              if (CHAT[i] && CHAT[i].__pendingUser) CHAT.splice(i, 1);
            }
            const nextId = CHAT.length > 0 ? (Number(CHAT[CHAT.length - 1].message_id) || 0) + 1 : 0;
            CHAT.push({
              message_id: nextId,
              name: USER,
              role: 'user',
              is_user: true,
              is_system: false,
              is_hidden: false,
              mes: userText,
              message: userText,
              __pendingUser: true,
            });
            LAST_MESSAGE_ID = nextId;
            const userChatIndex = getLastMessageId();
            const options = {
              automatic_trigger: false,
              quiet_prompt: false,
              quietToLoud: false,
              signal: controller ? controller.signal : undefined,
            };
            await emitPairAndWait(tavern_events.MESSAGE_SENT, eventTypes.MESSAGE_SENT, userChatIndex);
            await emitPairAndWait(tavern_events.USER_MESSAGE_RENDERED, eventTypes.USER_MESSAGE_RENDERED, userChatIndex);
            await emitPairAndWait(tavern_events.GENERATION_STARTED, eventTypes.GENERATION_STARTED, genType, options, false);
            await emitPairAndWait(tavern_events.GENERATION_AFTER_COMMANDS, eventTypes.GENERATION_AFTER_COMMANDS, genType, options, false);
            const prompts = await resolveActiveInjectedPrompts();
            if (parentContext()?.eventSource || LISTENERS.has(tavern_events.CHAT_COMPLETION_PROMPT_READY) || LISTENERS.has(tavern_events.CHAT_COMPLETION_SETTINGS_READY)) {
              const source = parentContext()?.chat ?? CHAT;
              const chat = source.map(m => ({ role: m.is_user ? 'user' : m.is_system ? 'system' : 'assistant', content: m.mes ?? m.message ?? '' }));
              if (!chat.length || chat.at(-1).role !== 'user' || chat.at(-1).content !== userText) chat.push({ role: 'user', content: userText });
              const originals = new Map(chat.map(message => [message, { ...message }]));
              const priorMessages = Array.from(originals.values());
              const payload = { chat, dryRun: false };
              await emitPairAndWait(tavern_events.CHAT_COMPLETION_PROMPT_READY, eventTypes.CHAT_COMPLETION_PROMPT_READY, payload);
              const request = { type: genType, messages: payload.chat };
              await emitPairAndWait(tavern_events.CHAT_COMPLETION_SETTINGS_READY, eventTypes.CHAT_COMPLETION_SETTINGS_READY, request);
              if (!controller?.signal.aborted) {
                for (const [index, message] of request.messages.entries()) {
                  const text = typeof message.content === 'string' ? message.content : (Array.isArray(message.content)
                    ? message.content.filter(part => part.type === 'text').map(part => part.text).join('\\n') : '');
                  // Another listener may insert a message ahead of this one, or copy the request.
                  const original = originals.get(message) ?? priorMessages.filter(row => row.role === message.role && row.content && text.startsWith(row.content))
                    .sort((a, b) => b.content.length - a.content.length)[0];
                  const addition = !original ? text : text.startsWith(original.content) ? text.slice(original.content.length) : '';
                  if (addition.trim()) {
                    prompts.push({ id: 'request-' + index, content: addition.trim(), role: message.role, position: 'in_chat', depth: 0 });
                  }
                }
              }
            }
            window.parent.postMessage({ widgetId: WID, type: 'tavern:prepareGenerationResult', requestId: reqId, prompts }, '*');
          } catch (e) {
            reportScriptError('prepareGeneration', e);
            window.parent.postMessage({ widgetId: WID, type: 'tavern:prepareGenerationResult', requestId: reqId, prompts: [] }, '*');
          } finally {
            if (activeGenAbort === controller) activeGenAbort = null;
          }
        })();
      }
      return;
    }
    if (msg.type === 'tavern:worldbookResponse' && typeof msg.requestId === 'string') {
      const pending = PENDING_WB_REQS.get(msg.requestId);
      if (pending) {
        PENDING_WB_REQS.delete(msg.requestId);
        pending.resolve(Array.isArray(msg.entries) ? msg.entries : [], Boolean(msg.found));
      }
      return;
    }
    if (msg.type === 'tavern:mutateMessagesResult' && typeof msg.requestId === 'string') {
      const pending = PENDING_MSG_REQS.get(msg.requestId);
      if (pending) pending.resolve(Array.isArray(msg.results) ? msg.results : []);
      return;
    }
    if (msg.type === 'tavern:worldbookSync') {
      if (Array.isArray(msg.worldbookNames)) {
        WORLDBOOK_NAMES = msg.worldbookNames.slice();
      }
      if (Array.isArray(msg.worldbooks)) {
        WORLDBOOKS = cloneDeep(msg.worldbooks);
        for (let i = 0; i < WORLDBOOKS.length; i++) {
          const b = WORLDBOOKS[i];
          if (b && b.name) WORLDBOOK_CACHE.set(b.name, cloneDeep(b.entries || []));
        }
      } else if (typeof msg.bookName === 'string' && Array.isArray(msg.entries)) {
        WORLDBOOK_CACHE.set(msg.bookName, cloneDeep(msg.entries));
      }
      return;
    }
    if (msg.type === 'tavern:chatChanged') {
      localExtras.clear();
      SCOPED_VARS.chat = {};
      chatId = msg.chatId || 'default';
      emitLocal(tavern_events.CHAT_CHANGED, [chatId]);
      return;
    }
    if (msg.type === 'tavern:scopedVarsSync') {
      if (typeof msg.rev === 'number') {
        if (msg.rev <= LAST_SCOPED_REV) return;
        LAST_SCOPED_REV = msg.rev;
      }
      const isSelfOrigin = typeof msg.originWidgetId === 'string' && msg.originWidgetId === WID;
      if (msg.scopedVariables && typeof msg.scopedVariables === 'object') {
        if (msg.scopedVariables.global && typeof msg.scopedVariables.global === 'object') SCOPED_VARS.global = cloneDeep(msg.scopedVariables.global);
        if (msg.scopedVariables.preset && typeof msg.scopedVariables.preset === 'object') SCOPED_VARS.preset = cloneDeep(msg.scopedVariables.preset);
        if (msg.scopedVariables.character && typeof msg.scopedVariables.character === 'object') SCOPED_VARS.character = cloneDeep(msg.scopedVariables.character);
        if (msg.scopedVariables.chat && typeof msg.scopedVariables.chat === 'object') SCOPED_VARS.chat = cloneDeep(msg.scopedVariables.chat);
        if (msg.scopedVariables.script && typeof msg.scopedVariables.script === 'object') {
          SCOPED_VARS.script = Object.assign(Object.create(null), cloneDeep(msg.scopedVariables.script));
        }
        if (!isSelfOrigin) eventEmit('VARIABLES_UPDATED', STAT);
      } else if (typeof msg.scope === 'string' && msg.data && typeof msg.data === 'object') {
        if (msg.scope === 'script') {
          const key = String(msg.scriptId || '__default__');
          SCOPED_VARS.script[key] = cloneDeep(msg.data);
        } else if (msg.scope === 'chat' || msg.scope === 'global' || msg.scope === 'character' || msg.scope === 'preset') {
          SCOPED_VARS[msg.scope] = cloneDeep(msg.data);
        }
        if (!isSelfOrigin) eventEmit('VARIABLES_UPDATED', STAT);
      }
      return;
    }
    if (msg.type === 'tavern:statSync' && msg.statData && typeof msg.statData === 'object') {
      if (typeof msg.chatSlot === 'string') chatId = msg.chatSlot;
      if (typeof msg.activeGreetingIndex === 'number') writeGreetingIndex = msg.activeGreetingIndex;
      // P1-1: Sync latest turn into mutable CHAT & LAST_MESSAGE_ID before firing turn events
      const hadPendingUser = CHAT.some(function(m){ return Boolean(m && m.__pendingUser); });
      if (hadPendingUser && (msg.turnCountChanged || msg.latestTurn)) {
        for (let i = CHAT.length - 1; i >= 0; i--){
          if (CHAT[i] && CHAT[i].__pendingUser) CHAT.splice(i, 1);
        }
        LAST_MESSAGE_ID = CHAT.length > 0 ? (Number(CHAT[CHAT.length - 1].message_id) || 0) : 0;
      }
      const prevLastId = LAST_MESSAGE_ID;
      let rolledBack = false;
      if (msg.latestTurn && typeof msg.latestTurn === 'object' && typeof msg.latestTurn.index === 'number') {
        const lt = msg.latestTurn;
        const sameTurn = writeTurnId && writeTurnId === lt.turnId;
        writeTurnId = lt.turnId ?? null;
        const turnObj = {
          message_id: lt.index,
          name: lt.userOnly ? (lt.userName || USER) : CHAR,
          role: lt.userOnly ? 'user' : 'assistant',
          is_user: Boolean(lt.userOnly),
          is_system: false,
          is_hidden: false,
          mes: (lt.userOnly ? lt.userMessage : lt.narrative) || '',
          message: (lt.userOnly ? lt.userMessage : lt.narrative) || '',
          data: { stat_data: cloneDeep(msg.statData) },
          extra: {},
        };
        const existingIdx = CHAT.findIndex(function(m){ return m.message_id === lt.index; });
        if (existingIdx >= 0 && sameTurn && localExtras.has(CHAT[existingIdx])) {
          localExtras.set(turnObj, localExtras.get(CHAT[existingIdx]));
          localExtras.delete(CHAT[existingIdx]);
        }
        if (existingIdx >= 0) CHAT[existingIdx] = turnObj;
        else {
          CHAT.push(turnObj);
          CHAT.sort(function(a, b){ return a.message_id - b.message_id; });
        }
        if (lt.index > LAST_MESSAGE_ID) LAST_MESSAGE_ID = lt.index;
        else if (lt.index < LAST_MESSAGE_ID) {
          for (let i = CHAT.length - 1; i >= 0; i--){
            if (CHAT[i].message_id > lt.index) CHAT.splice(i, 1);
          }
          LAST_MESSAGE_ID = lt.index;
          rolledBack = true;
        }
      } else if (typeof msg.lastMessageId === 'number') {
        if (msg.lastMessageId === 0) writeTurnId = null;
        if (msg.lastMessageId > LAST_MESSAGE_ID) {
          LAST_MESSAGE_ID = msg.lastMessageId;
        } else if (msg.lastMessageId < LAST_MESSAGE_ID) {
          for (let i = CHAT.length - 1; i >= 0; i--){
            if (CHAT[i].message_id > msg.lastMessageId) CHAT.splice(i, 1);
          }
          LAST_MESSAGE_ID = msg.lastMessageId;
          rolledBack = true;
        }
      }
      const publicLastId = getLastMessageId();
      if (rolledBack) {
        emitLocal(tavern_events.MESSAGE_DELETED, [publicLastId]);
      }

      const incomingLastId = typeof msg.lastMessageId === 'number' ? msg.lastMessageId : LAST_MESSAGE_ID;
      const isNewTurn = Boolean(msg.turnCountChanged) && incomingLastId > prevLastId && !msg.latestTurn?.userOnly;

      // P1-2: Skip duplicate variable events when incoming statData matches current state or local echo
      const curStatJson = canonicalJson(STAT);
      const incomingStatJson = canonicalJson(msg.statData);
      pendingHostWrite = null;
      const isLocalEcho = incomingStatJson === LAST_PUSHED_STAT_JSON;
      if (isLocalEcho) LAST_PUSHED_STAT_JSON = '';
      const statChanged = incomingStatJson !== curStatJson && !isLocalEcho;

      // The server parsed these commands before it stripped the update block from the narrative.
      const commands = isNewTurn ? msg.latestTurn?.mvuCommands : undefined;
      if (statChanged || commands?.length || isNewTurn) {
        const prevSnap = makeMvuSnapshot(STAT);
        STAT = cloneDeep(msg.statData);
        syncFloorVariables();
        const incomingSnap = makeMvuSnapshot(STAT);
        const initializing = !mvuInitEmitted && Object.keys(STAT).length > 0;
        if (initializing) {
          mvuInitEmitted = true;
          runRegisteredSchemas(STAT, true);
          emitMvuEvent(MVU_EVENTS.VARIABLE_INITIALIZED, makeMvuSnapshot(STAT), CURRENT_ID);
        }
        if (!initializing || isNewTurn) {
          emitMvuEvent(MVU_EVENTS.VARIABLE_UPDATE_STARTED, prevSnap, incomingSnap);
          if (commands?.length) emitMvuEvent(MVU_EVENTS.COMMAND_PARSED, prevSnap, commands, msg.latestTurn.narrative);
          emitMvuEvent(MVU_EVENTS.BEFORE_MESSAGE_UPDATE, { variables: incomingSnap, message_id: publicLastId, message_content: msg.latestTurn?.narrative || '' });
          if (!initializing) runRegisteredSchemas(STAT, true);
          const finalSnap = makeMvuSnapshot(STAT);
          const beforeHandlers = canonicalJson(STAT);
          emitMvuEvent(MVU_EVENTS.VARIABLE_UPDATE_ENDED, finalSnap, prevSnap);
          if (${Boolean(opts.helperRuntime)} && isNewTurn && beforeHandlers === canonicalJson(STAT) &&
              beforeHandlers !== canonicalJson(finalSnap.stat_data)) {
            pushStatUpdate(finalSnap.stat_data, prevSnap, { type: 'message' }, false);
          }
        }
        if (statChanged) emitLocal('VARIABLES_UPDATED', [STAT]);
      }

      if (isNewTurn) {
        emitLocal(tavern_events.MESSAGE_RECEIVED, [publicLastId, 'normal']);
        emitLocal(tavern_events.GENERATION_ENDED, [publicLastId]);
        emitLocal(tavern_events.CHARACTER_MESSAGE_RENDERED, [publicLastId, 'normal']);
      }
      if (statChanged || isNewTurn) postH();
    }
  });

  let lastSentH = -1;
  function measureContentHeight(){
    const body = document.body;
    if (!body) return 0;
    const cs = window.getComputedStyle(body);
    const padBottom = parseFloat(cs.paddingBottom) || 0;
    const scrollY = window.scrollY || window.pageYOffset || 0;
    const vh = window.innerHeight || 0;
    let maxBottom = 0;
    let hasViewportElement = false;
    for (let i = 0; i < body.children.length; i++){
      const el = body.children[i];
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK') continue;
      const ecs = window.getComputedStyle(el);
      // Skip fixed overlays so they never cause viewport-height growth feedback loops
      if (ecs.position === 'fixed') {
        hasViewportElement = true;
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.height > 0 || rect.width > 0) {
        // Avoid feedback loop when an element stretches to 100vh of the iframe viewport
        if (vh > 0 && Math.abs(rect.height - vh) <= 2 && /100vh|100dvh/i.test(el.getAttribute('style') || '')) {
          hasViewportElement = true;
          continue;
        }
        const mb = parseFloat(ecs.marginBottom) || 0;
        maxBottom = Math.max(maxBottom, rect.bottom + scrollY + mb);
      }
    }
    if (maxBottom > 0) return Math.ceil(maxBottom + padBottom);
    const fallback = Math.ceil(body.offsetHeight || 0);
    // Full-viewport (position: fixed or 100vh) frontends have no flow height; return a
    // constant non-viewport-dependent height so they remain visible without causing feedback loops.
    if (hasViewportElement && fallback < 120) return 520;
    return fallback;
  }
  function postH(){
    try {
      const h = measureContentHeight();
      if (h > 0 && h !== lastSentH) {
        lastSentH = h;
        window.parent.postMessage({ widgetId: WID, type: 'tavern:resize', height: h }, '*');
      }
    } catch(e){}
  }
  let measurementPending = false;
  function schedulePostH(){
    if (measurementPending) return;
    measurementPending = true;
    const measure = () => { measurementPending = false; postH(); };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(measure);
    else setTimeout(measure, 0);
  }
  window.addEventListener('load', function(){
    if (!${Boolean(opts.helperRuntime)}) {
      emitLocal(iframe_events.MESSAGE_IFRAME_RENDER_ENDED, [WID]);
      relayEventToHost(iframe_events.MESSAGE_IFRAME_RENDER_ENDED, [WID]);
    }
    schedulePostH();
  });
  window.addEventListener('resize', schedulePostH);
  document.addEventListener('load', schedulePostH, true);
  document.addEventListener('click', function(ev){
    const slashEl = ev.target && ev.target.closest && ev.target.closest('[data-slash]');
    if (slashEl){
      const cmd = slashEl.getAttribute('data-slash');
      if (cmd){
        try { ev.preventDefault(); } catch(e){}
        triggerSlash(cmd);
      }
    }
    schedulePostH();
  }, true);
  document.addEventListener('transitionend', schedulePostH, true);
  document.addEventListener('animationend', schedulePostH, true);
  window.addEventListener('DOMContentLoaded', function(){
    if (!${Boolean(opts.helperRuntime)}) {
      emitLocal(iframe_events.MESSAGE_IFRAME_RENDER_STARTED, [WID]);
      relayEventToHost(iframe_events.MESSAGE_IFRAME_RENDER_STARTED, [WID]);
    }
    if (document.body) {
      const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedulePostH) : null;
      let observing = false;
      function updateSizeObserver(){
        if (!ro) return;
        // Nested card frames can set their own height inside a ResizeObserver. Observing
        // their ancestors in the same delivery makes Chromium defer those notifications.
        // Their height/style mutations already reach our outer MutationObserver.
        const enabled = !document.body.querySelector('iframe');
        if (enabled === observing) return;
        observing = enabled;
        if (!enabled) { ro.disconnect(); return; }
        ro.observe(document.body);
        for (let i = 0; i < document.body.children.length; i++){
          const el = document.body.children[i];
          if (el.tagName !== 'SCRIPT' && el.tagName !== 'STYLE') ro.observe(el);
        }
      }
      updateSizeObserver();
      if (typeof MutationObserver !== 'undefined') {
        new MutationObserver(records => {
          if (records.some(record => record.type === 'childList')) updateSizeObserver();
          schedulePostH();
        }).observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'height', 'width', 'open', 'hidden', 'aria-expanded'],
        });
      }
      document.fonts?.addEventListener('loadingdone', schedulePostH);
    }
    schedulePostH();
  });
})();
</script>` + vueTag;

  const baseStyle = `<meta name="referrer" content="no-referrer" /><style>
html,body{margin:0;padding:4px;height:auto!important;min-height:0!important;background:transparent;color:#e5d9c3;font-family:"Noto Serif SC","Source Han Serif SC",system-ui,sans-serif;box-sizing:border-box;}
*,*::before,*::after{box-sizing:inherit;}
</style>`;

  // Only inspect the document prolog. Card scripts and templates can contain literal HTML tags.
  const prolog = /\s+|<!--[\s\S]*?-->|<!doctype\b[^>]*>|<(html|head)(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>/iy;
  let htmlEnd = 0;
  for (let token = prolog.exec(rawHtml); token; token = prolog.exec(rawHtml)) {
    const tag = token[1]?.toLowerCase();
    if (tag === 'head') {
      return rawHtml.slice(0, prolog.lastIndex) + baseStyle + bridgeScript + rawHtml.slice(prolog.lastIndex);
    }
    if (tag === 'html') htmlEnd = prolog.lastIndex;
  }
  const head = `<head><meta charset="utf-8" />${baseStyle}${bridgeScript}</head>`;
  if (htmlEnd) return rawHtml.slice(0, htmlEnd) + head + rawHtml.slice(htmlEnd);
  return `<!doctype html><html>${head}<body>${rawHtml}</body></html>`;
}

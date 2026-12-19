import crypto from 'node:crypto';
import type { Preset, PresetPromptItem, RegexScript } from './types.js';
import { evaluateMacros, type MacroContext } from './macro-engine.js';
import { extractOriginsFromText, extractTavernHelperScripts } from './card-parser.js';
import { isRegexImportJson } from './regex-parser.js';
import { isHelperScriptImportJson, parseRegexPlacement } from './tavern-helper-compat.js';

const SAMPLING_KEYS = [
  'temperature',
  'temp_openai',
  'top_p',
  'top_p_openai',
  'top_k',
  'top_k_openai',
  'top_a',
  'top_a_openai',
  'min_p',
  'min_p_openai',
  'frequency_penalty',
  'freq_pen_openai',
  'presence_penalty',
  'pres_pen_openai',
  'repetition_penalty',
  'repetition_penalty_openai',
  'openai_max_context',
  'openai_max_tokens',
  'seed',
  'n',
  'stream_openai',
  'squash_system_messages',
  'reasoning_effort',
  'show_thoughts',
  'request_images',
  'function_calling',
  'enable_web_search',
  'image_inlining',
  'inline_image_quality',
  'video_inlining',
  'names_behavior',
  'wrap_in_quotes',
];

function slugifyId(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const hash = crypto.createHash('sha1').update(name + Date.now()).digest('hex').slice(0, 6);
  return `${base || 'preset'}-${hash}`;
}

function isFlatPresetArrayItem(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const obj = item as Record<string, unknown>;
  if (typeof obj.name !== 'string' || typeof obj.content !== 'string') return false;
  if ('role' in obj && obj.role !== undefined && obj.role !== 'system' && obj.role !== 'user' && obj.role !== 'assistant') {
    return false;
  }
  if ('enabled' in obj && obj.enabled !== undefined && typeof obj.enabled !== 'boolean') {
    return false;
  }
  for (const key of ['findRegex', 'find_regex', 'replaceString', 'replace_string', 'regex', 'replacement', 'scripts', 'scriptName', 'script_name', 'placement', 'info']) {
    if (key in obj) return false;
  }
  return true;
}

const STANDARD_PRESET_MARKERS: ReadonlyArray<{ identifier: string; name: string }> = [
  { identifier: 'worldInfoBefore', name: 'World Info (before)' },
  { identifier: 'personaDescription', name: 'Persona Description' },
  { identifier: 'charDescription', name: 'Char Description' },
  { identifier: 'charPersonality', name: 'Char Personality' },
  { identifier: 'scenario', name: 'Scenario' },
  { identifier: 'worldInfoAfter', name: 'World Info (after)' },
  { identifier: 'dialogueExamples', name: 'Dialogue Examples' },
];

function parseFlatPresetArray(
  raw: Record<string, unknown>[],
  opts?: { name?: string; id?: string },
): Preset {
  const mapped: PresetPromptItem[] = raw.map((item, idx) => {
    const content = String(item.content ?? '');
    const roleRaw = String(item.role ?? 'system');
    const role: 'system' | 'user' | 'assistant' =
      roleRaw === 'user' || roleRaw === 'assistant' ? roleRaw : 'system';
    const itemName = String(item.name ?? `Prompt ${idx + 1}`);
    const slug = itemName
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24);
    return {
      identifier: `flat-${idx + 1}-${slug || 'item'}`,
      name: itemName,
      role,
      content,
      enabled: item.enabled !== false,
      marker: false,
      injectionPosition: 0,
      injectionDepth: 4,
      injectionOrder: 100,
      isSectionHeader: content.trim().length === 0,
      forbidOverrides: false,
    };
  });

  // Keep any trailing COT / thinking_protocol block(s) after chatHistory so they retain high recency,
  // and always inject standard slot markers so card/persona/lorebook context is never dropped.
  let splitIdx = mapped.length;
  while (
    splitIdx > 0 &&
    (/^cot(?:\s*[（(]|$)/i.test(mapped[splitIdx - 1].name.trim()) ||
      /<thinking_protocol>/i.test(mapped[splitIdx - 1].content))
  ) {
    splitIdx -= 1;
  }
  const makeMarker = (identifier: string, name: string): PresetPromptItem => ({
    identifier,
    name,
    role: 'system',
    content: '',
    enabled: true,
    marker: true,
    injectionPosition: 0,
    injectionDepth: 4,
    injectionOrder: 100,
    isSectionHeader: false,
    forbidOverrides: false,
  });
  const prompts: PresetPromptItem[] = [
    ...mapped.slice(0, splitIdx),
    ...STANDARD_PRESET_MARKERS.map((m) => makeMarker(m.identifier, m.name)),
    makeMarker('chatHistory', 'Chat History'),
    ...mapped.slice(splitIdx),
  ];

  const name = opts?.name ?? 'Imported Preset';
  return {
    id: opts?.id ?? slugifyId(name),
    name,
    prompts,
    regexScripts: [],
    samplingMeta: {},
    importedAt: new Date().toISOString(),
  };
}

export function parsePresetJson(
  raw: unknown,
  opts?: { name?: string; id?: string },
): Preset {
  if (isRegexImportJson(raw)) {
    throw new Error('这是独立正则 JSON，请使用「导入正则 JSON」。');
  }
  if (isHelperScriptImportJson(raw)) {
    throw new Error('这是独立酒馆助手脚本 JSON，请使用「导入助手脚本 JSON」。');
  }
  if (Array.isArray(raw) && raw.length > 0 && raw.every(isFlatPresetArrayItem)) {
    return parseFlatPresetArray(raw, opts);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Preset JSON must be an object');
  }

  const obj = raw as Record<string, unknown>;
  const rawPrompts = Array.isArray(obj.prompts)
    ? obj.prompts.filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === 'object' && !Array.isArray(p))
    : [];
  const promptMap = new Map<string, Record<string, unknown>>();
  for (const p of rawPrompts) {
    if (typeof p.identifier === 'string') {
      promptMap.set(p.identifier, p);
    }
  }

  // Pick canonical prompt_order (character_id 100001 is ST's global default, otherwise non-empty last)
  const promptOrders = Array.isArray(obj.prompt_order)
    ? obj.prompt_order.filter((po): po is Record<string, unknown> => Boolean(po) && typeof po === 'object' && !Array.isArray(po))
    : [];
  const targetOrderObj =
    promptOrders.find((po) => po.character_id === 100001 && Array.isArray(po.order) && po.order.length > 0) ??
    [...promptOrders].reverse().find((po) => Array.isArray(po.order) && po.order.length > 0) ??
    promptOrders[promptOrders.length - 1];
  const orderEntries = Array.isArray(targetOrderObj?.order)
    ? targetOrderObj.order.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && !Array.isArray(e))
    : [];

  const ordered: PresetPromptItem[] = [];
  const seen = new Set<string>();

  const toItem = (p: Record<string, unknown>, enabledOverride?: boolean, unused?: boolean): PresetPromptItem => {
    const content = typeof p.content === 'string' ? p.content : '';
    const marker = Boolean(p.marker);
    const roleRaw = String(p.role ?? 'system');
    const role: 'system' | 'user' | 'assistant' =
      roleRaw === 'user' || roleRaw === 'assistant' ? roleRaw : 'system';
    const extraObj = p.extra && typeof p.extra === 'object' && !Array.isArray(p.extra)
      ? { ...(p.extra as Record<string, unknown>) }
      : undefined;
    return {
      identifier: String(p.identifier ?? ''),
      name: String(p.name ?? p.identifier ?? 'Untitled'),
      role,
      content,
      enabled: enabledOverride !== undefined ? enabledOverride : p.enabled !== false,
      marker,
      injectionPosition: typeof p.injection_position === 'number' ? p.injection_position : 0,
      injectionDepth: typeof p.injection_depth === 'number' ? p.injection_depth : 4,
      injectionOrder: typeof p.injection_order === 'number' ? p.injection_order : 100,
      isSectionHeader: !marker && content.trim().length === 0,
      forbidOverrides: Boolean(p.forbid_overrides),
      ...(unused ? { unused: true } : {}),
      ...(extraObj && Object.keys(extraObj).length > 0 ? { extra: extraObj } : {}),
    };
  };

  for (const entry of orderEntries) {
    const ident = typeof entry.identifier === 'string' ? entry.identifier : '';
    const p = promptMap.get(ident);
    if (!p) continue;
    seen.add(ident);
    ordered.push(toItem(p, Boolean(entry.enabled), false));
  }

  // Append any prompts not referenced in prompt_order so nothing is lost.
  // When a prompt_order exists, unreferenced prompts belong to `prompts_unused` and stay disabled.
  for (const p of rawPrompts) {
    const ident = typeof p.identifier === 'string' ? p.identifier : '';
    if (!ident || seen.has(ident)) continue;
    ordered.push(toItem(p, orderEntries.length > 0 ? false : undefined, orderEntries.length > 0));
  }

  // Fallback for legacy / simplified presets without `prompts` array
  if (ordered.length === 0) {
    const legacyFields: Array<{ key: string; name: string; afterHistory?: boolean }> = [
      { key: 'main_prompt', name: 'Main Prompt' },
      { key: 'system_prompt', name: 'System Prompt' },
      { key: 'nsfw_prompt', name: 'Auxiliary Prompt' },
      { key: 'jailbreak_prompt', name: 'Post-History Instructions', afterHistory: true },
    ];
    let insertedHistoryMarker = false;
    for (const lf of legacyFields) {
      const val = obj[lf.key];
      if (typeof val === 'string' && val.trim()) {
        if (lf.afterHistory && !insertedHistoryMarker) {
          ordered.push({
            identifier: 'chatHistory',
            name: 'Chat History',
            role: 'system',
            content: '',
            enabled: true,
            marker: true,
            injectionPosition: 0,
            injectionDepth: 4,
            injectionOrder: 100,
            isSectionHeader: false,
          });
          insertedHistoryMarker = true;
        }
        ordered.push({
          identifier: lf.key,
          name: lf.name,
          role: 'system',
          content: val,
          enabled: true,
          marker: false,
          injectionPosition: 0,
          injectionDepth: 4,
          injectionOrder: 100,
          isSectionHeader: false,
        });
      }
    }
  }

  // Extract extensions.regex_scripts (including minDepth / maxDepth / substituteRegex)
  const regexScripts: RegexScript[] = [];
  const origins = new Set<string>();
  const ext = obj.extensions as Record<string, unknown> | undefined;
  if (ext && Array.isArray(ext.regex_scripts)) {
    for (const rs of ext.regex_scripts as Array<unknown>) {
      if (!rs || typeof rs !== 'object' || Array.isArray(rs)) continue;
      const rx = rs as Record<string, unknown>;
      const replaceString = String(rx.replaceString ?? '');
      extractOriginsFromText(replaceString, origins);
      regexScripts.push({
        id: typeof rx.id === 'string' ? rx.id : undefined,
        scriptName: String(rx.scriptName ?? 'Unnamed Regex'),
        findRegex: String(rx.findRegex ?? ''),
        replaceString,
        disabled: Boolean(rx.disabled),
        placement: parseRegexPlacement(rx.placement),
        trimStrings: Array.isArray(rx.trimStrings) ? rx.trimStrings.map(String) : undefined,
        markdownOnly: Boolean(rx.markdownOnly),
        promptOnly: Boolean(rx.promptOnly),
        runOnEdit: Boolean(rx.runOnEdit),
        minDepth: typeof rx.minDepth === 'number' ? rx.minDepth : null,
        maxDepth: typeof rx.maxDepth === 'number' ? rx.maxDepth : null,
        substituteRegex: typeof rx.substituteRegex === 'number' ? rx.substituteRegex : 0,
      });
    }
  }

  const tavernHelperScripts = extractTavernHelperScripts(
    ext?.tavern_helper ?? ext?.TavernHelper,
    origins,
  );

  // Preserve arbitrary custom extensions keys (and tavern_helper.variables) without duplicating scripts/regex_scripts
  let preservedExtensions: Record<string, unknown> | undefined;
  if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
    const extraExt: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(ext)) {
      if (k === 'regex_scripts' || k === 'tavern_helper' || k === 'TavernHelper') continue;
      extraExt[k] = v;
    }
    const rawTh = ext.tavern_helper ?? ext.TavernHelper;
    if (Array.isArray(rawTh)) {
      const varsTuple = rawTh.find(
        (entry) =>
          Array.isArray(entry) &&
          entry[0] === 'variables' &&
          entry[1] &&
          typeof entry[1] === 'object' &&
          !Array.isArray(entry[1]),
      ) as [string, Record<string, unknown>] | undefined;
      if (varsTuple) {
        extraExt.tavern_helper = { variables: { ...varsTuple[1] } };
      }
    } else if (rawTh && typeof rawTh === 'object') {
      const thObj = rawTh as Record<string, unknown>;
      if (thObj.variables && typeof thObj.variables === 'object' && !Array.isArray(thObj.variables)) {
        extraExt.tavern_helper = { variables: { ...(thObj.variables as Record<string, unknown>) } };
      }
    }
    if (Object.keys(extraExt).length > 0) preservedExtensions = extraExt;
  }

  const samplingMeta: Record<string, unknown> = {};
  for (const key of SAMPLING_KEYS) {
    if (key in obj) samplingMeta[key] = obj[key];
  }

  const name = opts?.name ?? 'Imported Preset';

  return {
    id: opts?.id ?? slugifyId(name),
    name,
    prompts: ordered,
    regexScripts,
    ...(preservedExtensions ? { extensions: preservedExtensions } : {}),
    resourceOrigins: origins.size ? [...origins] : undefined,
    tavernHelperScripts: tavernHelperScripts.length > 0 ? tavernHelperScripts : undefined,
    samplingMeta,
    importedAt: new Date().toISOString(),
  };
}

export interface PresetSlots {
  worldInfoBefore?: string;
  personaDescription?: string;
  charDescription?: string;
  charPersonality?: string;
  scenario?: string;
  worldInfoAfter?: string;
  dialogueExamples?: string;
}

export interface CompilePresetOptions {
  /** Optional EJS template renderer executed before macro evaluation on every prompt block */
  ejsRender?: (raw: string) => string;
}

export interface PositionedPromptBlock {
  text: string;
  depth: number;
  role: 'system' | 'user' | 'assistant';
  order: number;
  seq: number;
}

const IN_CHAT_ROLE_RANK: Record<'user' | 'assistant' | 'system', number> = {
  user: 0,
  assistant: 1,
  system: 2,
};

/**
 * SillyTavern official in-chat depth sorting rule:
 * 1. `depth` descending (deeper blocks first; depth 1 before user input, depth 0 after user input)
 * 2. Hard role grouping at the same depth: `user` -> `assistant` -> `system`
 * 3. `order` (`injection_order`) ascending within the same role
 * 4. Original insertion sequence ascending for stability
 */
export function compareInChatDepthBlocks(
  a: PositionedPromptBlock,
  b: PositionedPromptBlock,
): number {
  if (b.depth !== a.depth) return b.depth - a.depth;
  const roleDiff = IN_CHAT_ROLE_RANK[a.role] - IN_CHAT_ROLE_RANK[b.role];
  if (roleDiff !== 0) return roleDiff;
  if (a.order !== b.order) return a.order - b.order;
  return a.seq - b.seq;
}

export interface CompiledPreset {
  staticText: string;
  postHistoryText: string;
  /** Structured In-Chat (`injection_position === 1`) blocks sorted by official ST depth/role/order rules */
  depthBlocks: PositionedPromptBlock[];
  /** Relative (`injection_position === 0`) blocks positioned after `chatHistory` (PHI / JB / Prefill) */
  trailingPostBlocks: string[];
  variables: Record<string, string>;
  stats: {
    enabledCount: number;
    staticBlockCount: number;
    postHistoryBlockCount: number;
    prefillCount: number;
    staticChars: number;
    postHistoryChars: number;
  };
}

/**
 * Evaluates a parsed Preset in strict prompt_order sequence:
 * - Items before `chatHistory` (and injectionPosition === 0) compile into `staticText` (L1 SessionStart)
 * - Items with `injectionPosition === 1` compile into `depthBlocks`, ordered by `depth` desc,
 *   role (`user` -> `assistant` -> `system`), and `injectionOrder` asc.
 * - Relative items after `chatHistory` compile into `trailingPostBlocks` (placed AFTER depth 0 blocks).
 * - Enabled `role: "assistant"` items after `chatHistory` are bridged as structured continuation anchors.
 * - `setvar` / `getvar` state and optional EJS rendering flow seamlessly from top to bottom.
 */
export function compilePreset(
  preset: Preset,
  ctx: MacroContext,
  slots: PresetSlots = {},
  options: CompilePresetOptions = {},
): CompiledPreset {
  const staticBlocks: string[] = [];
  const depthBlocks: PositionedPromptBlock[] = [];
  const trailingPostBlocks: string[] = [];

  let afterChatHistory = false;
  let enabledCount = 0;
  let prefillCount = 0;
  let seq = 0;

  const renderBlock = (raw: string): string => {
    const afterEjs = options.ejsRender ? options.ejsRender(raw) : raw;
    return evaluateMacros(afterEjs, ctx).trim();
  };

  for (const item of preset.prompts) {
    if (!item.enabled || item.unused) continue;
    enabledCount += 1;

    if (item.marker) {
      if (item.identifier === 'chatHistory') {
        afterChatHistory = true;
        continue;
      }

      const slotValue = resolveSlot(item.identifier, slots);
      if (slotValue && slotValue.trim().length > 0) {
        const renderedSlot = renderBlock(slotValue);
        if (renderedSlot) {
          if (afterChatHistory) {
            trailingPostBlocks.push(renderedSlot);
          } else {
            staticBlocks.push(renderedSlot);
          }
        }
      }
      continue;
    }

    if (item.isSectionHeader) {
      continue;
    }

    const rendered = renderBlock(item.content);
    if (!rendered) continue;

    if (item.injectionPosition === 1) {
      depthBlocks.push({
        text: formatRoleTaggedBlock(item.role, rendered, false),
        depth: item.injectionDepth,
        role: item.role,
        order: item.injectionOrder,
        seq: seq++,
      });
    } else if (afterChatHistory) {
      if (item.role === 'assistant') {
        prefillCount += 1;
        trailingPostBlocks.push(formatRoleTaggedBlock('assistant', rendered, true));
      } else {
        trailingPostBlocks.push(formatRoleTaggedBlock(item.role, rendered, false));
      }
    } else {
      staticBlocks.push(rendered);
    }
  }

  // Official ST order: depth desc -> role (user -> assistant -> system) -> order asc -> seq asc
  depthBlocks.sort(compareInChatDepthBlocks);

  const postHistoryBlocks = [...depthBlocks.map((b) => b.text), ...trailingPostBlocks];
  const staticText = staticBlocks.join('\n\n');
  const postHistoryText = postHistoryBlocks.join('\n\n');

  return {
    staticText,
    postHistoryText,
    depthBlocks,
    trailingPostBlocks,
    variables: { ...ctx.vars },
    stats: {
      enabledCount,
      staticBlockCount: staticBlocks.length,
      postHistoryBlockCount: postHistoryBlocks.length,
      prefillCount,
      staticChars: staticText.length,
      postHistoryChars: postHistoryText.length,
    },
  };
}

function formatRoleTaggedBlock(
  _role: 'system' | 'user' | 'assistant',
  rendered: string,
  _isAfterHistoryPrefill: boolean,
): string {
  return rendered;
}

function resolveSlot(identifier: string, slots: PresetSlots): string | undefined {
  switch (identifier) {
    case 'worldInfoBefore':
      return slots.worldInfoBefore;
    case 'personaDescription':
      return slots.personaDescription;
    case 'charDescription':
      return slots.charDescription;
    case 'charPersonality':
      return slots.charPersonality;
    case 'scenario':
      return slots.scenario;
    case 'worldInfoAfter':
      return slots.worldInfoAfter;
    case 'dialogueExamples':
      return slots.dialogueExamples;
    default:
      return undefined;
  }
}

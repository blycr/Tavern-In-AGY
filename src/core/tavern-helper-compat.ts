import { normalizeScriptButtons } from './helper-scripts.js';
import { composeFindRegex, normalizeSubstituteRegex } from './regex-normalize.js';
import type { Preset, PresetPromptItem, RegexScript, TavernHelperScript } from './types.js';

export const SYSTEM_PROMPT_IDS = new Set(['main', 'nsfw', 'jailbreak', 'enhanceDefinitions']);
export const PLACEHOLDER_PROMPT_IDS = new Set([
  'worldInfoBefore',
  'personaDescription',
  'charDescription',
  'charPersonality',
  'scenario',
  'worldInfoAfter',
  'dialogueExamples',
  'chatHistory',
]);

export interface TavernRegex {
  id: string;
  script_name: string;
  enabled: boolean;
  scope?: 'global' | 'character';
  find_regex: string;
  replace_string: string;
  trim_strings: string[];
  source: {
    user_input: boolean;
    ai_output: boolean;
    slash_command: boolean;
    world_info: boolean;
    reasoning: boolean;
  };
  destination: {
    display: boolean;
    prompt: boolean;
  };
  run_on_edit: boolean;
  min_depth: number | null;
  max_depth: number | null;
}

export interface TavernPresetPrompt {
  id: string;
  name: string;
  enabled: boolean;
  position?:
    | { type: 'relative'; depth?: never; order?: never }
    | { type: 'in_chat'; depth: number; order: number };
  role: 'system' | 'user' | 'assistant';
  content?: string;
  extra?: Record<string, unknown>;
}

export interface TavernPresetSettings {
  max_context: number;
  max_completion_tokens: number;
  reply_count: number;
  should_stream: boolean;
  temperature: number;
  frequency_penalty: number;
  presence_penalty: number;
  repetition_penalty: number;
  top_p: number;
  min_p: number;
  top_k: number;
  top_a: number;
  seed: number;
  squash_system_messages: boolean;
  reasoning_effort: string;
  request_thoughts: boolean;
  request_images: boolean;
  enable_function_calling: boolean;
  enable_web_search: boolean;
  allow_sending_images: string;
  allow_sending_videos: boolean;
  character_name_prefix: string;
  wrap_user_messages_in_quotes: boolean;
  [extra: string]: unknown;
}

export interface TavernPreset {
  settings: TavernPresetSettings;
  prompts: TavernPresetPrompt[];
  prompts_unused: TavernPresetPrompt[];
  extensions: {
    regex_scripts?: TavernRegex[];
    tavern_helper?: {
      scripts: Record<string, unknown>[];
      variables: Record<string, unknown>;
    };
    [other: string]: unknown;
  };
}

export function isPresetSystemPrompt(prompt: { id?: string }): boolean {
  return typeof prompt?.id === 'string' && SYSTEM_PROMPT_IDS.has(prompt.id);
}

export function isPresetPlaceholderPrompt(prompt: { id?: string }): boolean {
  return typeof prompt?.id === 'string' && PLACEHOLDER_PROMPT_IDS.has(prompt.id);
}

export function isPresetNormalPrompt(prompt: { id?: string }): boolean {
  return !isPresetSystemPrompt(prompt) && !isPresetPlaceholderPrompt(prompt);
}

export function toTavernRegex(script: RegexScript, index = 0): TavernRegex {
  const placement = Array.isArray(script.placement) ? script.placement : [];
  return {
    id: script.id || `regex-${index}`,
    script_name: script.scriptName ?? '',
    enabled: !script.disabled,
    find_regex: script.findRegex ?? '',
    replace_string: script.replaceString ?? '',
    trim_strings: Array.isArray(script.trimStrings) ? [...script.trimStrings] : [],
    source: {
      user_input: placement.includes(1),
      ai_output: placement.includes(2),
      slash_command: placement.includes(3),
      world_info: placement.includes(5),
      reasoning: placement.includes(6),
    },
    destination: {
      display: Boolean(script.markdownOnly),
      prompt: Boolean(script.promptOnly),
    },
    run_on_edit: Boolean(script.runOnEdit),
    min_depth: typeof script.minDepth === 'number' ? script.minDepth : null,
    max_depth: typeof script.maxDepth === 'number' ? script.maxDepth : null,
  };
}

function generatePresetId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (typeof randomUuid === 'string' && randomUuid.length > 0) {
    return `preset-${randomUuid}`;
  }
  const entropy = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
  return `preset-${Date.now()}-${entropy}`;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function parseRegexPlacement(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item === 'number') {
      if (Number.isInteger(item)) out.push(item);
    } else if (typeof item === 'string' && item.trim() !== '') {
      const n = Number(item);
      if (Number.isInteger(n)) out.push(n);
    }
  }
  return out;
}

const SYNTHETIC_HELPER_ID_RE = /^script-\d+(?:#\d+)?$/;

function findUniqueHelperByName(
  list: readonly TavernHelperScript[],
  name: string,
): TavernHelperScript | undefined {
  if (!name) return undefined;
  const matches = list.filter((s) => Boolean(s.content) && s.name === name);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1 && new Set(matches.map((m) => m.content)).size === 1) {
    return matches[0];
  }
  return undefined;
}

export function fromTavernRegex(
  raw: Partial<TavernRegex> & Record<string, unknown>,
  fallback?: RegexScript,
): RegexScript {
  const obj = isPlainRecord(raw) ? raw : {};
  // Also tolerate native SillyTavern RegexScriptData & RP-Hub alias shapes (scriptName/name, findRegex/regex, replaceString/replacement)
  if ('findRegex' in obj || 'regex' in obj || (('scriptName' in obj || 'name' in obj) && !('script_name' in obj))) {
    const placement = Array.isArray(obj.placement) ? parseRegexPlacement(obj.placement) : fallback?.placement ?? [];
    const preserveLegacyWildcard =
      placement.length === 0 &&
      Boolean(fallback && !fallback.strictPlacement && fallback.placement.length === 0);
    const strictPlacement =
      placement.length === 0
        ? (preserveLegacyWildcard ? undefined : true)
        : undefined;
    const rawNativeName =
      obj.scriptName !== undefined && obj.scriptName !== null
        ? String(obj.scriptName)
        : obj.name !== undefined && obj.name !== null
          ? String(obj.name)
          : '';
    const nativeScriptName = rawNativeName || fallback?.scriptName || 'Unnamed Regex';
    const rawPattern = obj.findRegex ?? obj.regex;
    const findRegex =
      rawPattern !== undefined && rawPattern !== null
        ? composeFindRegex(rawPattern, obj.flags ?? obj.regexFlags)
        : (fallback?.findRegex ?? '');
    const replaceString =
      obj.replaceString !== undefined && obj.replaceString !== null
        ? String(obj.replaceString)
        : obj.replacement !== undefined && obj.replacement !== null
          ? String(obj.replacement)
          : (fallback?.replaceString ?? '');
    const disabled =
      obj.disabled !== undefined
        ? Boolean(obj.disabled)
        : obj.enabled !== undefined
          ? obj.enabled === false
          : Boolean(fallback?.disabled);
    const substituteRegex =
      obj.substituteRegex !== undefined
        ? normalizeSubstituteRegex(obj.substituteRegex)
        : (fallback?.substituteRegex ?? 0);
    return {
      id: typeof obj.id === 'string' ? obj.id : fallback?.id,
      scriptName: nativeScriptName,
      findRegex,
      replaceString,
      disabled,
      placement,
      strictPlacement,
      trimStrings: Array.isArray(obj.trimStrings) ? obj.trimStrings.map(String) : fallback?.trimStrings,
      markdownOnly: obj.markdownOnly !== undefined ? Boolean(obj.markdownOnly) : Boolean(fallback?.markdownOnly),
      promptOnly: obj.promptOnly !== undefined ? Boolean(obj.promptOnly) : Boolean(fallback?.promptOnly),
      runOnEdit: obj.runOnEdit !== undefined ? Boolean(obj.runOnEdit) : fallback?.runOnEdit,
      minDepth: typeof obj.minDepth === 'number' ? obj.minDepth : obj.minDepth === null ? null : (fallback?.minDepth ?? null),
      maxDepth: typeof obj.maxDepth === 'number' ? obj.maxDepth : obj.maxDepth === null ? null : (fallback?.maxDepth ?? null),
      substituteRegex,
    };
  }

  const hasSource = isPlainRecord(obj.source);
  const src: Record<string, unknown> = hasSource ? (obj.source as Record<string, unknown>) : {};
  const dest: Record<string, unknown> = isPlainRecord(obj.destination)
    ? (obj.destination as Record<string, unknown>)
    : {};
  let placement: number[];
  if (hasSource) {
    placement = [];
    if (src.user_input) placement.push(1);
    if (src.ai_output) placement.push(2);
    if (src.slash_command) placement.push(3);
    if (src.world_info) placement.push(5);
    if (src.reasoning) placement.push(6);
  } else {
    placement = fallback?.placement ? [...fallback.placement] : [];
  }

  const preserveLegacyWildcard =
    placement.length === 0 &&
    Boolean(fallback && !fallback.strictPlacement && fallback.placement.length === 0);
  const strictPlacement =
    placement.length === 0
      ? (preserveLegacyWildcard ? undefined : true)
      : undefined;

  const rawId = typeof obj.id === 'string' && obj.id ? obj.id : undefined;
  const isSyntheticSlotId = Boolean(rawId && fallback && !fallback.id && /^regex-\d+$/.test(rawId));
  const id = isSyntheticSlotId ? undefined : (rawId ?? fallback?.id);
  const rawScriptName = obj.script_name !== undefined && obj.script_name !== null ? String(obj.script_name) : '';
  const scriptName = rawScriptName || fallback?.scriptName || (id ? `未命名-${id}` : 'Unnamed Regex');
  const trimStrings = Array.isArray(obj.trim_strings)
    ? (obj.trim_strings.length === 0 && fallback && fallback.trimStrings === undefined
        ? undefined
        : obj.trim_strings.map(String))
    : fallback?.trimStrings;
  const runOnEdit =
    obj.run_on_edit !== undefined
      ? (obj.run_on_edit === false && fallback && fallback.runOnEdit === undefined ? undefined : Boolean(obj.run_on_edit))
      : fallback?.runOnEdit;

  return {
    id,
    scriptName,
    findRegex: String(obj.find_regex ?? fallback?.findRegex ?? ''),
    replaceString: String(obj.replace_string ?? fallback?.replaceString ?? ''),
    disabled: obj.enabled !== undefined ? !obj.enabled : Boolean(fallback?.disabled),
    placement,
    strictPlacement,
    trimStrings,
    markdownOnly: dest.display !== undefined ? Boolean(dest.display) : Boolean(fallback?.markdownOnly),
    promptOnly: dest.prompt !== undefined ? Boolean(dest.prompt) : Boolean(fallback?.promptOnly),
    runOnEdit,
    minDepth: typeof obj.min_depth === 'number' ? obj.min_depth : obj.min_depth === null ? null : (fallback?.minDepth ?? null),
    maxDepth: typeof obj.max_depth === 'number' ? obj.max_depth : obj.max_depth === null ? null : (fallback?.maxDepth ?? null),
    substituteRegex: fallback?.substituteRegex ?? 0,
  };
}

export function convertTavernRegexList(
  rawList: readonly unknown[],
  existing: readonly RegexScript[] = [],
): RegexScript[] {
  const byId = new Map<string, RegexScript>();
  const bySlot = new Map<string, RegexScript>();
  existing.forEach((r, idx) => {
    if (r.id) byId.set(r.id, r);
    else bySlot.set(`regex-${idx}`, r);
  });
  const out: RegexScript[] = [];
  rawList.forEach((item, idx) => {
    if (!isPlainRecord(item)) return;
    const id = typeof item.id === 'string' && item.id ? item.id : undefined;
    let fallback: RegexScript | undefined;
    if (id) {
      fallback = byId.get(id) ?? bySlot.get(id);
    } else {
      const slotCandidate = bySlot.get(`regex-${idx}`);
      if (slotCandidate) {
        const rawFind =
          typeof item.find_regex === 'string'
            ? item.find_regex
            : typeof item.findRegex === 'string'
              ? item.findRegex
              : undefined;
        const rawName =
          typeof item.script_name === 'string'
            ? item.script_name
            : typeof item.scriptName === 'string'
              ? item.scriptName
              : undefined;
        if (rawFind === slotCandidate.findRegex && rawName === slotCandidate.scriptName) {
          fallback = slotCandidate;
        }
      }
    }
    out.push(fromTavernRegex(item as Partial<TavernRegex> & Record<string, unknown>, fallback));
  });
  return out;
}

function isEmptyOrBool(val: unknown): boolean {
  return (
    val === null ||
    val === undefined ||
    typeof val === 'boolean' ||
    (typeof val === 'string' && val.trim() === '')
  );
}

function numOr(val: unknown, def: number): number {
  if (isEmptyOrBool(val)) return def;
  const n = Number(val);
  return Number.isFinite(n) ? n : def;
}

function namesBehaviorToPrefix(val: unknown): string {
  if (isEmptyOrBool(val)) return 'none';
  if (typeof val === 'string' && ['none', 'default', 'completion', 'content'].includes(val)) return val;
  const n = Number(val);
  if (n === 0) return 'default';
  if (n === 1) return 'completion';
  if (n === 2) return 'content';
  return 'none';
}

function prefixToNamesBehavior(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val === 'default') return 0;
  if (val === 'completion') return 1;
  if (val === 'content') return 2;
  return -1;
}

export function defaultTavernPresetSettings(meta: Record<string, unknown> = {}): TavernPresetSettings {
  return {
    max_context: numOr(meta.openai_max_context ?? meta.max_context, 200000),
    max_completion_tokens: numOr(meta.openai_max_tokens ?? meta.max_completion_tokens, 4096),
    reply_count: numOr(meta.n ?? meta.reply_count, 1),
    should_stream: Boolean(meta.stream_openai ?? meta.should_stream ?? true),
    temperature: numOr(meta.temperature ?? meta.temp_openai, 1),
    frequency_penalty: numOr(meta.frequency_penalty ?? meta.freq_pen_openai, 0),
    presence_penalty: numOr(meta.presence_penalty ?? meta.pres_pen_openai, 0),
    repetition_penalty: numOr(meta.repetition_penalty ?? meta.repetition_penalty_openai, 1),
    top_p: numOr(meta.top_p ?? meta.top_p_openai, 1),
    min_p: numOr(meta.min_p ?? meta.min_p_openai, 0),
    top_k: numOr(meta.top_k ?? meta.top_k_openai, 0),
    top_a: numOr(meta.top_a ?? meta.top_a_openai, 0),
    seed: numOr(meta.seed, -1),
    squash_system_messages: Boolean(meta.squash_system_messages ?? false),
    reasoning_effort: String(meta.reasoning_effort ?? 'auto'),
    request_thoughts: Boolean(meta.show_thoughts ?? meta.request_thoughts ?? false),
    request_images: Boolean(meta.request_images ?? false),
    enable_function_calling: Boolean(meta.function_calling ?? meta.enable_function_calling ?? false),
    enable_web_search: Boolean(meta.enable_web_search ?? false),
    allow_sending_images: String(
      meta.allow_sending_images ?? (meta.image_inlining ? (meta.inline_image_quality ?? 'auto') : 'disabled'),
    ),
    allow_sending_videos: Boolean(meta.video_inlining ?? meta.allow_sending_videos ?? false),
    character_name_prefix: namesBehaviorToPrefix(meta.character_name_prefix ?? meta.names_behavior),
    wrap_user_messages_in_quotes: Boolean(meta.wrap_in_quotes ?? meta.wrap_user_messages_in_quotes ?? false),
  };
}

export const DEFAULT_TAVERN_PRESET: TavernPreset = {
  settings: defaultTavernPresetSettings({}),
  prompts: [
    { id: 'main', name: 'Main Prompt', enabled: true, role: 'system', content: '' },
    { id: 'worldInfoBefore', name: 'World Info (before)', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'personaDescription', name: 'Persona Description', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'charDescription', name: 'Char Description', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'charPersonality', name: 'Char Personality', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'scenario', name: 'Scenario', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'enhanceDefinitions', name: 'Enhance Definitions', enabled: false, role: 'system', content: '' },
    { id: 'nsfw', name: 'Auxiliary Prompt', enabled: true, role: 'system', content: '' },
    { id: 'worldInfoAfter', name: 'World Info (after)', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'dialogueExamples', name: 'Chat Examples', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'chatHistory', name: 'Chat History', enabled: true, role: 'system', position: { type: 'relative' } },
    { id: 'jailbreak', name: 'Post-History Instructions', enabled: true, role: 'system', content: '' },
  ],
  prompts_unused: [],
  extensions: {
    regex_scripts: [],
    tavern_helper: { scripts: [], variables: {} },
  },
};

export function toTavernPresetPrompt(item: PresetPromptItem): TavernPresetPrompt {
  const isPlaceholder = item.marker || PLACEHOLDER_PROMPT_IDS.has(item.identifier);
  const isSystem = !isPlaceholder && SYSTEM_PROMPT_IDS.has(item.identifier);
  const out: TavernPresetPrompt = {
    id: item.identifier,
    name: item.name,
    enabled: Boolean(item.enabled),
    role: item.role === 'user' || item.role === 'assistant' ? item.role : 'system',
  };
  if (!isSystem) {
    out.position =
      item.injectionPosition === 1
        ? {
            type: 'in_chat',
            depth: typeof item.injectionDepth === 'number' ? item.injectionDepth : 4,
            order: typeof item.injectionOrder === 'number' ? item.injectionOrder : 100,
          }
        : { type: 'relative' };
  }
  if (!isPlaceholder) {
    out.content = item.content ?? '';
  }
  if (item.extra && typeof item.extra === 'object' && Object.keys(item.extra).length > 0) {
    out.extra = { ...item.extra };
  }
  return out;
}

export function fromTavernPresetPrompt(
  raw: Partial<TavernPresetPrompt> & Record<string, unknown>,
  fallback?: PresetPromptItem,
  unused?: boolean,
): PresetPromptItem {
  const obj = isPlainRecord(raw) ? raw : {};
  const id = String(obj.id ?? obj.identifier ?? fallback?.identifier ?? `prompt-${Math.random().toString(36).slice(2, 8)}`);
  const isPlaceholder =
    obj.marker !== undefined
      ? Boolean(obj.marker) || PLACEHOLDER_PROMPT_IDS.has(id)
      : Boolean(fallback?.marker) || PLACEHOLDER_PROMPT_IDS.has(id);
  const roleRaw = String(obj.role ?? fallback?.role ?? 'system');
  const role: 'system' | 'user' | 'assistant' =
    roleRaw === 'user' || roleRaw === 'assistant' ? roleRaw : 'system';
  const content = isPlaceholder
    ? ''
    : typeof obj.content === 'string'
      ? obj.content
      : (fallback?.content ?? '');

  let injectionPosition = fallback?.injectionPosition ?? 0;
  let injectionDepth = fallback?.injectionDepth ?? 4;
  let injectionOrder = fallback?.injectionOrder ?? 100;

  const pos = obj.position as { type?: string; depth?: number; order?: number } | undefined;
  if (pos && typeof pos === 'object' && !Array.isArray(pos)) {
    if (pos.type === 'in_chat') {
      injectionPosition = 1;
      if (typeof pos.depth === 'number') injectionDepth = pos.depth;
      if (typeof pos.order === 'number') injectionOrder = pos.order;
    } else {
      injectionPosition = 0;
    }
  } else if (typeof obj.injection_position === 'number') {
    injectionPosition = obj.injection_position;
    if (typeof obj.injection_depth === 'number') injectionDepth = obj.injection_depth;
    if (typeof obj.injection_order === 'number') injectionOrder = obj.injection_order;
  }

  const rawExtra = obj.extra && typeof obj.extra === 'object' && !Array.isArray(obj.extra)
    ? { ...(obj.extra as Record<string, unknown>) }
    : fallback?.extra
      ? { ...fallback.extra }
      : undefined;
  const resolvedUnused = unused !== undefined ? unused : fallback?.unused;

  return {
    identifier: id,
    name: String(obj.name ?? fallback?.name ?? id),
    role,
    content,
    enabled: resolvedUnused ? false : obj.enabled !== undefined ? Boolean(obj.enabled) : (fallback?.enabled ?? true),
    marker: isPlaceholder,
    injectionPosition,
    injectionDepth,
    injectionOrder,
    isSectionHeader: !isPlaceholder && content.trim().length === 0,
    forbidOverrides: obj.forbid_overrides !== undefined ? Boolean(obj.forbid_overrides) : fallback?.forbidOverrides,
    ...(resolvedUnused ? { unused: true } : {}),
    ...(rawExtra && Object.keys(rawExtra).length > 0 ? { extra: rawExtra } : {}),
  };
}

export function toTavernPreset(preset: Preset, opts?: { includeHelperScriptContents?: boolean }): TavernPreset {
  const activePrompts: TavernPresetPrompt[] = [];
  const unusedPrompts: TavernPresetPrompt[] = [];
  for (const item of preset.prompts) {
    if (item.unused) unusedPrompts.push(toTavernPresetPrompt(item));
    else activePrompts.push(toTavernPresetPrompt(item));
  }

  const customExt: Record<string, unknown> = {};
  let storedThVars: Record<string, unknown> = {};
  if (preset.extensions && typeof preset.extensions === 'object') {
    for (const [k, v] of Object.entries(preset.extensions)) {
      if (k === 'regex_scripts') continue;
      if (k === 'tavern_helper' && v && typeof v === 'object' && !Array.isArray(v)) {
        const thObj = v as Record<string, unknown>;
        if (thObj.variables && typeof thObj.variables === 'object' && !Array.isArray(thObj.variables)) {
          storedThVars = { ...(thObj.variables as Record<string, unknown>) };
        }
        continue;
      }
      customExt[k] = v;
    }
  }

  return {
    settings: defaultTavernPresetSettings(preset.samplingMeta),
    prompts: activePrompts,
    prompts_unused: unusedPrompts,
    extensions: {
      ...customExt,
      regex_scripts: (preset.regexScripts ?? []).map((r, i) => toTavernRegex(r, i)),
      tavern_helper: {
        scripts: (preset.tavernHelperScripts ?? []).map((s) => ({
          id: s.id,
          type: 'script',
          name: s.name,
          enabled: s.enabled,
          content: opts?.includeHelperScriptContents ? s.content : '',
          ...(s.info !== undefined ? { info: s.info } : {}),
          ...(s.data !== undefined ? { data: s.data } : {}),
          ...(s.button ? { button: s.button } : {}),
        })),
        variables: storedThVars,
      },
    },
  };
}

export function fromTavernPreset(
  raw: Partial<TavernPreset> & Record<string, unknown>,
  base?: Preset,
  opts?: { id?: string; name?: string; fallbackHelperScripts?: TavernHelperScript[] },
): Preset {
  const existingPromptMap = new Map<string, PresetPromptItem>();
  for (const p of base?.prompts ?? []) {
    existingPromptMap.set(p.identifier, p);
  }

  // Handle native ST OpenAI format (`prompt_order` + `prompts` with `identifier`) as well
  const rawPrompts: Array<Record<string, unknown>> | null = Array.isArray(raw.prompts)
    ? (raw.prompts as unknown[]).filter(isPlainRecord)
    : null;
  const rawUnused: Array<Record<string, unknown>> = Array.isArray(raw.prompts_unused)
    ? (raw.prompts_unused as unknown[]).filter(isPlainRecord)
    : [];
  const rawPromptOrder: Array<Record<string, unknown>> | null = Array.isArray(raw.prompt_order)
    ? (raw.prompt_order as unknown[]).filter(isPlainRecord)
    : null;

  let prompts: PresetPromptItem[] = base?.prompts ? [...base.prompts] : [];
  if (rawPrompts) {
    const usedIds = new Set<string>();
    const allocateUniqueId = (baseKey: string): string => {
      if (!baseKey) return `prompt-${Math.random().toString(36).slice(2, 8)}`;
      if (!usedIds.has(baseKey)) {
        usedIds.add(baseKey);
        return baseKey;
      }
      // Deduplicate repeated normal prompt IDs while keeping system/placeholder IDs unique
      let n = 2;
      while (usedIds.has(`${baseKey}-${n}`)) n++;
      const dedup = `${baseKey}-${n}`;
      usedIds.add(dedup);
      return dedup;
    };

    if (rawPromptOrder && rawPromptOrder.length > 0) {
      const targetOrder =
        rawPromptOrder.find((po) => po.character_id === 100001 && Array.isArray(po.order) && po.order.length > 0) ??
        [...rawPromptOrder].reverse().find((po) => Array.isArray(po.order) && po.order.length > 0) ??
        rawPromptOrder[rawPromptOrder.length - 1];
      const orderEntries = Array.isArray(targetOrder?.order)
        ? targetOrder.order.filter(isPlainRecord)
        : [];
      const byId = new Map<string, Record<string, unknown>>();
      for (const item of rawPrompts) {
        const key = String(item.identifier ?? item.id ?? '');
        if (key) byId.set(key, item);
      }
      const ordered: PresetPromptItem[] = [];
      const seen = new Set<string>();
      for (const entry of orderEntries) {
        const key = String(entry.identifier ?? '');
        const item = byId.get(key);
        if (!item || seen.has(key)) continue;
        seen.add(key);
        usedIds.add(key);
        ordered.push(fromTavernPresetPrompt({ ...item, enabled: Boolean(entry.enabled) }, existingPromptMap.get(key), false));
      }
      for (const item of rawPrompts) {
        const key = String(item.identifier ?? item.id ?? '');
        if (!key || seen.has(key)) continue;
        seen.add(key);
        usedIds.add(key);
        const isUnused = orderEntries.length > 0;
        ordered.push(
          fromTavernPresetPrompt(
            { ...item, enabled: isUnused ? false : (item.enabled !== undefined ? Boolean(item.enabled) : undefined) },
            existingPromptMap.get(key),
            isUnused,
          ),
        );
      }
      prompts = ordered;
    } else {
      const mapped: PresetPromptItem[] = [];
      for (const item of rawPrompts) {
        const rawKey = String(item.id ?? item.identifier ?? '');
        const isSysOrPh = SYSTEM_PROMPT_IDS.has(rawKey) || PLACEHOLDER_PROMPT_IDS.has(rawKey);
        if (isSysOrPh && usedIds.has(rawKey)) continue;
        const uniqueKey = allocateUniqueId(rawKey);
        mapped.push(
          fromTavernPresetPrompt(
            uniqueKey !== rawKey ? { ...item, id: uniqueKey, identifier: uniqueKey } : item,
            existingPromptMap.get(rawKey),
            false,
          ),
        );
      }
      for (const item of rawUnused) {
        const rawKey = String(item.id ?? item.identifier ?? '');
        if (rawKey && usedIds.has(rawKey)) continue;
        const uniqueKey = allocateUniqueId(rawKey);
        mapped.push(
          fromTavernPresetPrompt(
            uniqueKey !== rawKey ? { ...item, id: uniqueKey, identifier: uniqueKey, enabled: false } : { ...item, enabled: false },
            existingPromptMap.get(rawKey),
            true,
          ),
        );
      }
      prompts = mapped;
    }
  }

  // Regex scripts & arbitrary extensions preservation
  let regexScripts: RegexScript[] = base?.regexScripts ? [...base.regexScripts] : [];
  let tavernHelperScripts: TavernHelperScript[] | undefined = base?.tavernHelperScripts;
  const ext = raw.extensions as Record<string, unknown> | undefined;
  // When raw.extensions is explicitly passed, honor key deletions (do not resurrect deleted custom keys from base).
  const nextExtensions: Record<string, unknown> =
    ext && typeof ext === 'object' && !Array.isArray(ext) ? {} : { ...(base?.extensions ?? {}) };

  if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
    if (Array.isArray(ext.regex_scripts)) {
      regexScripts = convertTavernRegexList(ext.regex_scripts, base?.regexScripts ?? []);
    }
    for (const [k, v] of Object.entries(ext)) {
      if (k === 'regex_scripts' || k === 'tavern_helper' || k === 'TavernHelper') continue;
      nextExtensions[k] = v;
    }

    const rawTh = ext.tavern_helper ?? ext.TavernHelper;
    if (rawTh !== undefined) {
      let rawVars: Record<string, unknown> | undefined;
      let rawScripts: unknown[] | undefined;
      if (Array.isArray(rawTh)) {
        const varsTuple = rawTh.find(
          (entry) => Array.isArray(entry) && entry[0] === 'variables' && isPlainRecord(entry[1]),
        ) as [string, Record<string, unknown>] | undefined;
        if (varsTuple) rawVars = varsTuple[1];
        const scriptsTuple = rawTh.find(
          (entry) => Array.isArray(entry) && entry[0] === 'scripts' && Array.isArray(entry[1]),
        ) as [string, unknown[]] | undefined;
        if (scriptsTuple) rawScripts = scriptsTuple[1];
      } else if (isPlainRecord(rawTh)) {
        if (isPlainRecord(rawTh.variables)) {
          rawVars = rawTh.variables;
        }
        if (Array.isArray(rawTh.scripts)) {
          rawScripts = rawTh.scripts;
        }
      }

      if (rawVars !== undefined) {
        const vars = { ...rawVars };
        if (Object.keys(vars).length > 0) {
          nextExtensions.tavern_helper = { variables: vars };
        }
      } else if (base?.extensions?.tavern_helper) {
        nextExtensions.tavern_helper = base.extensions.tavern_helper;
      }

      // Preserve helper scripts across toggles, clears, edits, and clones:
      // empty array explicitly clears; non-empty stubs (`content: ''`) backfill content from base then fallbackHelperScripts.
      if (rawScripts !== undefined) {
        if (rawScripts.length === 0) {
          tavernHelperScripts = [];
        } else {
          try {
            const parsed = parseHelperScriptImportJson(
              rawScripts,
              opts?.name ?? base?.name ?? 'Preset Script',
              { allowEmptyContent: true, preserveMissingId: true },
            );
            const baseScripts = (base?.tavernHelperScripts ?? []).filter((s) => Boolean(s.content));
            const fallbackScripts = (opts?.fallbackHelperScripts ?? []).filter((s) => Boolean(s.content));
            tavernHelperScripts = parsed.map((sc) => {
              if (sc.content) return sc;
              const isExplicitNonSyntheticId = Boolean(sc.id && !SYNTHETIC_HELPER_ID_RE.test(sc.id));
              const matched =
                // 1. Exact (id && name) pair: base first, then fallbackHelperScripts
                (sc.id && sc.name
                  ? baseScripts.find((bs) => bs.id === sc.id && bs.name === sc.name) ??
                    fallbackScripts.find((fs) => fs.id === sc.id && fs.name === sc.name)
                  : undefined) ??
                // 2. Non-synthetic explicit id: base first, then fallbackHelperScripts
                (isExplicitNonSyntheticId
                  ? baseScripts.find((bs) => bs.id === sc.id) ??
                    fallbackScripts.find((fs) => fs.id === sc.id)
                  : undefined) ??
                // 3. Unique name: base first, then fallbackHelperScripts
                findUniqueHelperByName(baseScripts, sc.name) ??
                findUniqueHelperByName(fallbackScripts, sc.name);
              if (!matched) return sc;
              const nextScript: TavernHelperScript = { ...sc, content: matched.content };
              if (nextScript.id === undefined && matched.id !== undefined) {
                nextScript.id = matched.id;
              }
              return nextScript;
            });
          } catch {
            // ignore completely invalid script entries
          }
        }
      }
    }
  }

  // Full sampling & generation settings round-trip (all 23 TavernPresetSettings fields)
  // Legacy *_openai aliases are applied BEFORE canonical keys so modifying `temperature` etc. is never overwritten by stale aliases,
  // and updating canonical keys clears stale legacy aliases so read-back never resurrects old values.
  const samplingMeta: Record<string, unknown> = { ...(base?.samplingMeta ?? {}) };
  const baseDefaults = base ? defaultTavernPresetSettings(base.samplingMeta) : null;
  const s = (isPlainRecord(raw.settings) ? raw.settings : raw) as Record<string, unknown>;
  const hasBaseKey = (toKey: string, aliases: readonly string[]) =>
    toKey in samplingMeta || aliases.some((a) => a in samplingMeta);
  const mapNum = (
    fromKey: string,
    toKey: string,
    settingsKey: keyof TavernPresetSettings,
    staleAliases: readonly string[] = [],
  ) => {
    const val = s[fromKey];
    if (typeof val === 'number' && Number.isFinite(val)) {
      if (baseDefaults && !hasBaseKey(toKey, staleAliases) && val === baseDefaults[settingsKey]) {
        return;
      }
      samplingMeta[toKey] = val;
      for (const alias of staleAliases) delete samplingMeta[alias];
    }
  };
  const mapBool = (
    fromKey: string,
    toKey: string,
    settingsKey: keyof TavernPresetSettings,
    staleAliases: readonly string[] = [],
  ) => {
    const val = s[fromKey];
    if (typeof val === 'boolean') {
      if (baseDefaults && !hasBaseKey(toKey, staleAliases) && val === baseDefaults[settingsKey]) {
        return;
      }
      samplingMeta[toKey] = val;
      for (const alias of staleAliases) delete samplingMeta[alias];
    }
  };
  const mapStr = (
    fromKey: string,
    toKey: string,
    settingsKey: keyof TavernPresetSettings,
    staleAliases: readonly string[] = [],
  ) => {
    const val = s[fromKey];
    if (typeof val === 'string') {
      if (baseDefaults && !hasBaseKey(toKey, staleAliases) && val === baseDefaults[settingsKey]) {
        return;
      }
      samplingMeta[toKey] = val;
      for (const alias of staleAliases) delete samplingMeta[alias];
    }
  };
  mapNum('temp_openai', 'temperature', 'temperature', ['temp_openai']);
  mapNum('temperature', 'temperature', 'temperature', ['temp_openai']);
  mapNum('top_p_openai', 'top_p', 'top_p', ['top_p_openai']);
  mapNum('top_p', 'top_p', 'top_p', ['top_p_openai']);
  mapNum('top_k_openai', 'top_k', 'top_k', ['top_k_openai']);
  mapNum('top_k', 'top_k', 'top_k', ['top_k_openai']);
  mapNum('top_a_openai', 'top_a', 'top_a', ['top_a_openai']);
  mapNum('top_a', 'top_a', 'top_a', ['top_a_openai']);
  mapNum('min_p_openai', 'min_p', 'min_p', ['min_p_openai']);
  mapNum('min_p', 'min_p', 'min_p', ['min_p_openai']);
  mapNum('freq_pen_openai', 'frequency_penalty', 'frequency_penalty', ['freq_pen_openai']);
  mapNum('frequency_penalty', 'frequency_penalty', 'frequency_penalty', ['freq_pen_openai']);
  mapNum('pres_pen_openai', 'presence_penalty', 'presence_penalty', ['pres_pen_openai']);
  mapNum('presence_penalty', 'presence_penalty', 'presence_penalty', ['pres_pen_openai']);
  mapNum('repetition_penalty_openai', 'repetition_penalty', 'repetition_penalty', ['repetition_penalty_openai']);
  mapNum('repetition_penalty', 'repetition_penalty', 'repetition_penalty', ['repetition_penalty_openai']);
  mapNum('openai_max_context', 'openai_max_context', 'max_context', ['max_context']);
  mapNum('max_context', 'openai_max_context', 'max_context', ['max_context']);
  mapNum('openai_max_tokens', 'openai_max_tokens', 'max_completion_tokens', ['max_completion_tokens']);
  mapNum('max_completion_tokens', 'openai_max_tokens', 'max_completion_tokens', ['max_completion_tokens']);
  mapNum('seed', 'seed', 'seed');
  mapNum('n', 'n', 'reply_count', ['reply_count']);
  mapNum('reply_count', 'n', 'reply_count', ['reply_count']);
  mapBool('stream_openai', 'stream_openai', 'should_stream', ['should_stream']);
  mapBool('should_stream', 'stream_openai', 'should_stream', ['should_stream']);
  mapBool('squash_system_messages', 'squash_system_messages', 'squash_system_messages');
  mapStr('reasoning_effort', 'reasoning_effort', 'reasoning_effort');
  mapBool('show_thoughts', 'show_thoughts', 'request_thoughts', ['request_thoughts']);
  mapBool('request_thoughts', 'show_thoughts', 'request_thoughts', ['request_thoughts']);
  mapBool('request_images', 'request_images', 'request_images');
  mapBool('function_calling', 'function_calling', 'enable_function_calling', ['enable_function_calling']);
  mapBool('enable_function_calling', 'function_calling', 'enable_function_calling', ['enable_function_calling']);
  mapBool('enable_web_search', 'enable_web_search', 'enable_web_search');
  mapBool('video_inlining', 'video_inlining', 'allow_sending_videos', ['allow_sending_videos']);
  mapBool('allow_sending_videos', 'video_inlining', 'allow_sending_videos', ['allow_sending_videos']);
  mapBool('wrap_in_quotes', 'wrap_in_quotes', 'wrap_user_messages_in_quotes', ['wrap_user_messages_in_quotes']);
  mapBool('wrap_user_messages_in_quotes', 'wrap_in_quotes', 'wrap_user_messages_in_quotes', ['wrap_user_messages_in_quotes']);

  if (typeof s.allow_sending_images === 'string') {
    const unchangedImplicit =
      baseDefaults &&
      !('allow_sending_images' in samplingMeta) &&
      !('image_inlining' in samplingMeta) &&
      s.allow_sending_images === baseDefaults.allow_sending_images;
    const unchangedDerived =
      baseDefaults &&
      !('allow_sending_images' in samplingMeta) &&
      'image_inlining' in samplingMeta &&
      s.allow_sending_images === baseDefaults.allow_sending_images;
    if (!unchangedImplicit && !unchangedDerived) {
      samplingMeta.allow_sending_images = s.allow_sending_images;
      samplingMeta.image_inlining = s.allow_sending_images !== 'disabled';
      if (s.allow_sending_images !== 'disabled') {
        samplingMeta.inline_image_quality = s.allow_sending_images;
      } else {
        delete samplingMeta.inline_image_quality;
      }
    }
  } else if (typeof s.image_inlining === 'boolean') {
    samplingMeta.image_inlining = s.image_inlining;
    delete samplingMeta.allow_sending_images;
    if (typeof s.inline_image_quality === 'string') {
      samplingMeta.inline_image_quality = s.inline_image_quality;
    } else if (!s.image_inlining) {
      delete samplingMeta.inline_image_quality;
    }
  }

  if (s.character_name_prefix !== undefined) {
    const nextPrefix = namesBehaviorToPrefix(s.character_name_prefix);
    const unchangedNames =
      baseDefaults &&
      !('character_name_prefix' in samplingMeta) &&
      nextPrefix === baseDefaults.character_name_prefix;
    if (!unchangedNames) {
      samplingMeta.character_name_prefix = nextPrefix;
      samplingMeta.names_behavior = prefixToNamesBehavior(s.character_name_prefix);
    }
  } else if (s.names_behavior !== undefined) {
    const nextPrefix = namesBehaviorToPrefix(s.names_behavior);
    samplingMeta.names_behavior = prefixToNamesBehavior(s.names_behavior);
    samplingMeta.character_name_prefix = nextPrefix;
  }

  return {
    id: opts?.id ?? base?.id ?? generatePresetId(),
    name: opts?.name ?? base?.name ?? 'Imported Preset',
    prompts,
    regexScripts,
    ...(Object.keys(nextExtensions).length > 0 ? { extensions: nextExtensions } : {}),
    resourceOrigins: base?.resourceOrigins,
    tavernHelperScripts,
    samplingMeta,
    importedAt: base?.importedAt ?? new Date().toISOString(),
  };
}

function isHelperScriptRecord(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if ('prompts' in obj || 'prompt_order' in obj || 'main_prompt' in obj) return false;
  if ('findRegex' in obj || 'find_regex' in obj) return false;
  if (obj.type === 'script' && typeof obj.content === 'string') return true;
  if (obj.type === 'folder' && (Array.isArray(obj.scripts) || Array.isArray(obj.children))) return true;
  const hasExplicitScriptMarker = 'button' in obj || 'info' in obj;
  const looksLikePromptOrLore =
    'identifier' in obj ||
    'role' in obj ||
    'keys' in obj ||
    'uid' in obj ||
    'entries' in obj;
  if (looksLikePromptOrLore && !hasExplicitScriptMarker) return false;
  if (typeof obj.content === 'string' && ('button' in obj || 'enabled' in obj) && typeof obj.name === 'string') {
    return true;
  }
  return false;
}

export function isHelperScriptImportJson(raw: unknown): boolean {
  if (Array.isArray(raw)) {
    if (raw.length === 0) return false;
    // Tuple format [["scripts", [...]]]
    if (raw.some((e) => Array.isArray(e) && e[0] === 'scripts' && Array.isArray(e[1]))) return true;
    return raw.every(isHelperScriptRecord);
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (isHelperScriptRecord(obj)) return true;
    if (!('prompts' in obj) && !('prompt_order' in obj) && Array.isArray(obj.scripts) && obj.scripts.length > 0) {
      return obj.scripts.some(isHelperScriptRecord);
    }
  }
  return false;
}

export function parseHelperScriptImportJson(
  raw: unknown,
  fallbackName = 'Unnamed Script',
  opts?: { allowEmptyContent?: boolean; preserveMissingId?: boolean },
): TavernHelperScript[] {
  const out: TavernHelperScript[] = [];
  let nextIdx = 0;

  const walk = (list: unknown[], parentEnabled: boolean, depth: number): void => {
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
        walk(nested, itemEnabled, depth + 1);
        if (!payload.content) continue;
      }

      const content = typeof payload.content === 'string' ? payload.content : '';
      if (opts?.allowEmptyContent) {
        if (!content && !payload.name && !payload.id && !rec.id) continue;
      } else {
        if (!content.trim()) continue;
      }
      const id = [payload.id, rec.id].find((v): v is string => typeof v === 'string' && !!v.trim());
      const rawButton = payload.button as Record<string, unknown> | undefined;
      const info = typeof payload.info === 'string' ? payload.info : undefined;
      const dataObj = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
        ? (payload.data as Record<string, unknown>)
        : undefined;
      const resolvedId = id ?? (opts?.preserveMissingId ? undefined : `global-script-${Date.now()}-${idx}`);
      out.push({
        ...(resolvedId !== undefined ? { id: resolvedId } : {}),
        name: String(payload.name ?? fallbackName),
        content,
        enabled: itemEnabled,
        ...(info !== undefined ? { info } : {}),
        ...(dataObj ? { data: dataObj } : {}),
        ...(rawButton && typeof rawButton === 'object' && !Array.isArray(rawButton)
          ? {
              button: {
                enabled: rawButton.enabled !== false,
                buttons: normalizeScriptButtons(rawButton.buttons),
              },
            }
          : {}),
      });
    }
  };

  if (Array.isArray(raw)) {
    const scriptsTuple = raw.find(
      (entry) => Array.isArray(entry) && entry[0] === 'scripts' && Array.isArray(entry[1]),
    ) as [string, unknown[]] | undefined;
    walk(scriptsTuple ? scriptsTuple[1] : raw, true, 0);
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.scripts) && obj.type !== 'folder') {
      walk(obj.scripts, true, 0);
    } else {
      walk([obj], true, 0);
    }
  }

  if (out.length === 0) {
    throw new Error('文件中没有有效的酒馆助手脚本。');
  }
  return out;
}

import { z } from 'zod';
import type { RegexScript } from './types.js';
import { composeFindRegex, normalizeSubstituteRegex } from './regex-normalize.js';

const optionalId = z.string().optional();
const depth = z.number().int().nullable().optional();
const trimStrings = z.array(z.string()).nullish();
const flag = z.boolean().optional();
const scriptName = z.string().refine((name) => name.trim().length > 0);

const nativeRegexSchema = z.object({
  id: optionalId,
  scriptName: scriptName.optional(),
  name: scriptName.optional(),
  findRegex: z.string().optional(),
  regex: z.string().optional(),
  flags: z.string().optional(),
  regexFlags: z.string().optional(),
  replaceString: z.string().optional(),
  replacement: z.string().optional(),
  disabled: flag,
  enabled: flag,
  placement: z.array(z.number().int()).optional(),
  trimStrings,
  markdownOnly: flag,
  promptOnly: flag,
  runOnEdit: flag,
  minDepth: depth,
  maxDepth: depth,
  substituteRegex: z.union([z.number().int(), z.boolean()]).optional(),
});

// Placement values from SillyTavern's regex engine.
const helperSourcePlacements = [
  ['user_input', 1],
  ['ai_output', 2],
  ['slash_command', 3],
  ['world_info', 5],
  ['reasoning', 6],
] as const;

const helperRegexSchema = z.object({
  id: optionalId,
  script_name: scriptName,
  find_regex: z.string(),
  replace_string: z.string(),
  enabled: flag,
  source: z.object({
    user_input: flag,
    ai_output: flag,
    slash_command: flag,
    world_info: flag,
    reasoning: flag,
  }),
  destination: z.object({ display: flag, prompt: flag }),
  run_on_edit: flag,
  trim_strings: trimStrings,
  min_depth: depth,
  max_depth: depth,
});

function isRegexRecord(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return (
    'findRegex' in raw || 'find_regex' in raw || 'regex' in raw ||
    ('scriptName' in raw && ('replaceString' in raw || 'replacement' in raw)) ||
    ('name' in raw && 'replacement' in raw) ||
    ('script_name' in raw && 'replace_string' in raw)
  );
}

export function isRegexImportJson(raw: unknown): boolean {
  // Route malformed mixed arrays to the regex validator too, so it can identify the bad row.
  return Array.isArray(raw) ? raw.some(isRegexRecord) : isRegexRecord(raw);
}

export function isRegexSection(script: Pick<RegexScript, 'findRegex'>): boolean {
  return !script.findRegex?.trim();
}

export function parseRegexImportJson(raw: unknown): RegexScript[] {
  const rows = Array.isArray(raw) ? raw : [raw];
  if (!rows.length) throw new Error('正则文件中没有规则。');

  return rows.map((row, index) => {
    const error = (field?: PropertyKey) => new Error(
      `第 ${index + 1} 条正则的${field ? ` ${String(field)} 字段` : '数据格式'}无效。`,
    );
    if (!isRegexRecord(row)) throw error();

    if ('find_regex' in row || 'script_name' in row) {
      const parsed = helperRegexSchema.safeParse(row);
      if (!parsed.success) throw error(parsed.error.issues[0]?.path[0]);
      const rule = parsed.data;
      const placement = helperSourcePlacements
        .filter(([source]) => rule.source[source])
        .map(([, code]) => code);
      return {
        id: rule.id,
        scriptName: rule.script_name,
        findRegex: rule.find_regex,
        replaceString: rule.replace_string,
        disabled: rule.enabled === false,
        placement,
        strictPlacement: placement.length === 0 ? true : undefined,
        trimStrings: rule.trim_strings ?? undefined,
        markdownOnly: rule.destination.display ?? false,
        promptOnly: rule.destination.prompt ?? false,
        runOnEdit: rule.run_on_edit,
        minDepth: rule.min_depth ?? null,
        maxDepth: rule.max_depth ?? null,
        substituteRegex: 0,
      };
    }

    const parsed = nativeRegexSchema.safeParse(row);
    if (!parsed.success) throw error(parsed.error.issues[0]?.path[0]);
    const rule = parsed.data;
    const resolvedName = rule.scriptName ?? rule.name;
    if (!resolvedName) throw error('scriptName');
    const rawPattern = rule.findRegex ?? rule.regex;
    if (rawPattern === undefined) throw error('findRegex');
    const rawReplace = rule.replaceString ?? rule.replacement;
    if (rawReplace === undefined) throw error('replaceString');
    const disabled = rule.disabled !== undefined ? rule.disabled : rule.enabled === false;
    return {
      id: rule.id,
      scriptName: resolvedName,
      findRegex: composeFindRegex(rawPattern, rule.flags ?? rule.regexFlags),
      replaceString: rawReplace,
      disabled,
      placement: rule.placement ?? [1, 2],
      strictPlacement: rule.placement?.length === 0 ? true : undefined,
      trimStrings: rule.trimStrings ?? undefined,
      markdownOnly: rule.markdownOnly ?? false,
      promptOnly: rule.promptOnly ?? false,
      runOnEdit: rule.runOnEdit,
      minDepth: rule.minDepth ?? null,
      maxDepth: rule.maxDepth ?? null,
      substituteRegex: normalizeSubstituteRegex(rule.substituteRegex),
    };
  });
}

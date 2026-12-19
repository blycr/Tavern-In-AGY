import type { RpHubUiTemplate } from './types.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

/**
 * Strips an outer Markdown code fence (e.g. ```html ... ```) wrapping a UI template.
 */
export function stripUiTemplateFence(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  const match = trimmed.match(/^(`{3,})(?:html|htm|xml)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/i);
  return match ? match[2].trim() : trimmed;
}

function normalizeTemplate(raw: Record<string, unknown>, idx: number): RpHubUiTemplate | null {
  const htmlTemplate = String(raw.htmlTemplate ?? raw.template ?? '');
  if (!htmlTemplate.trim()) return null;

  const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `tpl-${idx}`;
  const rawName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `UI 模板 ${idx + 1}`;
  const rawOrder = Number(raw.order);
  const order = Number.isFinite(rawOrder) ? rawOrder : 100 + idx;
  const placement: 'top' | 'bottom' = raw.placement === 'top' ? 'top' : 'bottom';
  const updateMode: 'merge' | 'replace' = raw.updateMode === 'replace' ? 'replace' : 'merge';

  const initialSource = isPlainObject(raw.initialVariableState)
    ? raw.initialVariableState
    : isPlainObject(raw.variableState)
      ? raw.variableState
      : {};

  const schemaRaw = raw.variableSchema;
  const variableSchema =
    typeof schemaRaw === 'string'
      ? schemaRaw
      : isPlainObject(schemaRaw)
        ? cloneJson(schemaRaw)
        : undefined;

  return {
    id: rawId,
    name: rawName,
    enabled: raw.enabled !== false,
    order,
    placement,
    htmlTemplate,
    initialVariableState: cloneJson(initialSource),
    ...(variableSchema !== undefined ? { variableSchema } : {}),
    updateMode,
  };
}

/**
 * Extracts RP-Hub-compatible UI templates from all known card locations:
 * `data.uiTemplates`, `data.ui_templates`, `root.uiTemplates`, `root.ui_templates`,
 * `data.extensions.ui_templates`, `data.extensions.rp_hub_ui_templates`,
 * `root.extensions.ui_templates`, and `root.extensions.rp_hub_ui_templates`.
 */
export function extractUiTemplates(
  rootObj: Record<string, unknown>,
  dataObj: Record<string, unknown>,
  dataExt: Record<string, unknown>,
): RpHubUiTemplate[] {
  const rootExt = isPlainObject(rootObj.extensions) ? rootObj.extensions : {};
  const candidates = [
    dataObj.uiTemplates,
    dataObj.ui_templates,
    rootObj.uiTemplates,
    rootObj.ui_templates,
    dataExt.ui_templates,
    dataExt.rp_hub_ui_templates,
    rootExt.ui_templates,
    rootExt.rp_hub_ui_templates,
  ];
  const rawList = candidates.find((c): c is unknown[] => Array.isArray(c) && c.length > 0);
  if (!rawList) return [];

  const out: RpHubUiTemplate[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!isPlainObject(item)) continue;
    const normalized = normalizeTemplate(item, i);
    if (normalized) out.push(normalized);
  }
  return out.sort((a, b) => a.order - b.order);
}

interface RenderScope {
  root: Record<string, unknown>;
  current: unknown;
  parent?: RenderScope;
  index?: number;
  key?: string | number;
  alias?: string;
}

function resolvePath(pathExpr: string, scope: RenderScope): unknown {
  const expr = pathExpr.trim();
  if (!expr) return undefined;
  if (expr === 'this' || expr === '.') return scope.current;
  if (expr === '@index') return scope.index;
  if (expr === '@key') return scope.key;

  const segments = expr
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return undefined;

  let startValue: unknown;
  let rest = segments;
  if (scope.alias && segments[0] === scope.alias) {
    startValue = scope.current;
    rest = segments.slice(1);
  } else if (segments[0] === 'this') {
    startValue = scope.current;
    rest = segments.slice(1);
  } else if (isPlainObject(scope.current) && segments[0] in scope.current) {
    startValue = scope.current;
  } else if (segments[0] in scope.root) {
    startValue = scope.root;
  } else {
    let cursor = scope.parent;
    while (cursor) {
      if (cursor.alias && segments[0] === cursor.alias) {
        startValue = cursor.current;
        rest = segments.slice(1);
        break;
      }
      if (isPlainObject(cursor.current) && segments[0] in cursor.current) {
        startValue = cursor.current;
        break;
      }
      cursor = cursor.parent;
    }
    if (startValue === undefined) startValue = scope.root;
  }

  let val: unknown = startValue;
  for (const key of rest) {
    if (val === null || val === undefined) return undefined;
    if (typeof val === 'object') {
      val = (val as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return val;
}

function isTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

function escapeTemplateHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stringifyValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return String(value);
}

function findMatchingBlockClose(
  text: string,
  startIndex: number,
  tagName: 'if' | 'each',
): { elseIndex: number; closeStart: number; closeEnd: number } | null {
  const tokenRe = new RegExp(`\\{\\{(#${tagName}\\b[^}]*|/${tagName}\\s*|else\\s*)\\}\\}`, 'g');
  tokenRe.lastIndex = startIndex;
  let depth = 1;
  let elseIndex = -1;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    const inner = m[1].trim();
    if (inner.startsWith(`#${tagName}`)) {
      depth += 1;
    } else if (inner.startsWith(`/${tagName}`)) {
      depth -= 1;
      if (depth === 0) {
        return { elseIndex, closeStart: m.index, closeEnd: m.index + m[0].length };
      }
    } else if (inner === 'else' && depth === 1 && elseIndex === -1) {
      elseIndex = m.index;
    }
  }
  return null;
}

function renderWithScope(template: string, scope: RenderScope, depth = 0): string {
  if (!template || depth > 12) return template;

  let out = '';
  let cursor = 0;

  while (cursor < template.length) {
    const open = template.indexOf('{{', cursor);
    if (open === -1) {
      out += template.slice(cursor);
      break;
    }
    out += template.slice(cursor, open);

    // Raw triple-mustache {{{path}}}
    if (template[open + 2] === '{') {
      const rawClose = template.indexOf('}}}', open + 3);
      if (rawClose !== -1) {
        const expr = template.slice(open + 3, rawClose);
        out += stringifyValue(resolvePath(expr, scope));
        cursor = rawClose + 3;
        continue;
      }
    }

    const close = template.indexOf('}}', open + 2);
    if (close === -1) {
      out += template.slice(open);
      break;
    }

    const tag = template.slice(open + 2, close).trim();
    const afterTag = close + 2;

    if (tag.startsWith('#if ')) {
      const expr = tag.slice(4).trim();
      const bounds = findMatchingBlockClose(template, afterTag, 'if');
      if (!bounds) {
        cursor = afterTag;
        continue;
      }
      const truthyBranch = bounds.elseIndex !== -1
        ? template.slice(afterTag, bounds.elseIndex)
        : template.slice(afterTag, bounds.closeStart);
      const falsyBranch = bounds.elseIndex !== -1
        ? template.slice(template.indexOf('}}', bounds.elseIndex) + 2, bounds.closeStart)
        : '';
      out += renderWithScope(
        isTruthy(resolvePath(expr, scope)) ? truthyBranch : falsyBranch,
        scope,
        depth + 1,
      );
      cursor = bounds.closeEnd;
      continue;
    }

    if (tag.startsWith('#each ')) {
      const header = tag.slice(6).trim();
      const asMatch = header.match(/^(.+?)\s+as\s+([a-zA-Z_][\w]*)$/);
      const expr = asMatch ? asMatch[1].trim() : header;
      const alias = asMatch ? asMatch[2] : undefined;
      const bounds = findMatchingBlockClose(template, afterTag, 'each');
      if (!bounds) {
        cursor = afterTag;
        continue;
      }
      const bodyTemplate = bounds.elseIndex !== -1
        ? template.slice(afterTag, bounds.elseIndex)
        : template.slice(afterTag, bounds.closeStart);
      const emptyTemplate = bounds.elseIndex !== -1
        ? template.slice(template.indexOf('}}', bounds.elseIndex) + 2, bounds.closeStart)
        : '';
      const collection = resolvePath(expr, scope);
      const entries: Array<{ item: unknown; key: string | number; index: number }> = Array.isArray(collection)
        ? collection.map((item, index) => ({ item, key: index, index }))
        : isPlainObject(collection)
          ? Object.entries(collection).map(([key, item], index) => ({ item, key, index }))
          : [];
      if (entries.length === 0) {
        out += renderWithScope(emptyTemplate, scope, depth + 1);
      } else {
        for (const entry of entries) {
          out += renderWithScope(
            bodyTemplate,
            {
              root: scope.root,
              current: entry.item,
              parent: scope,
              index: entry.index,
              key: entry.key,
              alias,
            },
            depth + 1,
          );
        }
      }
      cursor = bounds.closeEnd;
      continue;
    }

    if (tag.startsWith('/') || tag === 'else') {
      cursor = afterTag;
      continue;
    }

    // Standard escaped value interpolation
    const val = resolvePath(tag, scope);
    if (val !== undefined) {
      out += escapeTemplateHtml(stringifyValue(val));
    }
    cursor = afterTag;
  }

  return out;
}

/**
 * Clean-room renderer for declarative RP-Hub UI templates supporting
 * `{{path}}`, `{{{raw}}}`, `{{#if path}}...{{else}}...{{/if}}`, and
 * `{{#each list [as item]}}...{{else}}...{{/each}}`.
 */
export function renderUiTemplateString(
  templateText: string,
  variables: Record<string, unknown>,
): string {
  const clean = stripUiTemplateFence(templateText);
  const root = isPlainObject(variables) ? variables : {};
  return renderWithScope(clean, { root, current: root }, 0);
}

const UI_UPDATE_BLOCK_RE = /<ui_template_updates\b[^>]*>([\s\S]*?)<\/ui_template_updates\s*>/gi;

/**
 * Extracts JSON objects from `<ui_template_updates>...</ui_template_updates>` blocks.
 */
export function extractUiTemplateUpdates(text: string): {
  updates: Record<string, unknown>[];
  cleanedText: string;
} {
  if (!text || !/<ui_template_updates\b/i.test(text)) {
    return { updates: [], cleanedText: text };
  }
  const updates: Record<string, unknown>[] = [];
  const cleanedText = text.replace(UI_UPDATE_BLOCK_RE, (_full, body: string) => {
    const trimmed = stripUiTemplateFence(body);
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainObject(parsed)) {
        updates.push(parsed);
      }
    } catch {
      // Malformed update block is dropped from display without throwing
    }
    return '';
  });
  return { updates, cleanedText: cleanedText.trim() };
}

function deepMergeState(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = cloneJson(base);
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMergeState(out[key] as Record<string, unknown>, value);
    } else {
      out[key] = cloneJson(value);
    }
  }
  return out;
}

/**
 * Resolves the initial variable states map (`templateId -> state`) for a card.
 */
export function resolveInitialUiTemplateStates(
  templates: readonly RpHubUiTemplate[],
  existing?: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const tpl of templates) {
    if (existing && isPlainObject(existing[tpl.id])) {
      out[tpl.id] = cloneJson(existing[tpl.id]);
    } else {
      out[tpl.id] = cloneJson(tpl.initialVariableState ?? {});
    }
  }
  return out;
}

/**
 * Applies parsed `<ui_template_updates>` patches onto per-template states.
 * Supports either single-template flat patch objects or `{ [templateId]: patch }` maps.
 */
export function applyUiTemplateUpdates(
  templates: readonly RpHubUiTemplate[],
  currentStates: Record<string, Record<string, unknown>> | undefined,
  updates: readonly Record<string, unknown>[],
): { states: Record<string, Record<string, unknown>>; appliedCount: number } {
  const enabled = templates.filter((t) => t.enabled);
  const states = resolveInitialUiTemplateStates(templates, currentStates);
  if (enabled.length === 0 || updates.length === 0) {
    return { states, appliedCount: 0 };
  }

  let appliedCount = 0;
  const byId = new Map(enabled.map((t) => [t.id, t]));
  const byName = new Map(enabled.map((t) => [t.name, t]));

  for (const patch of updates) {
    const keyedEntries = Object.entries(patch).filter(
      ([k, v]) => isPlainObject(v) && (byId.has(k) || byName.has(k)),
    );
    if (keyedEntries.length > 0) {
      for (const [k, v] of keyedEntries) {
        const tpl = (byId.get(k) ?? byName.get(k))!;
        const sub = v as Record<string, unknown>;
        states[tpl.id] =
          tpl.updateMode === 'replace'
            ? cloneJson(sub)
            : deepMergeState(states[tpl.id] ?? {}, sub);
        appliedCount += 1;
      }
      continue;
    }

    // Fallback: apply flat patch to the first enabled template (single-panel card convention)
    const primary = enabled[0];
    states[primary.id] =
      primary.updateMode === 'replace'
        ? cloneJson(patch)
        : deepMergeState(states[primary.id] ?? {}, patch);
    appliedCount += 1;
  }

  return { states, appliedCount };
}

/**
 * Builds a concise prompt contract instructing the model to emit
 * `<ui_template_updates>` JSON matching the active card's enabled UI templates.
 */
export function buildUiTemplatePromptContract(
  templates: readonly RpHubUiTemplate[],
  currentStates?: Record<string, Record<string, unknown>>,
): string {
  const enabled = templates.filter((t) => t.enabled);
  if (enabled.length === 0) return '';

  const states = resolveInitialUiTemplateStates(enabled, currentStates);
  const lines: string[] = [
    '[UI Template State Contract]',
    '正文结束后请按以下 JSON 结构在 `<ui_template_updates>...</ui_template_updates>` 标签内输出本轮状态更新（仅输出合法 JSON，勿破坏正文排版）：',
  ];
  for (const tpl of enabled) {
    lines.push(`- 模板 "${tpl.name}" (id: "${tpl.id}", mode: ${tpl.updateMode})`);
    if (tpl.variableSchema) {
      const schemaText =
        typeof tpl.variableSchema === 'string'
          ? tpl.variableSchema.trim()
          : JSON.stringify(tpl.variableSchema);
      if (schemaText) lines.push(`  schema: ${schemaText}`);
    }
    lines.push(`  current: ${JSON.stringify(states[tpl.id] ?? {})}`);
  }
  return lines.join('\n');
}

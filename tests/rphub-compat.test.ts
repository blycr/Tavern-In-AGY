import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseCharacterCardJson, parseCharacterCardPng } from '../src/core/card-parser.js';
import { parseLorebookJson, scanLorebooks } from '../src/core/lorebook-engine.js';
import { assembleSessionStart } from '../src/core/prompt-assembler.js';
import {
  applyRegexScripts,
  parseStRegex,
  splitFloorSegments,
  stripImageGenTags,
} from '../src/core/regex-engine.js';
import { parseRegexImportJson } from '../src/core/regex-parser.js';
import {
  composeFindRegex,
  normalizeRegexModifiers,
  normalizeSubstituteRegex,
} from '../src/core/regex-normalize.js';
import {
  applyUiTemplateUpdates,
  buildUiTemplatePromptContract,
  extractUiTemplateUpdates,
  renderUiTemplateString,
} from '../src/core/ui-template-engine.js';
import { fromTavernRegex } from '../src/core/tavern-helper-compat.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore } from '../src/core/story-log.js';
import { commitStoryTurn } from '../src/agy/commit-turn.js';
import { extractCardJsonFromPngBuffer, extractCardJsonFromPngBufferAsync } from '../src/ui/png-unpack.js';
import { compilePreset, parsePresetJson } from '../src/core/preset-parser.js';
import { buildSandboxedSrcDoc } from '../src/ui/sandbox-shim.js';
import type { SessionRuntime, TavernConfig } from '../src/core/types.js';

function makeChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
}

function makePng(chunks: Buffer[]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, ...chunks, makeChunk('IEND', Buffer.alloc(0))]);
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

describe('PNG metadata compatibility (ccv3 / chara / RoleplayHubCard / zTXt / compressed iTXt)', () => {
  it('falls back to RoleplayHubCard and prefers ccv3 > chara > RoleplayHubCard', () => {
    const hubPayload = Buffer.from(JSON.stringify({ data: { name: 'HubCard', first_mes: 'Hi' } }), 'utf8').toString('base64');
    const hubOnly = makePng([
      makeChunk('tEXt', Buffer.concat([Buffer.from('RoleplayHubCard\0', 'latin1'), Buffer.from(hubPayload, 'latin1')])),
    ]);

    expect(parseCharacterCardPng(hubOnly).name).toBe('HubCard');
    expect(JSON.parse(extractCardJsonFromPngBuffer(toArrayBuffer(hubOnly))).data.name).toBe('HubCard');

    const charaPayload = Buffer.from(JSON.stringify({ data: { name: 'CharaCard' } }), 'utf8').toString('base64');
    const both = makePng([
      makeChunk('tEXt', Buffer.concat([Buffer.from('RoleplayHubCard\0', 'latin1'), Buffer.from(hubPayload, 'latin1')])),
      makeChunk('tEXt', Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(charaPayload, 'latin1')])),
    ]);
    expect(parseCharacterCardPng(both).name).toBe('CharaCard');
  });

  it('decodes zTXt and compressed iTXt chunks in both backend and browser unpacker', async () => {
    const raw = JSON.stringify({ spec: 'chara_card_v3', data: { name: '压缩卡片' } });
    const compressed = zlib.deflateSync(Buffer.from(raw, 'utf8'));

    const ztxtPng = makePng([
      makeChunk('zTXt', Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from([0]), compressed])),
    ]);
    expect(parseCharacterCardPng(ztxtPng).name).toBe('压缩卡片');
    expect(JSON.parse(await extractCardJsonFromPngBufferAsync(toArrayBuffer(ztxtPng))).data.name).toBe('压缩卡片');

    const itxtPng = makePng([
      makeChunk('iTXt', Buffer.concat([Buffer.from('ccv3', 'latin1'), Buffer.from([0, 1, 0, 0, 0]), compressed])),
    ]);
    expect(parseCharacterCardPng(itxtPng).name).toBe('压缩卡片');
    expect(JSON.parse(await extractCardJsonFromPngBufferAsync(toArrayBuffer(itxtPng))).data.name).toBe('压缩卡片');
  });
});

describe('RP-Hub regex schema & normalization compatibility', () => {
  it('collects regex_scripts from all 4 locations, handles aliases, flags, enabled, and bool substituteRegex', () => {
    const card = parseCharacterCardJson({
      spec: 'chara_card_v3',
      data: {
        name: 'AliasCard',
        regex_scripts: [
          {
            id: 'r-root',
            name: 'RootRule',
            regex: '(?i)^hello\\s+(.+)$',
            flags: 'gm',
            replacement: '<b>$1</b>',
            enabled: false,
            substituteRegex: true,
          },
          {
            name: 'EmptyFlagsRule',
            regex: 'ONCE',
            flags: '',
            replacement: 'DONE',
            enabled: true,
            substituteRegex: false,
          },
        ],
        extensions: {
          regex_scripts: [
            {
              id: 'r-root',
              name: 'RootRule',
              regex: '(?i)^hello\\s+(.+)$',
              flags: 'gm',
              replacement: '<b>$1</b>',
              enabled: false,
              substituteRegex: true,
            },
          ],
          TavernHelper: { scripts: [] },
        },
      },
    });

    expect(card.regexScripts).toHaveLength(2);
    expect(card.regexScripts?.[0]).toMatchObject({
      scriptName: 'RootRule',
      disabled: true,
      placement: [1, 2],
      substituteRegex: 1,
    });
    expect(card.regexScripts?.[0].findRegex).toBe('/^hello\\s+(.+)$/gmi');
    expect(card.regexScripts?.[1]).toMatchObject({
      scriptName: 'EmptyFlagsRule',
      findRegex: '/ONCE/',
      disabled: false,
      substituteRegex: 0,
    });
    expect(card.customExtensions?.TavernHelper).toBeUndefined();
  });

  it('accepts boolean substituteRegex and RP-Hub alias fields in standalone regex imports and tavern compat', () => {
    const imported = parseRegexImportJson([
      {
        scriptName: 'BoolSub',
        findRegex: '/foo/g',
        replaceString: 'bar',
        disabled: false,
        placement: [2],
        markdownOnly: true,
        promptOnly: false,
        substituteRegex: false,
      },
      {
        name: 'ShortAlias',
        regex: '(?s)start(.*?)end',
        flags: 'i',
        replacement: '$1',
        enabled: true,
        substituteRegex: true,
      },
    ]);

    expect(imported).toHaveLength(2);
    expect(imported[0].substituteRegex).toBe(0);
    expect(imported[1]).toMatchObject({
      scriptName: 'ShortAlias',
      findRegex: '/start(.*?)end/is',
      replaceString: '$1',
      disabled: false,
      placement: [1, 2],
      substituteRegex: 1,
    });

    const rt = fromTavernRegex({
      name: 'CompatRule',
      regex: 'abc',
      flags: 'gi',
      replacement: 'xyz',
      enabled: false,
      substituteRegex: true,
    } as unknown as Record<string, unknown>);
    expect(rt).toMatchObject({
      scriptName: 'CompatRule',
      findRegex: '/abc/gi',
      replaceString: 'xyz',
      disabled: true,
      substituteRegex: 1,
    });

    expect(normalizeSubstituteRegex(false)).toBe(0);
    expect(normalizeSubstituteRegex(true)).toBe(1);
    expect(normalizeSubstituteRegex(2)).toBe(2);
    expect(normalizeRegexModifiers('[(?i)]\\(?s)(?m)line', 'g')).toEqual({
      pattern: '[(?i)]\\(?s)line',
      flags: 'gm',
    });
    expect(composeFindRegex('abc', '')).toBe('/abc/');
    expect(parseStRegex('/(?s)a.b/i')?.flags).toContain('s');
  });

  it('evaluates replacement macros before interpolating captures and protects HTML/code blocks', () => {
    const out = applyRegexScripts(
      '正文里包含 {{user}} 与 <char> 以及 <style>.a{content:"foo"}</style> 和普通词 foo。',
      [
        {
          scriptName: 'WrapAll',
          findRegex: '/^([\\s\\S]+)$/g',
          replaceString: '<div class="root" data-user="{{user}}">$1</div>',
          disabled: false,
          placement: [2],
          markdownOnly: true,
          promptOnly: false,
        },
        {
          scriptName: 'PlainReplace',
          findRegex: '/foo/g',
          replaceString: 'BAR',
          disabled: false,
          placement: [2],
          markdownOnly: true,
          promptOnly: false,
        },
      ],
      {
        placement: 2,
        target: 'display',
        depth: 0,
        macroCtx: { char: 'Alice', user: 'Bob', vars: {} },
      },
    );

    expect(out).toContain('data-user="Bob"');
    // Captured prose must NOT be macro-evaluated a second time
    expect(out).toContain('{{user}} 与 <char>');
    // Protected <style> block stays untouched while plain text is replaced
    expect(out).toContain('<style>.a{content:"foo"}</style>');
    expect(out).toContain('和普通词 BAR。');
  });

  it('unwraps code fences trapped inside a global container wrapper and strips image### tags', () => {
    const wrapped = "<div class='cp-root'>```\n<style>.x{color:red}</style>\n<div class='card'>ok</div>\n```</div>";
    const segs = splitFloorSegments(wrapped);
    expect(segs).toHaveLength(1);
    expect(segs[0].kind).toBe('widget');
    if (segs[0].kind === 'widget') {
      expect(segs[0].html).not.toContain('```');
      expect(segs[0].html.startsWith("<div class='cp-root'>")).toBe(true);
    }

    const stripped = stripImageGenTags('前文 image###1girl, sunset### 后文\n<image>prompt</image>');
    expect(stripped).toBe('前文  后文');
  });
});

describe('RP-Hub lorebook positions, regex/probability, and direct-first budget', () => {
  it('routes RP-Hub positions, supports use_regex/probability/whole-word, and protects direct hits from recursion eviction', () => {
    const pad = '词'.repeat(3000);
    const book = parseLorebookJson({
      name: 'RP-Hub World',
      token_budget: 1400,
      recursive_scanning: true,
      entries: [
        { id: 1, keys: [], constant: true, enabled: true, position: 'system_top', insertion_order: 10, content: 'SYS_TOP_RULE' },
        { id: 2, keys: [], constant: true, enabled: true, position: 'global_note', insertion_order: 10, content: 'GLOBAL_NOTE_RULE' },
        { id: 3, keys: [], constant: true, enabled: true, position: 'user_top', insertion_order: 10, content: 'USER_TOP_RULE' },
        { id: 4, keys: [], constant: true, enabled: true, position: 'assistant_top', insertion_order: 10, content: 'ASSISTANT_TOP_RULE' },
        { id: 5, keys: [], constant: true, enabled: true, position: 'system_bottom', insertion_order: 10, content: 'SYS_BOTTOM_RULE' },
        {
          id: 10,
          keys: ['幼儿园'],
          constant: false,
          enabled: true,
          position: 'at_depth',
          depth: 4,
          insertion_order: 100,
          content: `幼儿园事件池 触发高中 ${pad}`,
        },
        {
          id: 11,
          keys: ['高中'],
          constant: false,
          enabled: true,
          position: 'at_depth',
          depth: 4,
          insertion_order: 200,
          content: `高中事件池 ${pad}`,
        },
        {
          id: 12,
          keys: ['stage-\\d+'],
          use_regex: true,
          constant: false,
          enabled: true,
          position: 'after_char',
          insertion_order: 50,
          content: 'REGEX_ENTRY',
        },
        {
          id: 13,
          keys: ['cat'],
          match_whole_words: true,
          constant: false,
          enabled: true,
          position: 'after_char',
          insertion_order: 40,
          content: 'WHOLE_WORD_ENTRY',
        },
        {
          id: 14,
          keys: ['luck'],
          probability: 50,
          use_probability: true,
          constant: false,
          enabled: true,
          position: 'after_char',
          insertion_order: 30,
          content: 'PROB_ENTRY',
        },
      ],
    });

    expect(book.entries.find((e) => e.uid === '10')?.position).toBe('in_chat');
    expect(book.entries.find((e) => e.uid === '4')?.position).toBe('assistant_top');

    // Direct hit id=10 MUST survive budget eviction even though recursive hit id=11 has higher order
    const scanStage = scanLorebooks([book], {
      recentMessages: ['幼儿园第一天'],
      currentTurn: 1,
      cooldownTurns: 0,
      injectedLorebookTurns: {},
    });
    expect(scanStage.triggered.map((x) => x.entry.uid)).toEqual(['10']);

    // use_regex bare pattern + match_whole_words + probability gating
    const scanMiss = scanLorebooks([book], {
      recentMessages: ['caterpillar luck'],
      currentTurn: 1,
      cooldownTurns: 0,
      injectedLorebookTurns: {},
      rng: () => 0.9,
    });
    expect(scanMiss.triggered.map((x) => x.entry.uid)).toEqual([]);

    const scanHit = scanLorebooks([book], {
      recentMessages: ['stage-3 cat luck'],
      currentTurn: 1,
      cooldownTurns: 0,
      injectedLorebookTurns: {},
      rng: () => 0.1,
    });
    expect(scanHit.triggered.map((x) => x.entry.uid)).toEqual(['12', '13', '14']);

    const config: TavernConfig = {
      enabled: true,
      userName: 'Reader',
      userPersona: '',
      activeCardId: 'c1',
      activePresetId: null,
      activeLorebookIds: [],
      cooldownTurns: 0,
      stateRefreshInterval: 1,
      postHistoryRefreshInterval: 0,
      enablePostHistoryInjection: true,
      directorMode: true,
    };
    const session: SessionRuntime = {
      conversationId: 'default',
      turnCount: 0,
      lastUserInputHash: '',
      injectedLorebookTurns: {},
      lastStateInjectedHash: '',
      lastPostHistoryTurn: 0,
      recentMessages: [],
      variables: {},
      statData: {},
      state: {
        location: '',
        timeOfDay: '',
        mood: '',
        outfit: '',
        affection: 0,
        inventory: [],
        activeGoals: [],
        customFields: {},
        summary: '',
        updatedAt: '',
      },
      latestOptions: [],
    };
    const bundle = assembleSessionStart({
      config,
      card: {
        id: 'c1',
        name: 'Hero',
        description: 'DESC',
        personality: '',
        scenario: '',
        firstMessage: 'OPEN',
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: book,
        importedAt: new Date().toISOString(),
      },
      preset: null,
      lorebooks: [],
      session,
      currentUserInput: 'USER_TURN',
    });
    const m = bundle.systemMessage;
    expect(m.indexOf('SYS_TOP_RULE')).toBeLessThan(m.indexOf('DESC'));
    expect(m.indexOf('GLOBAL_NOTE_RULE')).toBeLessThan(m.indexOf('USER_TOP_RULE'));
    expect(m.indexOf('USER_TOP_RULE')).toBeLessThan(m.indexOf('USER_TURN'));
    expect(m.indexOf('USER_TURN')).toBeLessThan(m.indexOf('ASSISTANT_TOP_RULE'));
    expect(m.indexOf('ASSISTANT_TOP_RULE')).toBeLessThan(m.indexOf('SYS_BOTTOM_RULE'));
  });
});

describe('RP-Hub declarative UI templates & sandbox data-slash bridge', () => {
  it('renders templates, parses/merges updates, injects contract, and persists on commitStoryTurn', async () => {
    const card = parseCharacterCardJson({
      spec: 'chara_card_v3',
      data: {
        name: 'TemplateCard',
        first_mes: 'Hello',
        extensions: {
          rp_hub_ui_templates: [
            {
              id: 'hud',
              name: '状态面板',
              enabled: true,
              order: 10,
              placement: 'bottom',
              updateMode: 'merge',
              variableSchema: { hp: 'number', tags: 'string[]' },
              initialVariableState: { hp: 100, tags: ['初始'] },
              htmlTemplate:
                '```html\n<div>HP:{{hp}}{{#if note}}({{note}}){{/if}}<ul>{{#each tags as t}}<li>{{t}}</li>{{/each}}</ul></div>\n```',
            },
          ],
        },
      },
    });

    expect(card.uiTemplates).toHaveLength(1);
    const rendered = renderUiTemplateString(card.uiTemplates![0].htmlTemplate, {
      hp: 80,
      note: '<b>伤</b>',
      tags: ['轻伤', '雨夜'],
    });
    expect(rendered).toContain('HP:80(&lt;b&gt;伤&lt;/b&gt;)');
    expect(rendered).toContain('<li>轻伤</li><li>雨夜</li>');

    const extracted = extractUiTemplateUpdates('故事继续。\n<ui_template_updates>{"hp": 75, "tags": ["疲惫"]}</ui_template_updates>');
    expect(extracted.cleanedText).toBe('故事继续。');
    const applied = applyUiTemplateUpdates(card.uiTemplates!, undefined, extracted.updates);
    expect(applied.states.hud).toEqual({ hp: 75, tags: ['疲惫'] });

    const contract = buildUiTemplatePromptContract(card.uiTemplates!, applied.states);
    expect(contract).toContain('<ui_template_updates>');
    expect(contract).toContain('"hp":75');

    // End-to-end commitStoryTurn persistence
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-ui-tpl-'));
    try {
      const storage = new TavernStorage(tmpDir);
      const storyLog = new StoryLogStore(tmpDir);
      storage.saveCard(card);
      storage.saveConfig({ activeCardId: card.id });
      const res = await commitStoryTurn(
        { narrative: '雨滴落在窗沿。\n<ui_template_updates>{"hp": 60}</ui_template_updates>' },
        storage,
        storyLog,
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.turn.narrative).toBe('雨滴落在窗沿。');
        expect(res.uiTemplateStates?.hud).toEqual({ hp: 60, tags: ['初始'] });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Verify sandbox-shim includes [data-slash] delegation and inline regex modifier support
    const doc = buildSandboxedSrcDoc('<button data-slash="/send 你好">点我</button>', {
      widgetId: 'w-ds',
      charName: 'A',
      userName: 'B',
      statData: {},
    });
    expect(doc).toContain("closest('[data-slash]')");
    expect(doc).toContain("const marker = '(?' + mod + ')'");
  });
});

describe('RP-Hub flat preset array import', () => {
  it('parses flat {name, role?, content, enabled?} arrays, inserts context markers, and places COT post-history', () => {
    const preset = parsePresetJson(
      [
        { name: '核心规则', role: 'system', content: 'Rule for {{char}}', enabled: true },
        { name: '预注入', role: 'user', content: 'User note', enabled: false },
        { name: 'COT', content: '<thinking_protocol>Plan turn</thinking_protocol>', enabled: true },
      ],
      { name: 'FlatPreset', id: 'flat-test' },
    );
    expect(preset.id).toBe('flat-test');
    expect(preset.prompts.filter((p) => p.marker).map((p) => p.identifier)).toEqual([
      'worldInfoBefore',
      'personaDescription',
      'charDescription',
      'charPersonality',
      'scenario',
      'worldInfoAfter',
      'dialogueExamples',
      'chatHistory',
    ]);
    const compiled = compilePreset(
      preset,
      { user: 'Reader', char: 'Hero', vars: {} },
      {
        worldInfoBefore: 'WI_B',
        personaDescription: 'PER',
        charDescription: 'DESC',
        charPersonality: 'PERS',
        scenario: 'SCEN',
        worldInfoAfter: 'WI_A',
        dialogueExamples: 'EX',
      },
    );
    expect(compiled.staticText).toContain('Rule for Hero');
    expect(compiled.staticText).not.toContain('User note');
    expect(compiled.staticText).toContain('WI_B');
    expect(compiled.staticText).toContain('DESC');
    expect(compiled.staticText).toContain('WI_A');
    expect(compiled.postHistoryText).toContain('<thinking_protocol>Plan turn</thinking_protocol>');
    expect(() => parsePresetJson([{ name: 'Bad', content: 'x', role: 'invalid' }])).toThrow(
      'Preset JSON must be an object',
    );
  });
});

import { CARD_AVATAR_RESPONSE_BUDGET, CARD_LIBRARY_PAGE_SIZE } from '../core/card-library.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearTurnHandoff } from '../core/story-turn-handoff.js';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  buildAnalyzerStatusSnapshot,
  clearPendingAnalyzerQueue,
  commitSubagentAnalysisResult,
  evaluatePostCommitBackgroundWork,
  fetchAnalyzerExternalModels,
  popAndBuildNextSubagentJob,
  rollbackAnalyzerOutput,
  runManualAnalyzerTasks,
  syncAnalyzerOnHistoryMutation,
} from './analyzer-runner.js';
import {
  applyCustomTemplateToTableDb,
  exportActiveTableDbTemplateJson,
  getTableDatabaseStatusSnapshot,
  loadActiveTableDbLorebook,
  mutateStoryTableDbRow,
  runExternalApiPlotPlan,
  runManualTableDbUpdate,
  syncTableDbAfterRollback,
} from './table-db-runner.js';
import { createEmptyChatAnalysisLorebook } from '../core/analyzer-engine.js';
import { commitStoryTurn } from './commit-turn.js';
import { proxyChatApi } from './external-api-proxy.js';
import {
  buildSanitizedImBridgeStatus,
  dispatchImTurnOutput,
  ImRelayManager,
  popNextReadyInboundMessage,
  sendImTestMessage,
} from './im-dispatcher.js';
import { isDirectMain } from './is-direct-main.js';
import { publishRuntimeDataDirPointer, TavernStorage } from '../core/storage.js';
import { addCardMediaOrigins, extractOriginsFromText, parseCharacterCardJson, parseCharacterCardPng } from '../core/card-parser.js';
import { resolveInitialUiTemplateStates } from '../core/ui-template-engine.js';
import { changeUserPersona, personaRevision, readTurnPersona, readUserPersonas } from '../core/user-personas.js';
import { parsePresetJson } from '../core/preset-parser.js';
import { isRegexSection, parseRegexImportJson } from '../core/regex-parser.js';
import {
  convertTavernRegexList,
  fromTavernPreset,
  parseHelperScriptImportJson,
  toTavernPreset,
  toTavernRegex,
} from '../core/tavern-helper-compat.js';
import { withHelperScriptIds } from '../core/helper-scripts.js';
import { readableMvuData } from '../core/mvu-data.js';
import {
  applyNativeWorldInfo,
  applyNativeWorldInfoEntry,
  nativeWorldInfo,
  nativeWorldInfoEntry,
  worldInfoEntryKey,
  worldInfoRevision,
} from '../core/world-info.js';
import { parseLorebookJson, scanLorebooks } from '../core/lorebook-engine.js';
import { parseSillyTavernChatJsonl } from '../core/st-chat-importer.js';
import { StoryLogStore, resolveStoryKey, storyTurnText } from '../core/story-log.js';
import {
  applyMvuUpdates,
  computeMvuBlockSignature,
  extractInitVarFromLorebooks,
  extractInitVarFromText,
  mergeInitVarDefaults,
} from '../core/mvu-engine.js';
import { closeDanglingCotTags, resolveRegexScripts } from '../core/regex-engine.js';
import { countStoryFloors, resolveMemoryPluginConfig, splitTurnsByRecentFloors } from '../core/memory-engine.js';
import {
  BUILTIN_SENSITIVE_WORDS,
  filterSensitiveWordsToBopomofo,
  resolveSensitiveWordFilterConfig,
} from '../core/bopomofo-filter.js';
import {
  buildPromptPaddingBlock,
  resolvePromptPaddingConfig,
} from '../core/prompt-padding.js';
import {
  createDefaultState,
  resolveImBridgeConfig,
  resolvePeriodicAnalyzerConfig,
  resolvePlotPlannerConfig,
  resolveTableDatabaseConfig,
  type CharacterCard,
  type ImBridgeConfig,
  type Lorebook,
  type MvuCommand,
  type Preset,
  type RegexScript,
  type ScopedVariablesSnapshot,
  type SessionRuntime,
  type TavernConfig,
  type TavernHelperScript,
} from '../core/types.js';

export { validateExternalProxyTargetUrl } from './external-api-proxy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://story-studio/app.html';
const DEFAULT_SESSION_ID = 'default';
/** Keep in sync with MAX_SCOPED_VARS_JSON_CHARS in src/ui/App.tsx (front-end pre-check). */
const MAX_SCOPED_VARS_JSON_CHARS = 256_000;

const storage = new TavernStorage();
const storyLog = new StoryLogStore(storage.rootDir);
const imRelayManager = new ImRelayManager(storage);

function loadAppHtml(): string {
  const envPath = process.env.TAVERN_APP_HTML;
  const candidates = [
    envPath ? path.resolve(envPath) : null,
    path.resolve(__dirname, '../ui/index.html'),
    path.resolve(__dirname, '../../dist/ui/index.html'),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8');
    }
  }
  return '<!doctype html><html><body><h2>TavernInAGY UI not built yet</h2><p>Run <code>npm run build:ui</code>.</p></body></html>';
}

export function collectDynamicResourceDomains(
  store: Pick<TavernStorage, 'listCards' | 'listPresets'> &
    Partial<Pick<TavernStorage, 'listLorebooks' | 'getGlobalRegexScripts' | 'getGlobalHelperScripts'>> = storage,
): string[] {
  // Mainstream, trusted image hosts & public frontend/font CDNs commonly used by ST cards
  const origins = new Set<string>([
    // Global image hosts
    'https://files.catbox.moe',
    'https://litter.catbox.moe',
    'https://catbox.moe',
    'https://i.ibb.co',
    'https://ibb.co',
    'https://i.postimg.cc',
    'https://postimg.cc',
    'https://i.imgur.com',
    'https://imgur.com',
    'https://iili.io',
    'https://cdn.discordapp.com',
    'https://media.discordapp.net',
    'https://telegra.ph',
    'https://i.redd.it',
    'https://preview.redd.it',
    'https://i.pximg.net',
    'https://i.pixiv.re',
    'https://i.pixiv.cat',
    'https://pomf2.lain.la',
    'https://res.cloudinary.com',
    'https://utfs.io',
    'https://files.edgestore.dev',
    // CN / community image hosts
    'https://s2.loli.net',
    'https://s1.ax1x.com',
    'https://s21.ax1x.com',
    'https://z1.ax1x.com',
    'https://s3.bmp.ovh',
    'https://pic.imgdb.cn',
    'https://s1.imagehub.cc',
    'https://img.picui.cn',
    'https://img.picgo.net',
    'https://image.dooo.ng',
    'https://img2.imgtp.com',
    'https://p.sda1.dev',
    'https://i.miji.bid',
    'https://tc.z.wiki',
    'https://pleak.win',
    'https://i0.hdslb.com',
    'https://i1.hdslb.com',
    'https://i2.hdslb.com',
    'https://wx1.sinaimg.cn',
    'https://wx2.sinaimg.cn',
    'https://wx3.sinaimg.cn',
    'https://wx4.sinaimg.cn',
    // Git & public frontend / font CDNs
    'https://*.github.io',
    'https://*.gitlab.io',
    'https://*.pages.dev',
    'https://*.r2.dev',
    'https://*.r2.cloudflarestorage.com',
    'https://*.workers.dev',
    'https://*.vercel.app',
    'https://*.netlify.app',
    'https://raw.githubusercontent.com',
    'https://avatars.githubusercontent.com',
    'https://user-images.githubusercontent.com',
    'https://objects.githubusercontent.com',
    'https://gitgud.io',
    'https://gitee.com',
    'https://cdnjs.cloudflare.com',
    'https://cdn.jsdelivr.net',
    'https://testingcf.jsdelivr.net',
    'https://fastly.jsdelivr.net',
    'https://gcore.jsdelivr.net',
    'https://unpkg.com',
    'https://esm.sh',
    'https://cdn.bootcdn.net',
    'https://cdn.staticfile.org',
    'https://lib.baomitu.com',
    'https://fonts.googleapis.com',
    'https://fonts.gstatic.com',
    'https://fonts.loli.net',
    'https://gstatic.loli.net',
    'https://tupian.li',
    'https://esm.run',
    'https://cdn.skypack.dev',
    'https://ga.jspm.io',
    'https://cdn.tailwindcss.com',
    'https://cdn.staticfile.net',
    'https://s4.zstatic.net',
    'https://at.alicdn.com',
    'https://fontsapi.zeoseven.com',
    'https://*.imgckr.com',
    'https://*.xieka.icu',
    'https://*.jurieo.com',
  ]);
  const cards = store.listCards();
  const presets = store.listPresets();
  regexResourceOrigins(store.getGlobalRegexScripts?.() ?? [], origins);
  for (const helper of store.getGlobalHelperScripts?.() ?? []) {
    for (const o of getCachedHelperOrigins(helper)) origins.add(o);
  }
  for (const book of store.listLorebooks?.() ?? []) addCardMediaOrigins(book, undefined, origins);
  // Older assets were saved before lorebooks, extension strings and presets were indexed.
  for (const card of cards) addCardMediaOrigins(card.embeddedLorebook, card.customExtensions, origins);
  for (const asset of [...cards, ...presets]) {
    if (!asset.resourceOrigins) regexResourceOrigins(asset.regexScripts ?? [], origins);
    for (const helper of asset.tavernHelperScripts ?? []) {
      for (const origin of getCachedHelperOrigins(helper)) origins.add(origin);
    }
    for (const o of asset.resourceOrigins ?? []) {
      if (!o || o.includes('..')) continue;
      try {
        const u = new URL(o);
        if ((u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.includes('.') && !/^\.|\.$/.test(u.hostname)) {
          origins.add(u.origin);
        }
      } catch {
        // skip invalid origin
      }
    }
  }
  return Array.from(origins);
}

export function isOriginCoveredByResourceDomains(origin: string, domains: Iterable<string>): boolean {
  let target: URL;
  try { target = new URL(origin); } catch { return false; }
  if (!['http:', 'https:'].includes(target.protocol)) return false;
  for (const domain of domains) {
    if (target.origin === domain) return true;
    try {
      const allowed = new URL(domain);
      if (target.origin === allowed.origin) return true;
      if (allowed.hostname.startsWith('*.') && target.protocol === allowed.protocol &&
          target.port === allowed.port && target.hostname.endsWith(allowed.hostname.slice(1))) return true;
    } catch { /* Ignore malformed CSP entries. */ }
  }
  return false;
}

const globalHelperOriginsCache = new Map<string, string[]>();

const MAX_UPLOAD_CHUNK_CHARS = 512 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_PENDING_UPLOADS = 16;

function helperContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function assertJsonTextByteLimit(raw: string): string {
  if (Buffer.byteLength(raw, 'utf8') > MAX_UPLOAD_TOTAL_BYTES) {
    throw new Error(`JSON payload exceeds total byte limit of ${MAX_UPLOAD_TOTAL_BYTES} bytes`);
  }
  return raw;
}

function parseJsonText(raw: string): unknown {
  assertJsonTextByteLimit(raw);
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

function getCachedHelperOrigins(helper: { id?: string; content: string }): string[] {
  const sig = helperContentHash(helper.content);
  const cached = globalHelperOriginsCache.get(sig);
  if (cached) return cached;
  const set = new Set<string>();
  extractOriginsFromText(helper.content, set);
  const arr = Array.from(set);
  if (globalHelperOriginsCache.size > 64) globalHelperOriginsCache.clear();
  globalHelperOriginsCache.set(sig, arr);
  return arr;
}

function isHtmlBeautifyRegex(replaceString: string): boolean {
  return /<!doctype|<html|<style|<div|<script/i.test(replaceString);
}

function resolveCardBaseInitVar(
  card: CharacterCard,
  userName: string,
  greetingIndex = 0,
  extraLorebooks: Lorebook[] = [],
): { base: Record<string, unknown>; selectedGreeting: string } {
  const books = [...(card.embeddedLorebook ? [card.embeddedLorebook] : []), ...extraLorebooks];
  const fromBooks = extractInitVarFromLorebooks(books, userName, card.name);
  const allGreetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
  const clamped = Math.max(0, Math.min(Math.max(0, allGreetings.length - 1), greetingIndex));
  const selectedGreeting = allGreetings[clamped] ?? '';
  const fromGreeting = selectedGreeting ? extractInitVarFromText(selectedGreeting, userName, card.name) : null;
  const base =
    fromBooks && fromGreeting
      ? mergeInitVarDefaults(fromBooks, fromGreeting)
      : (fromBooks ?? fromGreeting ?? {});
  return { base, selectedGreeting };
}

function initCardMvuIfEmpty(
  card: CharacterCard,
  userName: string,
  greetingIndex = 0,
  extraLorebooks: Lorebook[] = [],
): Record<string, unknown> {
  const { base, selectedGreeting } = resolveCardBaseInitVar(card, userName, greetingIndex, extraLorebooks);
  if (selectedGreeting && /<update(?:variable)?>/i.test(selectedGreeting)) {
    return applyMvuUpdates(base, selectedGreeting, { userName, charName: card.name }).statData;
  }
  return base;
}

function getActiveStoryKey(config: TavernConfig): string {
  const cardId = config.activeCardId || 'default';
  const slotId = config.activeChatSlots?.[cardId] || 'default';
  return resolveStoryKey(cardId, slotId);
}

function syncSessionToStoryKey(config: TavernConfig, storyKey: string): void {
  const session = storage.getSession(DEFAULT_SESSION_ID);
  const turns = storyLog.readTurns(storyKey);
  const lastTurn = turns[turns.length - 1];
  const lastState = [...turns].reverse().find(t => t.statsSnapshot)?.statsSnapshot;
  const lastTurnWithStat = [...turns].reverse().find((t) => t.statData && (t.statDataReplaced || Object.keys(t.statData).length > 0));

  if (lastTurnWithStat?.statData) {
    session.statData = lastTurnWithStat.statData;
    if (config.activeCardId && !lastTurnWithStat.statDataReplaced) {
      const card = storage.getCard(config.activeCardId);
      if (card) {
        const greetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
        const activeLorebooks = (config.activeLorebookIds ?? [])
          .map((id) => storage.getLorebook(id))
          .filter((b): b is Lorebook => b !== null);
        const { base } = resolveCardBaseInitVar(card, config.userName || 'User', greetingIdx, activeLorebooks);
        if (Object.keys(base).some((k) => !(k in (session.statData ?? {})))) {
          session.statData = mergeInitVarDefaults(base, session.statData ?? {});
        }
      }
    }
  } else if (config.activeCardId) {
    const card = storage.getCard(config.activeCardId);
    const greetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
    const activeLorebooks = (config.activeLorebookIds ?? [])
      .map((id) => storage.getLorebook(id))
      .filter((b): b is Lorebook => b !== null);
    session.statData = card
      ? initCardMvuIfEmpty(card, config.userName || 'User', greetingIdx, activeLorebooks)
      : {};
  } else {
    session.statData = {};
  }

  session.state = { ...createDefaultState(), ...lastState };
  session.latestOptions = lastTurn?.options ?? [];
  session.storyContextEpoch = (session.storyContextEpoch ?? 0) + 1;
  clearTurnHandoff(session);
  storage.saveSession(session);
}

function extractActiveScopedVariables(
  session: SessionRuntime,
  storyKey: string,
  cardId: string,
  presetId: string,
): ScopedVariablesSnapshot {
  const buckets = session.scopedVariables;
  return {
    chat: buckets?.chatByStoryKey?.[storyKey] ?? {},
    character: buckets?.characterByCardId?.[cardId] ?? {},
    preset: buckets?.presetById?.[presetId] ?? {},
    global: buckets?.global ?? {},
    script: buckets?.scriptByStoryKey?.[storyKey] ?? {},
  };
}

function summarizeHelperScript(script: TavernHelperScript, index: number) {
  const contentHash = helperContentHash(script.content);
  return {
    index, id: script.id, name: script.name, enabled: script.enabled,
    button: script.button, charLength: script.content.length, contentHash,
  };
}

function summarizeRegexScript(script: RegexScript, index: number) {
  return {
    index,
    scriptName: script.scriptName,
    disabled: script.disabled,
    placement: script.placement,
    markdownOnly: Boolean(script.markdownOnly),
    promptOnly: Boolean(script.promptOnly),
    minDepth: script.minDepth ?? null,
    maxDepth: script.maxDepth ?? null,
    isSectionHeader: isRegexSection(script),
  };
}

function regexRevision(scripts: RegexScript[]): string {
  return createHash('sha256').update(JSON.stringify(scripts)).digest('hex');
}

// Match bootstrap's fallback for an empty or externally removed playthrough.
function getActiveStoryRevision(config: TavernConfig) {
  const cardId = config.activeCardId || 'default';
  const slot = config.activeCardId ? (config.activeChatSlots?.[cardId] || 'default') : 'default';
  let key = resolveStoryKey(cardId, slot);
  let stamp = storyLog.getFileRevision(key);
  if (stamp?.exists === false && slot !== 'default') {
    key = resolveStoryKey(cardId);
    stamp = storyLog.getFileRevision(key);
  }
  return { key, revision: stamp?.revision };
}

function buildBootstrapPayload(opts?: { omitAvatars?: boolean; slimForPanelOpen?: boolean }) {
  // Inactive personas are private to the dedicated app action, not every bootstrap.
  const { userPersonas: _omitPersonas, ...config } = storage.getConfig();
  // Stamp before reading so a concurrent append cannot give old text a new revision.
  const observedStory = opts?.slimForPanelOpen ? undefined : getActiveStoryRevision(config);
  const cards = storage.listCards();
  const presets = storage.listPresets();
  const globalScripts = storage.getGlobalRegexScripts();
  const lorebooks = storage.listLorebooks();
  const snapshots = opts?.slimForPanelOpen ? [] : storage.listSnapshots();
  const session = storage.getSession(DEFAULT_SESSION_ID);
  const cardId = config.activeCardId || 'default';
  const configuredSlot = config.activeChatSlots?.[cardId] || 'default';
  const chatSlots = config.activeCardId ? storyLog.listSlots(config.activeCardId, configuredSlot) : [];
  // Fall back to 'default' when the configured slot file is gone (manual delete / stale config),
  // otherwise the UI <select> would point at a non-existent option and render blank.
  const activeChatSlot =
    configuredSlot === 'default' || chatSlots.some((s) => s.slotId === configuredSlot)
      ? configuredSlot
      : 'default';
  const storyKey = resolveStoryKey(cardId, activeChatSlot);
  const storyTurns = opts?.slimForPanelOpen ? [] : storyLog.readTurns(storyKey);

  const activeCardObj = config.activeCardId ? cards.find((c) => c.id === config.activeCardId) : undefined;
  const activePresetObj = config.activePresetId ? presets.find((p) => p.id === config.activePresetId) : undefined;
  const globalHelpers = storage.getGlobalHelperScripts();
  const presetHelpers = activePresetObj?.tavernHelperScripts ?? [];
  const activeHelpers = withHelperScriptIds([
    ...globalHelpers,
    ...presetHelpers,
    ...(activeCardObj?.tavernHelperScripts ?? []),
  ]);
  const activeDisplayRegexScripts = opts?.omitAvatars
    ? undefined
    : resolveRegexScripts(globalScripts, activePresetObj, activeCardObj)
        .filter((r) => !r.disabled && !isRegexSection(r) && (r.markdownOnly || !r.promptOnly));

  return {
    config,
    cards: cards.map((c) => {
      const isActiveCard = c.id === config.activeCardId;
      const avatarSize = c.avatarDataUrl?.length ?? 0;
      const avatarDataUrl = !opts?.omitAvatars && isActiveCard && avatarSize <= CARD_AVATAR_RESPONSE_BUDGET
        ? c.avatarDataUrl
        : undefined;
      const allGreetings = isActiveCard ? [c.firstMessage, ...(c.alternateGreetings ?? [])] : undefined;
      const rawGreetingIdx = isActiveCard ? (config.activeGreetingIndices?.[storyKey] ?? 0) : 0;
      const activeGreetingIndex = allGreetings
        ? Math.max(0, Math.min(allGreetings.length - 1, rawGreetingIdx))
        : 0;
      return {
        id: c.id,
        name: c.name,
        description: '',
        personality: '',
        scenario: c.scenario.slice(0, 120),
        firstMessage: isActiveCard ? c.firstMessage : '',
        allGreetings,
        activeGreetingIndex,
        tags: c.tags,
        avatar: c.avatar,
        // Full card payload for the ACTIVE card only: in-floor sandbox widgets call
        // `getCharData()`, which previously returned a bare name because FloorRenderer never
        // received it. `customExtensions` intentionally stays out of bootstrap (it can embed
        // base64 portraits) and is delivered through `story_app_get_card_frontend` instead.
        charData: isActiveCard
          ? {
              name: c.name,
              description: c.description,
              personality: c.personality,
              scenario: c.scenario,
              first_mes: c.firstMessage,
              tags: c.tags,
            }
          : undefined,
        avatarDataUrl,
        avatarSize,
        hasEmbeddedLorebook: Boolean(c.embeddedLorebook),
        embeddedLorebookName: c.embeddedLorebook?.name,
        charWorldbookName: (typeof c.customExtensions?.world === 'string' && c.customExtensions.world) || c.embeddedLorebook?.name,
        embeddedLorebookCount: c.embeddedLorebook?.entries.length ?? 0,
        embeddedLorebookEntries: isActiveCard
          ? (c.embeddedLorebook?.entries ?? []).map((e) => ({
              uid: e.uid,
              entryKey: worldInfoEntryKey(e),
              comment: e.comment,
              keys: e.keys,
              constant: e.constant,
              enabled: e.enabled,
              order: e.order,
            }))
          : undefined,
        hasFrontendHtml: Boolean(
          c.regexScripts?.some((r) => !r.disabled && isHtmlBeautifyRegex(r.replaceString)),
        ),
        hasHelperScripts: Boolean(c.tavernHelperScripts?.some((s) => s.enabled)),
        uiTemplates: isActiveCard && c.uiTemplates?.length ? c.uiTemplates : undefined,
        regexScripts: isActiveCard ? (c.regexScripts ?? []).map(summarizeRegexScript) : undefined,
        regexRevision: isActiveCard ? regexRevision(c.regexScripts ?? []) : undefined,
        helperScripts: isActiveCard
          ? activeHelpers.slice(globalHelpers.length + presetHelpers.length).map(summarizeHelperScript)
          : undefined,
        importedAt: c.importedAt,
      };
    }),
    presets: presets.map((p) => ({
      id: p.id,
      name: p.name,
      regexCount: p.regexScripts.length,
      samplingMeta: p.samplingMeta,
      prompts: p.prompts.map((item) => {
        // Estimate realistic post-macro length for prompts containing huge {{random::...}} tables
        const hasRandom = item.content.includes('{{random::');
        const effectiveChars = hasRandom
          ? Math.max(100, Math.round(item.content.length / 80))
          : item.content.length;
        return {
          identifier: item.identifier,
          name: item.name,
          role: item.role,
          enabled: item.enabled,
          marker: item.marker,
          isSectionHeader: item.isSectionHeader,
          charLength: effectiveChars,
        };
      }),
      regexScripts: p.regexScripts.map(summarizeRegexScript),
      regexRevision: regexRevision(p.regexScripts),
      helperScripts: (p.id === config.activePresetId
        ? activeHelpers.slice(globalHelpers.length, globalHelpers.length + presetHelpers.length)
        : withHelperScriptIds(p.tavernHelperScripts ?? [])).map(summarizeHelperScript),
      importedAt: p.importedAt,
    })),
    globalRegexScripts: globalScripts.map(summarizeRegexScript),
    globalRegexRevision: regexRevision(globalScripts),
    globalHelperScripts: activeHelpers.slice(0, globalHelpers.length).map(summarizeHelperScript),
    activeDisplayRegexScripts,
    lorebooks: lorebooks.map((b) => ({
      id: b.id,
      name: b.name,
      entryCount: b.entries.length,
      constantCount: b.entries.filter((e) => e.constant && e.enabled).length,
      scanDepth: b.scanDepth,
      tokenBudget: b.tokenBudget,
      importedAt: b.importedAt,
    })),
    snapshots,
    sessionState: session.state,
    statData: readableMvuData(session.statData ?? {}),
    uiTemplateStates:
      !opts?.slimForPanelOpen && activeCardObj?.uiTemplates?.length
        ? resolveInitialUiTemplateStates(
            activeCardObj.uiTemplates,
            session.uiTemplateStatesByStoryKey?.[storyKey],
          )
        : undefined,
    scopedVariables: opts?.slimForPanelOpen
      ? undefined
      : extractActiveScopedVariables(session, storyKey, cardId, config.activePresetId || 'default'),
    latestOptions: session.latestOptions,
    earlierFloorCount: countStoryFloors(storyTurns.slice(0, -200)),
    storyTurns: storyTurns.slice(-200).map(({ statData: _omitStat, mvuCommands, ...slimTurn }) =>
      mvuCommands && slimTurn.turnId === storyTurns.at(-1)?.turnId ? { ...slimTurn, mvuCommands } : slimTurn),
    chatSlots,
    activeChatSlot,
    storyRevision: observedStory?.key === storyKey ? observedStory.revision : undefined,
    chatVariables: opts?.slimForPanelOpen
      ? undefined
      : (session.scopedVariables?.chatByStoryKey?.[storyKey] ?? {}),
    imBridgeStatus: buildSanitizedImBridgeStatus(storage),
    analyzerStatus: buildAnalyzerStatusSnapshot(storage),
    ...(opts?.slimForPanelOpen
      ? {}
      : { tableDbStatus: getTableDatabaseStatusSnapshot(storage, { skipDiskIfDisabled: true }) }),
    dataDir: storage.rootDir,
    versionInfo: readInstalledVersionInfo(),
  };
}

export const RUNTIME_VERSION = '0.10.0';

export interface InstalledVersionInfo {
  runtimeVersion: string;
  manifestVersion?: string;
}

export function readInstalledVersionInfo(
  manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugin.json'),
): InstalledVersionInfo {
  try {
    if (!fs.existsSync(manifestPath)) {
      return { runtimeVersion: RUNTIME_VERSION };
    }
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { version?: unknown };
    const manifestVersion = typeof raw?.version === 'string' ? raw.version.trim() : '';
    return manifestVersion
      ? { runtimeVersion: RUNTIME_VERSION, manifestVersion }
      : { runtimeVersion: RUNTIME_VERSION };
  } catch {
    return { runtimeVersion: RUNTIME_VERSION };
  }
}

export const server = new McpServer({
  name: 'tavern-in-agy',
  version: RUNTIME_VERSION,
});

// Static allowlist of trusted read-only public CDNs for CSP `connectDomains`.
// Intentionally excludes dynamically scanned card origins so untrusted cards cannot exfiltrate
// story/state data via `fetch()`/`XHR` to arbitrary external endpoints, while still allowing
// mainstream cards to fetch JSON manifests, fonts, or ESM/WASM modules from public CDNs.
export const TRUSTED_CONNECT_DOMAINS: readonly string[] = [
  'https://raw.githubusercontent.com',
  'https://objects.githubusercontent.com',
  'https://cdnjs.cloudflare.com',
  'https://cdn.jsdelivr.net',
  'https://testingcf.jsdelivr.net',
  'https://fastly.jsdelivr.net',
  'https://gcore.jsdelivr.net',
  'https://unpkg.com',
  'https://esm.sh',
  'https://cdn.bootcdn.net',
  'https://cdn.staticfile.org',
  'https://lib.baomitu.com',
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
  'https://fonts.loli.net',
  'https://gstatic.loli.net',
];

// UI Resource (SEP-1865 MCP App) with dynamic image/script/module CSP domains
// automatically collected from imported cards, presets, and helper scripts.
export function buildAppResourceMetadata(resourceDomains = collectDynamicResourceDomains()) {
  const httpsDomains = resourceDomains.filter(d => d.startsWith('https://'));
  return {
    description: 'TavernInAGY interactive Roleplay console',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
        csp: {
          resourceDomains: [...new Set([...resourceDomains, 'blob:'])],
          connectDomains: [...new Set([...TRUSTED_CONNECT_DOMAINS, ...httpsDomains])],
        },
      },
    },
  };
}

let lastServedResourceDomains = collectDynamicResourceDomains();
const tavernAppResource = server.resource(
  'tavern-app', APP_URI, buildAppResourceMetadata(lastServedResourceDomains),
  async () => {
    const metadata = buildAppResourceMetadata();
    const text = loadAppHtml();
    lastServedResourceDomains = metadata._meta.ui.csp.resourceDomains;
    return { contents: [{ uri: APP_URI, mimeType: metadata.mimeType, text, _meta: metadata._meta }] };
  },
);

function syncAppResourceMetadata() {
  tavernAppResource.update({ metadata: buildAppResourceMetadata() });
}

function importBootstrapPayload(asset: { resourceOrigins?: string[] }) {
  syncAppResourceMetadata();
  const addedResourceOrigins = (asset.resourceOrigins ?? []).filter(
    (origin) => !isOriginCoveredByResourceDomains(origin, lastServedResourceDomains),
  );
  return { ...buildBootstrapPayload(), addedResourceOrigins };
}

function regexResourceOrigins(scripts: readonly RegexScript[], origins = new Set<string>()): Set<string> {
  for (const script of scripts) extractOriginsFromText(script.replaceString, origins);
  return origins;
}

function withRegexScripts<T extends CharacterCard | Preset>(asset: T, regexScripts: RegexScript[]): T {
  // Rebuild the media index from the current rules and the asset's other media sources.
  const origins = regexResourceOrigins(regexScripts);
  for (const helper of asset.tavernHelperScripts ?? []) extractOriginsFromText(helper.content, origins);
  if ('firstMessage' in asset) {
    extractOriginsFromText(asset.firstMessage, origins);
    for (const greeting of asset.alternateGreetings ?? []) extractOriginsFromText(greeting, origins);
    addCardMediaOrigins(asset.embeddedLorebook, asset.customExtensions, origins);
  }
  const originList = Array.from(origins);
  return { ...asset, regexScripts, resourceOrigins: originList.length > 0 ? originList : undefined };
}

const regexTargetSchema = {
  scope: z.enum(['global', 'preset', 'card']),
  targetId: z.string().optional(),
  revision: z.string(),
};

const regexRuleSchema = {
  ...regexTargetSchema,
  index: z.number().int().nonnegative(),
};

const regexEditSchema = z.object({
  scriptName: z.string().refine(name => name.trim().length > 0, '正则名称不能为空'),
  findRegex: z.string(),
  replaceString: z.string(),
  disabled: z.boolean(),
  placement: z.array(z.number().int()),
  trimStrings: z.array(z.string()),
  markdownOnly: z.boolean(),
  promptOnly: z.boolean(),
  minDepth: z.number().int().nullable(),
  maxDepth: z.number().int().nullable(),
  substituteRegex: z.number().int().min(0).max(2),
  runOnEdit: z.boolean(),
}).partial().strict();

function resolveRegexTarget(scope: z.infer<typeof regexTargetSchema.scope>, id: string | undefined, revision: string) {
  let scripts: RegexScript[];
  let save: (next: RegexScript[]) => void;
  if (scope === 'global') {
    scripts = storage.getGlobalRegexScripts();
    save = (next) => storage.saveGlobalRegexScripts(next);
  } else {
    if (!id) throw new Error('请先选择正则的导入目标');
    if (scope === 'preset') {
      const preset = storage.getPreset(id);
      if (!preset || preset.id !== id) throw new Error('目标预设已不存在');
      scripts = preset.regexScripts;
      save = (next) => storage.savePreset(withRegexScripts(preset, next));
    } else {
      const card = storage.getCard(id);
      if (!card || card.id !== id) throw new Error('目标角色卡已不存在');
      scripts = card.regexScripts ?? [];
      save = (next) => storage.saveCard(withRegexScripts(card, next));
    }
  }
  if (regexRevision(scripts) !== revision) throw new Error('正则列表已经变更，请刷新后重试');
  return { scripts, save };
}

// Side-pane & Global Entrypoint Tool
server.registerTool(
  'story_open_panel',
  {
    title: 'TavernInAGY',
    description: 'Open the TavernInAGY Roleplay console in the side pane.',
    inputSchema: {},
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'TavernInAGY' },
          { type: 'global', title: 'TavernInAGY' },
        ],
      },
    },
  },
  async () => {
    const payload = buildBootstrapPayload({ omitAvatars: true, slimForPanelOpen: true });
    const activeCard = payload.cards.find((c) => c.id === payload.config.activeCardId);
    const activePreset = payload.presets.find((p) => p.id === payload.config.activePresetId);
    return {
      content: [
        {
          type: 'text',
          text: `TavernInAGY panel opened. Active card: ${activeCard?.name ?? 'None'}, Active preset: ${activePreset?.name ?? 'None'}, Lorebooks: ${payload.config.activeLorebookIds.length}.`,
        },
      ],
      structuredContent: { ...payload, panelPreview: true },
    };
  },
);

// --- Model-Visible RP Engine Tools ---

server.registerTool(
  'story_commit_turn',
  {
    title: 'Commit RP Turn & Refresh MVU Panel',
    description:
      'Primary single-delivery channel for TavernInAGY RP turns. Pass the complete turn output (including all preset/card CoT, option tags, MVU <update> blocks, <StatusPlaceHolderImpl/>, and story prose) in `narrative` so the side-pane renderer applies preset & card display regexes faithfully, persists the JSONL floor, and applies MVU updates. Do not duplicate story prose in the main chat reply—reply with only a 1-line status index after calling this tool.',
    inputSchema: {
      conversationId: z.string().nullish(),
      turnId: z.string().nullish().describe('Copy the current [Current Story Turn] turnId from the hook context.'),
      userMessage: z.string().nullish(),
      narrative: z.string(),
      thought: z.string().nullish(),
      location: z.string().nullish(),
      timeOfDay: z.string().nullish(),
      mood: z.string().nullish(),
      outfit: z.string().nullish(),
      affection: z.union([z.number(), z.string()]).nullish(),
      affectionDelta: z.union([z.number(), z.string()]).nullish(),
      inventory: z.array(z.union([z.string(), z.number()])).nullish(),
      activeGoals: z.array(z.union([z.string(), z.number()])).nullish(),
      summary: z.string().nullish(),
      customFields: z.record(z.unknown()).nullish(),
      options: z
        .array(
          z.union([
            z.string(),
            z.object({
              label: z.string().nullish(),
              category: z.string().nullish(),
              text: z.string().nullish(),
            }),
          ]),
        )
        .nullish(),
    },
  },
  async (args) => {
    const committed = await commitStoryTurn(args, storage, storyLog);
    if (!committed.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: committed.errorMessage }],
      };
    }

    // Return a slim delta payload (~1 KB instead of full bootstrap) to keep conversation trajectory lean;
    // omit per-turn statData snapshot from wire payload (already persisted to JSONL for rollback and returned once at top-level).
    return {
      content: [
        {
          type: 'text',
          text: committed.summaryText,
        },
      ],
      structuredContent: {
        delta: true,
        committedTurn: committed.slimCommittedTurn,
        sessionState: committed.sessionState,
        statData: committed.statData,
        ...(committed.uiTemplateStates ? { uiTemplateStates: committed.uiTemplateStates } : {}),
        latestOptions: committed.latestOptions,
        ...(committed.analyzerEval.queuedCount > 0 ? { pendingAnalysis: committed.analyzerEval } : {}),
      },
    };
  },
);

server.registerTool(
  'story_get_state',
  {
    title: 'Get Live RP State & MVU stat_data',
    description:
      'Read the active character card summary, current live RP state, MVU `stat_data`, and active preset name. Pass `pullAnalyzerJob: true` inside `story-analyzer` to pull a queued background job, or `runPlotPlan: true` inside `story-director` to run QRF pre-generation plot planning.',
    inputSchema: {
      conversationId: z.string().optional(),
      pullAnalyzerJob: z.boolean().optional(),
      runPlotPlan: z.boolean().optional(),
    },
  },
  async (args, { signal }) => {
    if (args.runPlotPlan) {
      const plotRes = await runExternalApiPlotPlan(storage, { signal });
      return {
        content: [{ type: 'text', text: `${plotRes.summary} [PLOT_READY]` }],
        structuredContent: { plotPlan: plotRes },
      };
    }
    if (args.pullAnalyzerJob) {
      const popped = popAndBuildNextSubagentJob(storage);
      if (!popped) {
        return {
          content: [{ type: 'text', text: 'No pending background archive analysis job in queue. [REMAINING:0]' }],
          structuredContent: { analyzerJob: null, remainingAfterPop: 0 },
        };
      }
      return {
        content: [{ type: 'text', text: popped.systemMessage }],
        structuredContent: {
          analyzerJob: {
            jobId: popped.job.jobId,
            taskKey: popped.job.taskKey,
            displayName: popped.job.displayName,
            remainingAfterPop: popped.remainingAfterPop,
          },
        },
      };
    }
    const config = storage.getConfig();
    const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
    const preset = config.activePresetId ? storage.getPreset(config.activePresetId) : null;
    const session = storage.getSession(DEFAULT_SESSION_ID);
    const data = {
      enabled: config.enabled,
      activeCard: card ? { id: card.id, name: card.name, scenario: card.scenario } : null,
      activePreset: preset ? { id: preset.id, name: preset.name } : null,
      state: session.state,
      statData: readableMvuData(session.statData ?? {}),
      turnCount: session.turnCount,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  },
);

server.registerTool(
  'story_update_state',
  {
    title: 'Update Live RP State',
    description:
      'Persist updates to live Roleplay state (location, timeOfDay, mood, outfit, affection, inventory, activeGoals, summary, customFields).',
    inputSchema: {
      conversationId: z.string().optional(),
      location: z.string().optional(),
      timeOfDay: z.string().optional(),
      mood: z.string().optional(),
      outfit: z.string().optional(),
      affection: z.number().optional(),
      affectionDelta: z.number().optional(),
      inventory: z.array(z.string()).optional(),
      activeGoals: z.array(z.string()).optional(),
      summary: z.string().optional(),
      customFields: z.record(z.string()).optional(),
      analysisCommit: z
        .object({
          jobId: z.string(),
          content: z.string(),
        })
        .optional(),
    },
  },
  async (args) => {
    if (args.analysisCommit) {
      const committed = commitSubagentAnalysisResult(storage, args.analysisCommit);
      const isPlotCommit = committed.jobKind === 'plot_plan';
      return {
        content: [
          {
            type: 'text',
            text: isPlotCommit
              ? committed.ok
                ? `Plot plan saved: ${committed.displayName ?? 'QRF'} [PLOT_READY]`
                : `Plot plan failed: ${committed.reason ?? 'unknown error'} [PLOT_READY]`
              : committed.ok
                ? `Archive analysis saved: ${committed.displayName ?? committed.outputKey ?? 'done'} [REMAINING:${committed.remainingCount}]`
                : `Archive analysis failed: ${committed.reason ?? 'unknown error'} [REMAINING:${committed.remainingCount}]`,
          },
        ],
        structuredContent: { analysisCommit: committed },
        ...(committed.ok ? {} : { isError: true }),
      };
    }

    // Always write to canonical shared 'default' session so UI and hooks stay consistent
    const session = storage.getSession(DEFAULT_SESSION_ID);
    const st = session.state;
    if (args.location !== undefined) st.location = args.location;
    if (args.timeOfDay !== undefined) st.timeOfDay = args.timeOfDay;
    if (args.mood !== undefined) st.mood = args.mood;
    if (args.outfit !== undefined) st.outfit = args.outfit;
    if (args.affection !== undefined) st.affection = args.affection;
    if (args.affectionDelta !== undefined) st.affection += args.affectionDelta;
    if (args.inventory !== undefined) st.inventory = args.inventory;
    if (args.activeGoals !== undefined) st.activeGoals = args.activeGoals;
    if (args.summary !== undefined) st.summary = args.summary;
    if (args.customFields !== undefined) {
      st.customFields = { ...st.customFields, ...args.customFields };
    }
    st.updatedAt = new Date().toISOString();
    storage.saveSession(session);

    return {
      content: [{ type: 'text', text: `Live RP state updated: ${JSON.stringify(st)}` }],
      structuredContent: { state: st },
    };
  },
);

server.registerTool(
  'story_search_lorebook',
  {
    title: 'Search Active Lorebooks',
    description: 'Search active World Info / Lorebooks and embedded character book by query text.',
    inputSchema: {
      query: z.string(),
    },
  },
  async ({ query }) => {
    const config = storage.getConfig();
    const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
    const books: Lorebook[] = config.activeLorebookIds
      .map((id) => storage.getLorebook(id))
      .filter((b): b is Lorebook => b !== null);
    if (card && resolvePeriodicAnalyzerConfig(config.periodicAnalyzer).enabled) {
      const chatAnalysisBook = storage.getChatAnalysisLorebook(getActiveStoryKey(config));
      if (chatAnalysisBook) books.push(chatAnalysisBook);
    }
    if (card && resolveTableDatabaseConfig(config.tableDatabase).enabled) {
      const tableDbBook = loadActiveTableDbLorebook(storage, getActiveStoryKey(config));
      if (tableDbBook) books.push(tableDbBook);
    }
    if (card?.embeddedLorebook) books.unshift(card.embeddedLorebook);

    const res = scanLorebooks(books, {
      recentMessages: [query],
      currentTurn: 1,
      cooldownTurns: 0,
      injectedLorebookTurns: {},
    });

    const hits = res.triggered.map((x) => ({
      comment: x.entry.comment,
      keys: x.entry.keys,
      content: x.entry.content,
    }));

    return {
      content: [
        {
          type: 'text',
          text: hits.length > 0 ? JSON.stringify(hits, null, 2) : 'No matching lorebook entries found.',
        },
      ],
      structuredContent: { hits },
    };
  },
);

server.registerTool(
  'story_save_snapshot',
  {
    title: 'Save Story Snapshot',
    description:
      'Save a checkpoint snapshot of current RP state and recent summary for branching or resuming in a fresh conversation.',
    inputSchema: {
      title: z.string(),
      summary: z.string().optional(),
      conversationId: z.string().optional(),
    },
  },
  async ({ title, summary }) => {
    const config = storage.getConfig();
    const session = storage.getSession(DEFAULT_SESSION_ID);
    if (summary) {
      session.state.summary = summary;
      storage.saveSession(session);
    }
    const snap = storage.saveSnapshot({
      id: `snap-${Date.now()}`,
      title,
      cardId: config.activeCardId,
      presetId: config.activePresetId,
      state: { ...session.state },
      variables: { ...session.variables },
      recentMessages: session.recentMessages.slice(-10),
      createdAt: new Date().toISOString(),
    });
    return {
      content: [{ type: 'text', text: `Saved snapshot "${snap.title}" (${snap.id}).` }],
      structuredContent: { snapshot: snap },
    };
  },
);

// --- App-Only Tools (hidden from model, called by Side-Pane MCP App) ---

const APP_ONLY_META = { ui: { visibility: ['app'] as const } };

type AppActionExtra = { signal: AbortSignal };
type AppActionResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

interface RegisteredAppAction {
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (args: Record<string, unknown>, extra: AppActionExtra) => Promise<AppActionResult> | AppActionResult;
}

const appActions = new Map<string, RegisteredAppAction>();

function registerAppAction<TShape extends z.ZodRawShape>(
  name: string,
  config: {
    title?: string;
    description?: string;
    inputSchema: TShape;
    _meta?: typeof APP_ONLY_META;
  },
  handler: (
    args: z.infer<z.ZodObject<TShape>>,
    extra: AppActionExtra,
  ) => Promise<AppActionResult> | AppActionResult,
) {
  appActions.set(name, {
    schema: z.object(config.inputSchema),
    handler: handler as RegisteredAppAction['handler'],
  });
}

server.registerTool(
  'story_app_call',
  {
    title: 'TavernInAGY App Action',
    description: 'Unified side-pane action dispatcher for TavernInAGY MCP App.',
    inputSchema: {
      action: z.string(),
      params: z.record(z.string(), z.unknown()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ action, params }, extra) => {
    const entry = appActions.get(action);
    if (!entry) {
      throw new Error(`Unknown app action: ${action}`);
    }
    const parsed = entry.schema.parse(params ?? {});
    return entry.handler(parsed, extra);
  },
);

registerAppAction('story_app_proxy_chat_api', {
  title: 'Card External Model API',
  description: 'Forward an opted-in card request to its configured OpenAI-compatible endpoint.',
  inputSchema: {
    mode: z.enum(['status', 'generate', 'models_get']),
    payload: z.record(z.unknown()).optional(),
    url: z.string().optional(),
    apiKey: z.string().optional(),
  },
  _meta: APP_ONLY_META,
}, (args, { signal }) => proxyChatApi(args, storage.getConfig().allowExternalApiProxy === true, signal));

registerAppAction(
  'story_app_bootstrap',
  {
    title: 'Bootstrap App Data',
    description: 'Fetch all side-pane UI data, or check a known story revision when waiting for a new turn.',
    inputSchema: { knownStoryRevision: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ knownStoryRevision }) => {
    if (knownStoryRevision && knownStoryRevision === getActiveStoryRevision(storage.getConfig()).revision) {
      return { content: [], structuredContent: { storyUnchanged: true } };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_card_avatars',
  {
    title: 'Get Character Card Thumbnails',
    description: 'Fetch bounded thumbnails for the character cards visible on the current library page.',
    inputSchema: { ids: z.array(z.string().max(256)).max(CARD_LIBRARY_PAGE_SIZE) },
    _meta: APP_ONLY_META,
  },
  ({ ids }) => {
    const avatars: Array<{ id: string; dataUrl: string }> = [];
    let remainingBudget = CARD_AVATAR_RESPONSE_BUDGET;
    for (const id of new Set(ids)) {
      const card = storage.getCard(id);
      const dataUrl = card?.avatarDataUrl;
      if (card?.id !== id || !dataUrl || dataUrl.length > remainingBudget ||
          !/^data:image\/(?:jpeg|png|webp|gif);base64,/i.test(dataUrl)) continue;
      avatars.push({ id, dataUrl });
      remainingBudget -= dataUrl.length;
    }
    return { content: [], structuredContent: { avatars } };
  },
);

registerAppAction(
  'story_app_card_favorites',
  {
    title: 'Read or Update Character Card Favorites',
    description: 'Read the favorites shelf, or set the favorite flag for one character card.',
    inputSchema: { change: z.object({ id: z.string().max(256), favorite: z.boolean() }).optional() },
    _meta: APP_ONLY_META,
  },
  ({ change }) => ({
    content: [],
    structuredContent: {
      favoriteIds: change
        ? storage.setCardFavorite(change.id, change.favorite)
        : storage.listCardFavoriteIds(),
    },
  }),
);

function serializeWorldbookEntryForSandbox(e: Lorebook['entries'][number]) {
  return {
    uid: /^(0|[1-9]\d*)$/.test(e.uid) && Number.isSafeInteger(Number(e.uid)) ? Number(e.uid) : e.uid,
    entryKey: worldInfoEntryKey(e),
    name: e.comment,
    comment: e.comment,
    enabled: e.enabled,
    disable: !e.enabled,
    content: e.content,
    keys: e.keys,
    secondary_keys: e.secondaryKeys,
    constant: e.constant,
    selective: e.selective,
    selective_logic: e.selectiveLogic,
    order: e.order,
    position: e.position,
    depth: e.depth,
    role: e.role,
    case_sensitive: e.caseSensitive,
    match_whole_words: e.matchWholeWords,
    exclude_recursion: e.excludeRecursion,
    prevent_recursion: e.preventRecursion,
    delay_until_recursion: e.delayUntilRecursion,
    strategy: {
      type: e.constant ? ('constant' as const) : ('selective' as const),
      keys: e.keys,
      keys_secondary: {
        logic:
          e.selectiveLogic === 3
            ? 'and_all'
            : e.selectiveLogic === 2
              ? 'not_any'
              : e.selectiveLogic === 1
                ? 'not_all'
                : 'and_any',
        keys: e.secondaryKeys,
      },
      scan_depth: e.scanDepth ?? ('same_as_global' as const),
    },
  };
}

function normalizeSandboxEntryToLorebookEntry(
  raw: Record<string, unknown>,
  fallbackIndex: number,
): Lorebook['entries'][number] {
  const strat =
    raw.strategy && typeof raw.strategy === 'object'
      ? (raw.strategy as Record<string, unknown>)
      : null;
  const stratSec =
    strat?.keys_secondary && typeof strat.keys_secondary === 'object'
      ? (strat.keys_secondary as Record<string, unknown>)
      : null;
  const keys = Array.isArray(raw.keys)
    ? raw.keys.map(String)
    : Array.isArray(strat?.keys)
      ? (strat.keys as unknown[]).map(String)
      : [];
  const secondaryKeys = Array.isArray(raw.secondary_keys)
    ? raw.secondary_keys.map(String)
    : Array.isArray(raw.secondaryKeys)
      ? raw.secondaryKeys.map(String)
      : Array.isArray(stratSec?.keys)
        ? (stratSec.keys as unknown[]).map(String)
        : [];
  const constant =
    typeof raw.constant === 'boolean'
      ? raw.constant
      : strat?.type === 'constant';
  const enabled =
    typeof raw.enabled === 'boolean'
      ? raw.enabled
      : typeof raw.disable === 'boolean'
        ? !raw.disable
        : true;
  const rawLogic = raw.selective_logic ?? raw.selectiveLogic;
  let selectiveLogic: 0 | 1 | 2 | 3 = 0;
  if (rawLogic === 1 || rawLogic === 2 || rawLogic === 3) {
    selectiveLogic = rawLogic;
  } else if (stratSec?.logic === 'and_all') {
    selectiveLogic = 3;
  } else if (stratSec?.logic === 'not_any') {
    selectiveLogic = 2;
  } else if (stratSec?.logic === 'not_all') {
    selectiveLogic = 1;
  }
  const posRaw = String(raw.position ?? 'after_char');
  const position: 'before_char' | 'after_char' | 'in_chat' =
    posRaw === 'before_char' || posRaw === 'in_chat' ? posRaw : 'after_char';
  const roleRaw = raw.role;
  const role: 'system' | 'user' | 'assistant' | undefined =
    roleRaw === 'system' || roleRaw === 'user' || roleRaw === 'assistant' ? roleRaw : undefined;
  return {
    uid:
      raw.uid !== undefined && raw.uid !== null && String(raw.uid) !== ''
        ? String(raw.uid)
        : `wb-${Date.now()}-${fallbackIndex}`,
    keys,
    secondaryKeys,
    selective: typeof raw.selective === 'boolean' ? raw.selective : !constant,
    selectiveLogic,
    constant,
    content: typeof raw.content === 'string' ? raw.content : '',
    comment:
      typeof raw.comment === 'string'
        ? raw.comment
        : typeof raw.name === 'string'
          ? raw.name
          : '',
    enabled,
    order: typeof raw.order === 'number' && !Number.isNaN(raw.order) ? raw.order : 100,
    position,
    depth: typeof raw.depth === 'number' ? raw.depth : undefined,
    role,
    caseSensitive:
      typeof raw.case_sensitive === 'boolean'
        ? raw.case_sensitive
        : typeof raw.caseSensitive === 'boolean'
          ? raw.caseSensitive
          : undefined,
    matchWholeWords:
      typeof raw.match_whole_words === 'boolean'
        ? raw.match_whole_words
        : typeof raw.matchWholeWords === 'boolean'
          ? raw.matchWholeWords
          : undefined,
    excludeRecursion:
      typeof raw.exclude_recursion === 'boolean'
        ? raw.exclude_recursion
        : typeof raw.excludeRecursion === 'boolean'
          ? raw.excludeRecursion
          : undefined,
    preventRecursion:
      typeof raw.prevent_recursion === 'boolean'
        ? raw.prevent_recursion
        : typeof raw.preventRecursion === 'boolean'
          ? raw.preventRecursion
          : undefined,
    delayUntilRecursion:
      typeof raw.delay_until_recursion === 'boolean'
        ? raw.delay_until_recursion
        : typeof raw.delayUntilRecursion === 'boolean'
          ? raw.delayUntilRecursion
          : undefined,
    scanDepth:
      typeof strat?.scan_depth === 'number'
        ? strat.scan_depth
        : typeof raw.scanDepth === 'number'
          ? raw.scanDepth
          : undefined,
  };
}

export function sanitizeExportFilename(raw: string): string {
  const base = path.basename(String(raw || '').replace(/\\/g, '/')).trim();
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `tavern-export-${Date.now()}.json`;
  }
  return cleaned.slice(0, 120);
}

export function resolveExportDir(storageRoot = storage.rootDir): string {
  if (process.env.TAVERN_EXPORT_DIR?.trim()) {
    return path.resolve(process.env.TAVERN_EXPORT_DIR.trim());
  }
  const downloads = path.join(os.homedir(), 'Downloads');
  if (fs.existsSync(downloads)) {
    return downloads;
  }
  return path.join(storageRoot, 'exports');
}

const MAX_EXPORT_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXPORT_EXTENSIONS = new Set([
  '.json',
  '.txt',
  '.md',
  '.csv',
  '.yaml',
  '.yml',
  '.log',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.pdf',
  '.zip',
]);

registerAppAction(
  'story_app_save_export',
  {
    title: 'Save Exported Card/Diagnostic File Locally',
    description:
      'Saves a user-triggered export file (e.g. character profile JSON, battle diagnostic JSON, backup JSON) into the local Downloads or exports directory when the host webview omits allow-downloads.',
    inputSchema: {
      filename: z.string(),
      content: z.string(),
      encoding: z.enum(['utf8', 'base64']).optional(),
      mimeType: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, content, encoding }) => {
    const safeName = sanitizeExportFilename(filename);
    const ext = path.extname(safeName).toLowerCase();
    if (!ALLOWED_EXPORT_EXTENSIONS.has(ext)) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `拒绝导出不安全或不支持的文件类型 (${ext || '无扩展名'})，仅允许导出 ${[...ALLOWED_EXPORT_EXTENSIONS].join(', ')}`,
          },
        ],
      };
    }
    const buf = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8');
    if (buf.byteLength > MAX_EXPORT_BYTES) {
      return {
        isError: true,
        content: [{ type: 'text', text: `导出文件超过 20MB 上限 (${buf.byteLength} bytes)` }],
      };
    }
    const dir = resolveExportDir();
    fs.mkdirSync(dir, { recursive: true });
    const parsed = path.parse(safeName);
    let candidate = safeName;
    let targetPath = path.join(dir, candidate);
    for (let i = 1; i < 1000 && fs.existsSync(targetPath); i++) {
      candidate = `${parsed.name} (${i})${parsed.ext}`;
      targetPath = path.join(dir, candidate);
    }
    fs.writeFileSync(targetPath, buf);
    return {
      content: [{ type: 'text', text: `已保存导出文件: ${targetPath}` }],
      structuredContent: { ok: true, savedPath: targetPath, filename: candidate, bytes: buf.byteLength },
    };
  },
);

registerAppAction(
  'story_app_get_card_frontend',
  {
    title: 'Get Active Card Frontend Assets',
    description: 'Fetch the active card HTML status-bar regexes, tavern_helper scripts, worldbook snapshots, and custom extensions for the side-pane TavernHelper shim.',
    inputSchema: {
      cardId: z.string().optional(),
      skipScriptIds: z.array(z.string()).optional(),
      skipScriptHashes: z.record(z.string(), z.string()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, skipScriptIds, skipScriptHashes }) => {
    const config = storage.getConfig();
    const explicitCardId = cardId !== undefined;
    const id = explicitCardId ? cardId : config.activeCardId;
    const card = id ? storage.getCard(id) : null;
    const activePreset = config.activePresetId ? storage.getPreset(config.activePresetId) : null;
    const globalHelpers = storage.getGlobalHelperScripts();
    const allPresets = storage.listPresets();
    const globalRegexes = storage.getGlobalRegexScripts().map((r, i) => toTavernRegex(r, i));
    if (!card && (explicitCardId || Boolean(id) || (!activePreset && globalHelpers.length === 0))) {
      return {
        content: [{ type: 'text', text: explicitCardId ? `card not found: ${cardId}` : 'no active card' }],
        structuredContent: {
          htmlTemplates: [],
          helperScripts: [],
          customExtensions: {},
          worldbookNames: [],
          charWorldbookName: null,
          presetNames: allPresets.map((p) => p.name),
          activePresetName: null,
          activePresetData: null,
          globalRegexes,
          presetRegexes: [],
          charRegexes: [],
        },
      };
    }
    const htmlTemplates = (card?.regexScripts ?? [])
      .filter((r) => !r.disabled && isHtmlBeautifyRegex(r.replaceString))
      .map((r) => ({
        name: r.scriptName,
        findRegex: r.findRegex,
        html: r.replaceString
          // A standalone preview has no regex match to supply the retained prose ($1).
          .replace(/^\s*(?:\$(?:\d+|&)\s*)+(?=```|<!doctype\b|<html\b)/i, '')
          .replace(/^\s*```(?:html)?\s*/i, '')
          .replace(/\s*```\s*$/i, ''),
      }));

    const skipSet = new Set(Array.isArray(skipScriptIds) ? skipScriptIds : []);
    const hasHashMap = skipScriptHashes !== undefined;
    const helperScripts = withHelperScriptIds([
      ...globalHelpers.map((s) => ({ ...s, source: 'global' as const })),
      ...(activePreset?.tavernHelperScripts ?? []).map((s) => ({ ...s, source: 'preset' as const })),
      ...(card?.tavernHelperScripts ?? []).map((s) => ({ ...s, source: 'card' as const })),
    ])
      .filter((script) => script.enabled)
      .map((script) => {
        const contentHash = helperContentHash(script.content);
        const shouldOmit = hasHashMap
          ? skipScriptHashes[script.id] === contentHash
          : skipSet.has(script.id);
        return shouldOmit
          ? { ...script, content: '', omittedContent: true, contentHash }
          : { ...script, contentHash };
      });

    // Send only lightweight worldbook names at bootstrap; full entries are fetched on-demand via
    // `story_app_get_worldbook` so huge worldbooks are never truncated or bloat startup payloads.
    const worldbookNames: string[] = [];
    if (card?.embeddedLorebook?.name) {
      worldbookNames.push(card.embeddedLorebook.name);
    }
    for (const lbId of config.activeLorebookIds) {
      const lb = storage.getLorebook(lbId);
      if (lb?.name && !worldbookNames.includes(lb.name)) {
        worldbookNames.push(lb.name);
      }
    }

    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        cardId: card?.id ?? '',
        cardName: card?.name ?? 'Character',
        presetId: activePreset?.id ?? null,
        htmlTemplates,
        helperScripts,
        customExtensions: card?.customExtensions ?? {},
        worldbookNames,
        charWorldbookName: card?.embeddedLorebook?.name ?? null,
        presetNames: allPresets.map((p) => p.name),
        activePresetName: activePreset?.name ?? null,
        activePresetData: activePreset ? toTavernPreset(activePreset) : null,
        globalRegexes,
        presetRegexes: (activePreset?.regexScripts ?? []).map((r, i) => toTavernRegex(r, i)),
        charRegexes: (card?.regexScripts ?? []).map((r, i) => toTavernRegex(r, i)),
        charData: card ? {
          name: card.name,
          avatar: card.avatar,
          description: card.description,
          personality: card.personality,
          scenario: card.scenario,
          first_mes: card.firstMessage,
          tags: card.tags,
        } : undefined,
      },
    };
  },
);

function findBoundWorldbook(name: string, expectedCardId?: string) {
  const cardId = storage.getConfig().activeCardId;
  if (expectedCardId !== undefined && (cardId ?? '') !== expectedCardId) throw new Error('角色已切换，请重新读取世界书');
  const card = cardId ? storage.getCard(cardId) : null;
  const embedded = card?.embeddedLorebook;
  if (card && embedded && [embedded.name, embedded.id, card.customExtensions?.world].includes(name)) {
    return { book: embedded, save(book: Lorebook) { card.embeddedLorebook = book; storage.saveCard(card); } };
  }
  const book = storage.listLorebooks().find(item => item.name === name || item.id === name);
  return book ? { book, save(next: Lorebook) { storage.saveLorebook(next); } } : null;
}

const worldbookSelectorSchema = {
  bookId: z.string().optional(),
  bookName: z.string().optional(),
  cardId: z.string().optional(),
  embeddedCardId: z.string().optional(),
  entryKey: z.string().optional(),
};

function embeddedWorldInfoIndex(book: Lorebook, entryKey: string): number {
  const index = book.entries.findIndex(entry => worldInfoEntryKey(entry) === entryKey);
  if (index === -1) throw new Error('找不到内嵌世界书条目');
  if (book.entries.some((entry, i) => i !== index && worldInfoEntryKey(entry) === entryKey)) {
    throw new Error('内嵌世界书含有重复的条目键');
  }
  return index;
}

function resolveEmbeddedWorldInfoTarget({
  embeddedCardId, entryKey, bookId, bookName, cardId,
}: z.infer<z.ZodObject<typeof worldbookSelectorSchema>>) {
  if (embeddedCardId === undefined && entryKey === undefined) return null;
  if (!embeddedCardId || entryKey === undefined) throw new Error('请提供内嵌世界书的角色 ID 和条目键');
  if (bookId !== undefined || bookName !== undefined || cardId !== undefined) {
    throw new Error('内嵌世界书条目须使用独立的条目定位字段');
  }
  if (storage.getConfig().activeCardId !== embeddedCardId) throw new Error('角色已切换，请重新读取世界书');
  const card = storage.getCard(embeddedCardId);
  if (card?.id !== embeddedCardId || !card.embeddedLorebook) throw new Error('找不到角色的内嵌世界书');
  const book = card.embeddedLorebook;
  const index = embeddedWorldInfoIndex(book, entryKey);
  return { card, book, index, entry: book.entries[index] };
}

function serializeEmbeddedWorldInfo(embeddedCardId: string, entry: Lorebook['entries'][number]) {
  const json = JSON.stringify(nativeWorldInfoEntry(entry));
  // Include the owner in the revision so identical entries on other cards cannot reuse it.
  return { json, revision: worldInfoRevision(JSON.stringify([embeddedCardId, json])) };
}

function resolveWorldInfoTarget({ bookId, bookName, cardId }: { bookId?: string; bookName?: string; cardId?: string }) {
  if (bookId !== undefined) {
    if (!bookId.trim()) throw new Error('世界书 ID 不能为空');
    const book = storage.getLorebook(bookId);
    return book?.id === bookId ? { book, save(next: Lorebook) { storage.saveLorebook(next); } } : null;
  }
  if (!bookName?.trim()) throw new Error('请提供世界书 ID 或名称');
  return findBoundWorldbook(bookName, cardId);
}

type WorldbookFormat = 'helper' | 'native';
const worldbookPageCache = new WeakMap<
  Lorebook['entries'],
  Partial<Record<WorldbookFormat, { json: string; revision: string }>>
>();

function getSerializedWorldbook(book: Lorebook, format: WorldbookFormat) {
  let perFormat = worldbookPageCache.get(book.entries);
  const cached = perFormat?.[format];
  if (cached) return cached;
  const value = format === 'native' ? nativeWorldInfo(book) : book.entries.map(serializeWorldbookEntryForSandbox);
  const json = JSON.stringify(value);
  const revision = worldInfoRevision(json);
  const entry = { json, revision };
  if (!perFormat) {
    perFormat = {};
    worldbookPageCache.set(book.entries, perFormat);
  }
  perFormat[format] = entry;
  return entry;
}

function worldbookPage(
  { json, revision }: { json: string; revision: string },
  offset: number,
  expectedRevision?: string,
) {
  if (expectedRevision !== undefined && expectedRevision !== revision) throw new Error('读取期间世界书已变更，请重新读取');
  const next = Math.min(offset + 96 * 1024, json.length);
  return { found: true, revision, chunk: json.slice(offset, next), next: next < json.length ? next : null };
}

registerAppAction(
  'story_app_get_worldbook',
  {
    title: 'Read Worldbook',
    description: 'Read by standalone worldbook ID, bound name, or exact embedded entry. Paged reads stay within the side-pane transport limit.',
    inputSchema: {
      ...worldbookSelectorSchema,
      format: z.enum(['helper', 'native']).optional(),
      offset: z.number().int().nonnegative().optional(), revision: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ format, offset, revision, ...selector }) => {
    const embedded = resolveEmbeddedWorldInfoTarget(selector);
    if (embedded) {
      if (format === 'helper') throw new Error('内嵌世界书条目编辑仅支持原生格式');
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: worldbookPage(serializeEmbeddedWorldInfo(embedded.card.id, embedded.entry), offset ?? 0, revision),
      };
    }
    const { bookName, bookId, cardId } = selector;
    const target = resolveWorldInfoTarget({ bookId, bookName: bookName?.trim(), cardId });
    const book = target?.book;
    const content = [{ type: 'text' as const, text: book ? 'ok' : 'not found' }];
    if (!book) return { content, structuredContent: { found: false, bookName, bookId, entries: [] } };
    const resolvedFormat: WorldbookFormat = format === 'native' ? 'native' : 'helper';
    if (offset === undefined) {
      const value = resolvedFormat === 'native' ? nativeWorldInfo(book) : book.entries.map(serializeWorldbookEntryForSandbox);
      return { content, structuredContent: { found: true, bookName: book.name, entries: value } };
    }
    return { content, structuredContent: worldbookPage(getSerializedWorldbook(book, resolvedFormat), offset, revision || undefined) };
  },
);

registerAppAction(
  'story_app_save_worldinfo',
  {
    title: 'Save World Info',
    description: 'Save the native worldbook document after checking its revision and any card binding.',
    inputSchema: {
      ...worldbookSelectorSchema,
      revision: z.string(), jsonText: z.string().optional(), uploadId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ revision, jsonText, uploadId, ...selector }) => {
    const embedded = resolveEmbeddedWorldInfoTarget(selector);
    if (embedded) {
      const { card, book, entry, index } = embedded;
      if (serializeEmbeddedWorldInfo(card.id, entry).revision !== revision) throw new Error('世界书条目已被其他操作修改，请重新读取');
      const document = parseJsonText(uploadId ? consumeUploadPayload(uploadId) : jsonText ?? '') as Parameters<typeof applyNativeWorldInfoEntry>[2];
      const updated = applyNativeWorldInfoEntry(book, entry, document);
      const savedRevision = serializeEmbeddedWorldInfo(card.id, updated).revision;
      if (savedRevision !== revision) {
        const entries = [...book.entries];
        entries[index] = updated;
        storage.saveCard({ ...card, embeddedLorebook: { ...book, entries } });
      }
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { saved: true, revision: savedRevision } };
    }
    const { bookName, bookId, cardId } = selector;
    const target = resolveWorldInfoTarget({ bookId, bookName, cardId });
    if (bookId === undefined && cardId === undefined) throw new Error('按名称保存世界书时须提供当前角色 ID');
    if (!target) throw new Error('找不到要保存的世界书');
    if (worldInfoRevision(JSON.stringify(nativeWorldInfo(target.book))) !== revision) throw new Error('世界书已被其他操作修改，请重新预览');
    const document = parseJsonText(uploadId ? consumeUploadPayload(uploadId) : jsonText ?? '') as Parameters<typeof applyNativeWorldInfo>[1];
    const next = applyNativeWorldInfo(target.book, document);
    target.save(next);
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: { saved: true, revision: worldInfoRevision(JSON.stringify(nativeWorldInfo(next))) } };
  },
);

registerAppAction(
  'story_app_replace_worldbook',
  {
    title: 'Replace Worldbook Entries from Sandbox Script',
    description: 'Persist worldbook entry updates triggered by JS-Slash-Runner worldbook APIs (replaceWorldbook / updateWorldbookWith / createWorldbookEntries / deleteWorldbookEntries).',
    inputSchema: {
      bookName: z.string(),
      entries: z.array(z.record(z.string(), z.unknown())),
      allowEmpty: z.boolean().optional(),
      cardId: z.string().optional(),
      receiptOnly: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ bookName, entries, allowEmpty, cardId, receiptOnly }) => {
    const config = storage.getConfig();
    if (cardId !== undefined && (config.activeCardId ?? '') !== cardId) {
      return {
        isError: true,
        content: [{ type: 'text', text: '角色已切换，已取消过期的世界书写入' }],
      };
    }
    const previous = findBoundWorldbook(bookName)?.book.entries ?? [];
    const byUid = new Map(previous.map(e => [e.uid, e]));
    const normalizedEntries = JSON.parse(
      JSON.stringify(
        entries.map((e, idx) => {
          const normalized = normalizeSandboxEntryToLorebookEntry(e, idx);
          const prior = byUid.get(normalized.uid);
          return { ...prior, ...normalized };
        }),
      ),
    ) as Lorebook['entries'];
    const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
    if (
      bookName &&
      card?.embeddedLorebook &&
      (card.embeddedLorebook.name === bookName || card.embeddedLorebook.id === bookName)
    ) {
      if (normalizedEntries.length === 0 && card.embeddedLorebook.entries.length > 0 && allowEmpty !== true) {
        return {
          isError: true,
          content: [{ type: 'text', text: `refused to wipe non-empty embedded worldbook ${card.embeddedLorebook.name} without allowEmpty=true` }],
        };
      }
      const changed = !isDeepStrictEqual(card.embeddedLorebook.entries, normalizedEntries);
      if (changed) {
        card.embeddedLorebook.entries = normalizedEntries;
        storage.saveCard(card);
      }
      const constantCount = normalizedEntries.filter((e) => e.constant && e.enabled).length;
      return {
        content: [{ type: 'text', text: `${changed ? 'updated' : 'unchanged'} embedded worldbook ${card.embeddedLorebook.name}` }],
        structuredContent: receiptOnly
          ? {
              saved: true,
              changed,
              bookName: card.embeddedLorebook.name,
              embeddedCardId: card.id,
              entryCount: normalizedEntries.length,
              constantCount,
              embeddedEntries: changed
                ? normalizedEntries.map((e) => ({
                    uid: e.uid,
                    entryKey: worldInfoEntryKey(e),
                    comment: e.comment,
                    keys: e.keys,
                    constant: e.constant,
                    enabled: e.enabled,
                    order: e.order,
                  }))
                : undefined,
            }
          : buildBootstrapPayload(),
      };
    }
    const allBooks = storage.listLorebooks();
    const matched = allBooks.find((b) => b.name === bookName || b.id === bookName);
    if (matched) {
      if (normalizedEntries.length === 0 && matched.entries.length > 0 && allowEmpty !== true) {
        return {
          isError: true,
          content: [{ type: 'text', text: `refused to wipe non-empty worldbook ${matched.name} without allowEmpty=true` }],
        };
      }
      const changed = !isDeepStrictEqual(matched.entries, normalizedEntries);
      if (changed) {
        matched.entries = normalizedEntries;
        storage.saveLorebook(matched);
      }
      const constantCount = normalizedEntries.filter((e) => e.constant && e.enabled).length;
      return {
        content: [{ type: 'text', text: `${changed ? 'updated' : 'unchanged'} worldbook ${matched.name}` }],
        structuredContent: receiptOnly
          ? {
              saved: true,
              changed,
              bookName: matched.name,
              bookId: matched.id,
              entryCount: normalizedEntries.length,
              constantCount,
            }
          : buildBootstrapPayload(),
      };
    }
    return {
      content: [{ type: 'text', text: `worldbook not found: ${bookName}` }],
      isError: true,
    };
  },
);

const pendingUploads = new Map<
  string,
  { chunks: Array<string | undefined>; chunkBytes: number[]; totalBytes: number; total: number; createdAt: number }
>();

function cleanupExpiredUploads(): void {
  const cutoff = Date.now() - 5 * 60_000;
  for (const [id, rec] of pendingUploads.entries()) {
    if (rec.createdAt < cutoff) pendingUploads.delete(id);
  }
}

function consumeUploadPayload(uploadId: string): string {
  cleanupExpiredUploads();
  const rec = pendingUploads.get(uploadId);
  if (!rec) {
    throw new Error(`Upload session not found or expired: ${uploadId}`);
  }
  for (let i = 0; i < rec.total; i += 1) {
    if (typeof rec.chunks[i] !== 'string') {
      throw new Error(`Upload incomplete: missing chunk ${i + 1}/${rec.total}`);
    }
  }
  pendingUploads.delete(uploadId);
  return rec.chunks.join('');
}

registerAppAction(
  'story_app_upload_chunk',
  {
    title: 'Upload Asset Chunk',
    description: 'Upload a single chunk of a large card, preset, lorebook, or regex payload.',
    inputSchema: {
      uploadId: z.string(),
      chunkIndex: z.number().int().min(0),
      totalChunks: z.number().int().min(1).max(200),
      data: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ uploadId, chunkIndex, totalChunks, data }) => {
    if (!uploadId.trim()) {
      throw new Error('Upload ID cannot be empty');
    }
    if (chunkIndex >= totalChunks) {
      throw new Error(`Invalid chunk index ${chunkIndex} for total ${totalChunks}`);
    }
    if (data.length > MAX_UPLOAD_CHUNK_CHARS) {
      throw new Error(`Upload chunk exceeds limit of ${MAX_UPLOAD_CHUNK_CHARS} characters`);
    }
    cleanupExpiredUploads();
    const existing = pendingUploads.get(uploadId);
    if (!existing && pendingUploads.size >= MAX_PENDING_UPLOADS) {
      throw new Error(`Too many active upload sessions (max ${MAX_PENDING_UPLOADS})`);
    }
    const incomingBytes = Buffer.byteLength(data, 'utf8');
    let currentGlobalBytes = 0;
    for (const r of pendingUploads.values()) currentGlobalBytes += r.totalBytes;

    const resetSession = !existing || existing.total !== totalChunks;
    const removedBytes = resetSession ? (existing?.totalBytes ?? 0) : (existing.chunkBytes[chunkIndex] ?? 0);
    const nextSessionBytes = (resetSession ? 0 : existing.totalBytes - removedBytes) + incomingBytes;
    const nextGlobalBytes = currentGlobalBytes - removedBytes + incomingBytes;
    if (nextSessionBytes > MAX_UPLOAD_TOTAL_BYTES || nextGlobalBytes > MAX_UPLOAD_TOTAL_BYTES) {
      // The sidebar retries with a fresh ID. Free just this failed partial
      // upload, not other imports or a completed payload awaiting consumption.
      if (existing?.chunks.includes(undefined)) pendingUploads.delete(uploadId);
      throw new Error(`Upload payload exceeds total byte limit of ${MAX_UPLOAD_TOTAL_BYTES} bytes`);
    }

    let rec = existing;
    if (!rec || resetSession) {
      rec = {
        chunks: new Array(totalChunks),
        chunkBytes: new Array(totalChunks).fill(0),
        totalBytes: 0,
        total: totalChunks,
        createdAt: Date.now(),
      };
      pendingUploads.set(uploadId, rec);
    }
    rec.totalBytes = nextSessionBytes;
    rec.chunkBytes[chunkIndex] = incomingBytes;
    rec.chunks[chunkIndex] = data;
    const received = rec.chunks.filter((c) => typeof c === 'string').length;
    return {
      content: [{ type: 'text', text: `chunk ${chunkIndex + 1}/${totalChunks}` }],
      structuredContent: { uploadId, received, totalChunks },
    };
  },
);

registerAppAction(
  'story_app_import_card',
  {
    title: 'Import Character Card',
    description: 'Import a Character Card PNG or JSON character card (supports direct JSON, base64, or chunked uploadId).',
    inputSchema: {
      filename: z.string(),
      contentBase64: z.string().optional(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      avatarDataUrl: z.string().optional(),
      isPng: z.boolean().optional(),
      setActive: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, contentBase64, jsonText, uploadId, avatarDataUrl, isPng, setActive }) => {
    const fallbackName = filename.replace(/\.(png|json)$/i, '');
    let card: CharacterCard;
    if (uploadId || jsonText !== undefined) {
      const resolvedJson = uploadId ? consumeUploadPayload(uploadId) : jsonText!;
      card = parseCharacterCardJson(parseJsonText(resolvedJson), {
        fallbackName,
        avatarDataUrl,
      });
    } else if (contentBase64) {
      const buf = Buffer.from(contentBase64, 'base64');
      card = isPng
        ? parseCharacterCardPng(buf, fallbackName)
        : parseCharacterCardJson(parseJsonText(buf.toString('utf8')), { fallbackName, avatarDataUrl });
    } else {
      throw new Error('Missing card payload (expected jsonText, uploadId, or contentBase64)');
    }
    storage.saveCard(card);
    if (setActive !== false) {
      const cfg = storage.saveConfig({ activeCardId: card.id });
      syncSessionToStoryKey(cfg, getActiveStoryKey(cfg));
    }
    return {
      content: [{ type: 'text', text: `Imported card ${card.name}` }],
      structuredContent: importBootstrapPayload(card),
    };
  },
);

registerAppAction(
  'story_app_import_preset',
  {
    title: 'Import Community Preset',
    description: 'Import a Character Card Chat Completion Preset JSON.',
    inputSchema: {
      filename: z.string(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      setActive: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, jsonText, uploadId, setActive }) => {
    const resolvedJson = uploadId ? consumeUploadPayload(uploadId) : jsonText;
    if (!resolvedJson) throw new Error('Missing preset payload');
    const raw = parseJsonText(resolvedJson);
    const name = filename.replace(/\.json$/i, '');
    const preset = parsePresetJson(raw, { name });
    storage.savePreset(preset);
    if (setActive !== false) {
      storage.saveConfig({ activePresetId: preset.id });
    }
    return {
      content: [{ type: 'text', text: `Imported preset ${preset.name}` }],
      structuredContent: importBootstrapPayload(preset),
    };
  },
);

registerAppAction(
  'story_app_import_regex',
  {
    title: 'Import Regex Scripts',
    description: 'Append or replace regex scripts in the global, preset, or character scope.',
    inputSchema: {
      ...regexTargetSchema,
      mode: z.enum(['append', 'replace']),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, targetId, revision, mode, jsonText, uploadId }) => {
    const target = resolveRegexTarget(scope, targetId, revision);
    const payload = uploadId ? consumeUploadPayload(uploadId) : jsonText;
    if (!payload) throw new Error('缺少正则 JSON 文件内容');
    const imported = parseRegexImportJson(parseJsonText(payload));
    target.save(mode === 'append' ? [...target.scripts, ...imported] : imported);
    return {
      content: [{ type: 'text', text: `已导入 ${imported.length} 条正则` }],
      structuredContent: importBootstrapPayload({ resourceOrigins: Array.from(regexResourceOrigins(imported)) }),
    };
  },
);

registerAppAction(
  'story_app_get_regex',
  {
    title: 'Read Regex Script',
    description: 'Read one stored regex script in pages at the supplied list revision.',
    inputSchema: {
      ...regexRuleSchema,
      offset: z.number().int().nonnegative(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, targetId, revision, index, offset }) => {
    const { scripts } = resolveRegexTarget(scope, targetId, revision);
    const rule = scripts[index];
    if (!rule) throw new Error('未找到此条正则');
    const json = JSON.stringify(rule);
    const next = Math.min(offset + 96 * 1024, json.length);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { chunk: json.slice(offset, next), next: next < json.length ? next : null },
    };
  },
);

registerAppAction(
  'story_app_edit_regex',
  {
    title: 'Edit Regex Script',
    description: 'Update editable fields on one regex script at the supplied list revision.',
    inputSchema: {
      ...regexRuleSchema,
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, targetId, revision, index, jsonText, uploadId }) => {
    const { scripts, save } = resolveRegexTarget(scope, targetId, revision);
    const current = scripts[index];
    if (!current) throw new Error('未找到此条正则');
    const payload = uploadId ? consumeUploadPayload(uploadId) : jsonText;
    if (!payload) throw new Error('缺少正则修改内容');
    const patch = regexEditSchema.parse(parseJsonText(payload));
    const edited = { ...current, ...patch };
    if (patch.placement && !isDeepStrictEqual(patch.placement, current.placement)) {
      if (patch.placement.length === 0) edited.strictPlacement = true;
      else delete edited.strictPlacement;
    }
    if (!isDeepStrictEqual(edited, current)) {
      const next = [...scripts];
      next[index] = edited;
      save(next);
    }
    return {
      content: [{ type: 'text', text: '正则已更新' }],
      structuredContent: importBootstrapPayload({ resourceOrigins: Array.from(regexResourceOrigins([edited])) }),
    };
  },
);

registerAppAction(
  'story_app_manage_regex',
  {
    title: 'Manage Regex Scripts',
    description: 'Clear a scope or remove, enable or disable one regex at the specified revision.',
    inputSchema: {
      ...regexTargetSchema,
      action: z.enum(['clear', 'delete', 'toggle']),
      index: z.number().int().nonnegative().optional(),
      disabled: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, targetId, revision, action, index, disabled }) => {
    const { scripts, save } = resolveRegexTarget(scope, targetId, revision);
    const next = action === 'clear' ? [] : [...scripts];
    if (action !== 'clear') {
      if (index === undefined || !scripts[index]) throw new Error('未找到此条正则');
      if (action === 'delete') {
        next.splice(index, 1);
      } else {
        if (disabled === undefined || isRegexSection(scripts[index])) throw new Error('无法切换此条正则');
        next[index] = { ...scripts[index], disabled };
      }
    }
    save(next);
    if (action !== 'toggle') syncAppResourceMetadata();
    return {
      content: [{ type: 'text', text: '正则列表已更新' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_import_lorebook',
  {
    title: 'Import World Info Lorebook',
    description: 'Import a Character Card World Info JSON.',
    inputSchema: {
      filename: z.string(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      activate: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, jsonText, uploadId, activate }) => {
    const resolvedJson = uploadId ? consumeUploadPayload(uploadId) : jsonText;
    if (!resolvedJson) throw new Error('Missing lorebook payload');
    const raw = parseJsonText(resolvedJson);
    const name = filename.replace(/\.json$/i, '');
    const book = parseLorebookJson(raw, name);
    storage.saveLorebook(book);
    const origins = new Set<string>();
    addCardMediaOrigins(book, undefined, origins);
    if (activate !== false) {
      const cfg = storage.getConfig();
      if (!cfg.activeLorebookIds.includes(book.id)) {
        storage.saveConfig({ activeLorebookIds: [...cfg.activeLorebookIds, book.id] });
      }
    }
    return {
      content: [{ type: 'text', text: `Imported lorebook ${book.name}` }],
      structuredContent: importBootstrapPayload({ resourceOrigins: Array.from(origins) }),
    };
  },
);

registerAppAction(
  'story_app_toggle_preset_prompt',
  {
    title: 'Toggle Preset Prompt Item',
    description: 'Enable or disable a single prompt item inside a preset.',
    inputSchema: {
      presetId: z.string(),
      identifier: z.string(),
      enabled: z.boolean(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, identifier, enabled }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    const idx = preset.prompts.findIndex((p) => p.identifier === identifier);
    if (idx >= 0) {
      const nextItem = { ...preset.prompts[idx], enabled };
      if (enabled) delete nextItem.unused;
      const nextPrompts = [...preset.prompts];
      nextPrompts[idx] = nextItem;
      storage.savePreset({ ...preset, prompts: nextPrompts });
    }
    return {
      content: [{ type: 'text', text: 'updated' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_get_preset_prompt',
  {
    title: 'Get Preset Prompt Full Content',
    description: 'Fetch the full content and metadata of a single prompt item inside a preset for inline editing.',
    inputSchema: {
      presetId: z.string(),
      identifier: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, identifier }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    const item = preset.prompts.find((p) => p.identifier === identifier);
    if (!item) throw new Error(`Prompt item not found: ${identifier}`);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { presetId, item },
    };
  },
);

registerAppAction(
  'story_app_edit_preset_prompt',
  {
    title: 'Edit Preset Prompt Content',
    description: 'Update the content or role of a single prompt item inside a preset.',
    inputSchema: {
      presetId: z.string(),
      identifier: z.string(),
      content: z.string(),
      role: z.enum(['system', 'user', 'assistant']).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, identifier, content, role }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    const idx = preset.prompts.findIndex((p) => p.identifier === identifier);
    if (idx >= 0) {
      const current = preset.prompts[idx];
      const nextPrompts = [...preset.prompts];
      nextPrompts[idx] = {
        ...current,
        content,
        isSectionHeader: !current.marker && content.trim().length === 0,
        ...(role ? { role } : {}),
      };
      storage.savePreset({ ...preset, prompts: nextPrompts });
    }
    return {
      content: [{ type: 'text', text: 'prompt updated' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_toggle_preset_regex',
  {
    title: 'Toggle Preset Regex Script',
    description: 'Enable or disable a regex script inside a preset.',
    inputSchema: {
      presetId: z.string(),
      index: z.number().int().nonnegative(),
      disabled: z.boolean(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, index, disabled }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    if (index < 0 || index >= preset.regexScripts.length) {
      throw new Error(`Preset regex index out of range: ${index}`);
    }
    const nextRegexes = preset.regexScripts.map((r, i) => (i === index ? { ...r, disabled } : r));
    storage.savePreset({ ...preset, regexScripts: nextRegexes });
    return {
      content: [{ type: 'text', text: 'regex toggled' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_toggle_preset_helper',
  {
    title: 'Toggle Preset Helper Script',
    description: 'Enable or disable a helper script inside a preset.',
    inputSchema: {
      presetId: z.string(),
      index: z.number().int().nonnegative(),
      enabled: z.boolean(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, index, enabled }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    if (!preset.tavernHelperScripts || index < 0 || index >= preset.tavernHelperScripts.length) {
      throw new Error(`Preset helper script index out of range: ${index}`);
    }
    const nextHelpers = preset.tavernHelperScripts.map((s, i) => (i === index ? { ...s, enabled } : s));
    storage.savePreset({ ...preset, tavernHelperScripts: nextHelpers });
    return {
      content: [{ type: 'text', text: 'preset helper script toggled' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_import_helper_script',
  {
    title: 'Import Standalone TavernHelper Script',
    description: 'Import a standalone TavernHelper script JSON (type: script / folder / array) into global helper scripts.',
    inputSchema: {
      filename: z.string(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      mode: z.enum(['append', 'replace']).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, jsonText, uploadId, mode }) => {
    const resolvedJson = uploadId ? consumeUploadPayload(uploadId) : jsonText;
    if (!resolvedJson) throw new Error('Missing helper script payload');
    const raw = parseJsonText(resolvedJson);
    const fallbackName = filename.replace(/\.json$/i, '');
    const imported = parseHelperScriptImportJson(raw, fallbackName, { preserveMissingId: true });
    const existing = mode === 'replace' ? [] : storage.getGlobalHelperScripts();
    const merged = [...existing];
    const preExistingCount = existing.length;
    const replacedIndices = new Set<number>();
    const addedIndices = new Set<number>();
    const updatedPreExisting = new Set<number>();
    const batchTs = Date.now();
    let batchSeq = 0;
    for (const script of imported) {
      const seq = batchSeq++;
      const hasExplicitId = Boolean(script.id);
      // When the imported script carries an explicit id, deduplicate strictly by id (never overwrite a differently-ID'd script by name).
      // Only scripts without an explicit id fall back to matching pre-existing entries by name.
      let idx = hasExplicitId ? merged.findIndex((cur) => cur.id && cur.id === script.id) : -1;
      if (!hasExplicitId && script.name) {
        idx = merged.findIndex(
          (cur, i) => i < preExistingCount && !replacedIndices.has(i) && cur.name === script.name,
        );
      }
      const resolvedScript: TavernHelperScript = hasExplicitId
        ? script
        : {
            ...script,
            id: (idx >= 0 && merged[idx].id) ? merged[idx].id : `global-script-${batchTs}-${seq}`,
          };
      if (idx >= 0) {
        merged[idx] = resolvedScript;
        replacedIndices.add(idx);
        if (idx < preExistingCount) updatedPreExisting.add(idx);
      } else {
        const newIdx = merged.length;
        merged.push(resolvedScript);
        addedIndices.add(newIdx);
      }
    }
    const origins = new Set<string>();
    for (const idx of [...addedIndices, ...updatedPreExisting]) {
      const sc = merged[idx];
      if (sc) {
        for (const o of getCachedHelperOrigins(sc)) origins.add(o);
      }
    }
    const effectiveCount = addedIndices.size + updatedPreExisting.size;
    storage.saveGlobalHelperScripts(merged);
    return {
      content: [{ type: 'text', text: `Imported ${effectiveCount} global helper script(s)` }],
      structuredContent: {
        ...importBootstrapPayload({ resourceOrigins: Array.from(origins) }),
        importedCount: effectiveCount,
        addedCount: addedIndices.size,
        updatedCount: updatedPreExisting.size,
      },
    };
  },
);

function resolveGlobalHelperScriptIndex(
  scripts: TavernHelperScript[],
  id: string | undefined,
  index: number | undefined,
): number {
  if (id !== undefined) {
    const directIdx = scripts.findIndex((s) => s.id === id);
    if (directIdx >= 0) return directIdx;
    const config = storage.getConfig();
    const activePreset = config.activePresetId ? storage.getPreset(config.activePresetId) : null;
    const activeCard = config.activeCardId ? storage.getCard(config.activeCardId) : null;
    const globalWithIds = withHelperScriptIds([
      ...scripts,
      ...(activePreset?.tavernHelperScripts ?? []),
      ...(activeCard?.tavernHelperScripts ?? []),
    ]).slice(0, scripts.length);
    if (index !== undefined && index >= 0 && index < scripts.length) {
      if (globalWithIds[index]?.id === id || (!scripts[index].id && /^script-\d+(?:#\d+)?$/.test(id))) {
        return index;
      }
    }
    const synthIdx = globalWithIds.findIndex((s) => s.id === id);
    if (synthIdx >= 0) return synthIdx;
    throw new Error(`Global helper script not found: ${id}`);
  }
  if (index !== undefined) {
    if (index < 0 || index >= scripts.length) {
      throw new Error(`Global helper script index out of range: ${index}`);
    }
    return index;
  }
  throw new Error('Missing global helper script id or index');
}

registerAppAction(
  'story_app_toggle_global_helper',
  {
    title: 'Toggle Global Helper Script',
    description: 'Enable or disable a global TavernHelper script.',
    inputSchema: {
      index: z.number().int().nonnegative().optional(),
      id: z.string().optional(),
      enabled: z.boolean(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ index, id, enabled }) => {
    const scripts = storage.getGlobalHelperScripts();
    const targetIdx = resolveGlobalHelperScriptIndex(scripts, id, index);
    const next = scripts.map((s, i) => (i === targetIdx ? { ...s, enabled } : s));
    storage.saveGlobalHelperScripts(next);
    syncAppResourceMetadata();
    return {
      content: [{ type: 'text', text: 'global helper script toggled' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_delete_global_helper',
  {
    title: 'Delete Global Helper Script',
    description: 'Delete a global TavernHelper script by id or index.',
    inputSchema: {
      index: z.number().int().nonnegative().optional(),
      id: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ index, id }) => {
    const scripts = storage.getGlobalHelperScripts();
    const targetIdx = resolveGlobalHelperScriptIndex(scripts, id, index);
    const next = scripts.filter((_, i) => i !== targetIdx);
    storage.saveGlobalHelperScripts(next);
    syncAppResourceMetadata();
    return {
      content: [{ type: 'text', text: 'global helper script deleted' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

function findPresetByNameOrInUse(name: string): Preset | null {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (trimmed.length === 0) return null;
  const config = storage.getConfig();
  if (trimmed === 'in_use') {
    return config.activePresetId ? storage.getPreset(config.activePresetId) : null;
  }
  const presets = storage.listPresets();
  return presets.find((p) => p.name === trimmed) ?? presets.find((p) => p.id === trimmed) ?? null;
}

registerAppAction(
  'story_app_get_preset_full',
  {
    title: 'Get Full Preset in TavernHelper Format',
    description: 'Fetch full preset prompts, settings, and regexes in TavernHelper Preset format.',
    inputSchema: {
      name: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name }) => {
    const trimmed = name.trim();
    const preset = findPresetByNameOrInUse(trimmed);
    if (!preset) {
      return {
        content: [{ type: 'text', text: 'not found' }],
        structuredContent: { found: false, name: trimmed, preset: null },
      };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        found: true,
        presetId: preset.id,
        name: preset.name,
        preset: toTavernPreset(preset, { includeHelperScriptContents: true }),
      },
    };
  },
);

registerAppAction(
  'story_app_replace_preset',
  {
    title: 'Replace Preset from TavernHelper Script',
    description: 'Persist updates to a preset made by TavernHelper preset APIs (replacePreset / updatePresetWith / savePreset).',
    inputSchema: {
      name: z.string(),
      preset: z.record(z.string(), z.unknown()).optional(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      createIfMissing: z.boolean().optional(),
      receiptOnly: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name, preset: rawPresetInput, jsonText, uploadId, createIfMissing, receiptOnly }) => {
    const rawPayload = uploadId
      ? parseJsonText(consumeUploadPayload(uploadId))
      : jsonText !== undefined
        ? parseJsonText(jsonText)
        : rawPresetInput;
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new Error('Missing or invalid preset payload (expected JSON object)');
    }
    const rawPreset = rawPayload as Record<string, unknown>;
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) {
      throw new Error('Preset name cannot be empty');
    }
    const existing = findPresetByNameOrInUse(trimmed);
    if (!existing) {
      if (trimmed === 'in_use') {
        throw new Error('No active preset is currently in use');
      }
      if (!createIfMissing) {
        throw new Error(`Preset not found: ${trimmed}`);
      }
    }
    const cfg = storage.getConfig();
    const active = cfg.activePresetId ? storage.getPreset(cfg.activePresetId) : null;
    const allPresets = storage.listPresets();
    const collected: TavernHelperScript[] = [];
    if (existing) {
      if (existing.tavernHelperScripts?.length) {
        collected.push(...existing.tavernHelperScripts);
      }
      for (const p of allPresets) {
        if (p.id === existing.id || (active && p.id === active.id)) continue;
        if (p.tavernHelperScripts?.length) {
          collected.push(...p.tavernHelperScripts);
        }
      }
      if (active && active.id !== existing.id && active.tavernHelperScripts?.length) {
        collected.push(...active.tavernHelperScripts);
      }
    } else {
      if (active?.tavernHelperScripts?.length) {
        collected.push(...active.tavernHelperScripts);
      }
      for (const p of allPresets) {
        if (active && p.id === active.id) continue;
        if (p.tavernHelperScripts?.length) {
          collected.push(...p.tavernHelperScripts);
        }
      }
    }
    const fallbackHelperScripts = collected.length > 0 ? collected : undefined;
    const targetName = existing?.name ?? trimmed;
    const parsedNext = fromTavernPreset(rawPreset, existing ?? undefined, {
      id: existing?.id,
      name: targetName,
      fallbackHelperScripts,
    });
    const next = withRegexScripts(parsedNext, parsedNext.regexScripts);
    const normalizeForCompare = (p: Preset) => {
      const cloned = JSON.parse(JSON.stringify(p)) as Record<string, unknown>;
      if (Array.isArray(cloned.resourceOrigins) && cloned.resourceOrigins.length === 0) {
        delete cloned.resourceOrigins;
      }
      if (Array.isArray(cloned.tavernHelperScripts) && cloned.tavernHelperScripts.length === 0) {
        delete cloned.tavernHelperScripts;
      }
      return cloned;
    };
    const changed = !existing || !isDeepStrictEqual(normalizeForCompare(existing), normalizeForCompare(next));
    if (changed) {
      storage.savePreset(next);
      syncAppResourceMetadata();
    }
    const canonical = toTavernPreset(next);
    const presetNames = storage.listPresets().map((p) => p.name);
    if (receiptOnly) {
      return {
        content: [{ type: 'text', text: changed ? 'preset saved' : 'preset unchanged' }],
        structuredContent: { ok: true, changed, presetId: next.id, name: next.name, preset: canonical, presetNames },
      };
    }
    return {
      content: [{ type: 'text', text: changed ? 'preset saved' : 'preset unchanged' }],
      structuredContent: { ...buildBootstrapPayload(), presetNames },
    };
  },
);

registerAppAction(
  'story_app_load_preset_by_name',
  {
    title: 'Load Preset by Name',
    description: 'Switch the active preset by preset name (TavernHelper loadPreset).',
    inputSchema: {
      name: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name }) => {
    const trimmed = name.trim();
    const presetNames = storage.listPresets().map((p) => p.name);
    const preset = findPresetByNameOrInUse(trimmed);
    if (!preset) {
      return {
        content: [{ type: 'text', text: 'not found' }],
        structuredContent: { ok: false, found: false, name: trimmed, presetNames },
      };
    }
    storage.saveConfig({ activePresetId: preset.id });
    return {
      content: [{ type: 'text', text: `loaded preset ${preset.name}` }],
      structuredContent: { ...buildBootstrapPayload(), presetNames },
    };
  },
);

registerAppAction(
  'story_app_delete_preset_by_name',
  {
    title: 'Delete Preset by Name',
    description: 'Delete a preset by name (TavernHelper deletePreset).',
    inputSchema: {
      name: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name }) => {
    const currentNames = () => storage.listPresets().map((p) => p.name);
    const trimmed = name.trim();
    if (!trimmed || trimmed === 'in_use') {
      return {
        content: [{ type: 'text', text: 'cannot delete in_use' }],
        structuredContent: { ok: false, deleted: false, presetNames: currentNames() },
      };
    }
    const preset = findPresetByNameOrInUse(trimmed);
    if (!preset) {
      return {
        content: [{ type: 'text', text: 'not found' }],
        structuredContent: { ok: false, deleted: false, presetNames: currentNames() },
      };
    }
    const deleted = storage.deletePreset(preset.id);
    const config = storage.getConfig();
    if (deleted && config.activePresetId === preset.id) {
      storage.saveConfig({ activePresetId: null });
    }
    if (deleted) {
      syncAppResourceMetadata();
    }
    return {
      content: [{ type: 'text', text: deleted ? 'deleted' : 'not deleted' }],
      structuredContent: { ok: deleted, deleted, presetId: preset.id, presetNames: currentNames() },
    };
  },
);

registerAppAction(
  'story_app_rename_preset',
  {
    title: 'Rename Preset',
    description: 'Rename a preset by name (TavernHelper renamePreset).',
    inputSchema: {
      name: z.string(),
      newName: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name, newName }) => {
    const currentNames = () => storage.listPresets().map((p) => p.name);
    const trimmed = name.trim();
    const trimmedNew = newName.trim();
    if (!trimmed || trimmed === 'in_use' || !trimmedNew || trimmedNew === 'in_use') {
      return {
        content: [{ type: 'text', text: 'invalid preset rename' }],
        structuredContent: { ok: false, presetNames: currentNames() },
      };
    }
    const preset = findPresetByNameOrInUse(trimmed);
    if (!preset) {
      return {
        content: [{ type: 'text', text: 'not found' }],
        structuredContent: { ok: false, presetNames: currentNames() },
      };
    }
    const conflict = storage.listPresets().find((p) => p.id !== preset.id && p.name === trimmedNew);
    if (conflict) {
      return {
        content: [{ type: 'text', text: `preset already exists: ${trimmedNew}` }],
        structuredContent: { ok: false, presetNames: currentNames() },
      };
    }
    storage.savePreset({ ...preset, name: trimmedNew });
    return {
      content: [{ type: 'text', text: 'renamed' }],
      structuredContent: { ok: true, presetId: preset.id, name: trimmedNew, presetNames: currentNames() },
    };
  },
);

registerAppAction(
  'story_app_get_regexes',
  {
    title: 'Get Tavern Regexes by Scope',
    description: 'Fetch global, preset, or character regex scripts in TavernHelper TavernRegex format.',
    inputSchema: {
      scope: z.enum(['global', 'preset', 'character']),
      targetName: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, targetName }) => {
    if (scope === 'global') {
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { found: true, scope, regexes: storage.getGlobalRegexScripts().map((r, i) => toTavernRegex(r, i)) },
      };
    }
    if (scope === 'preset') {
      const preset = findPresetByNameOrInUse(targetName ?? 'in_use');
      if (!preset) {
        return { content: [{ type: 'text', text: 'not found' }], structuredContent: { found: false, scope, regexes: [] } };
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { found: true, scope, name: preset.name, regexes: (preset.regexScripts ?? []).map((r, i) => toTavernRegex(r, i)) },
      };
    }
    const config = storage.getConfig();
    const card =
      !targetName || targetName === 'current'
        ? (config.activeCardId ? storage.getCard(config.activeCardId) : null)
        : storage.listCards().find((c) => c.name === targetName || c.avatar === targetName || `${c.name}.png` === targetName) ?? null;
    if (!card) {
      return { content: [{ type: 'text', text: 'not found' }], structuredContent: { found: false, scope, regexes: [] } };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { found: true, scope, name: card.name, regexes: (card.regexScripts ?? []).map((r, i) => toTavernRegex(r, i)) },
    };
  },
);

registerAppAction(
  'story_app_replace_regexes',
  {
    title: 'Replace Tavern Regexes from Helper Script',
    description: 'Persist updates to global, preset, or character regex scripts from TavernHelper replaceTavernRegexes.',
    inputSchema: {
      scope: z.enum(['global', 'preset', 'character']),
      targetName: z.string().optional(),
      regexes: z.array(z.record(z.string(), z.unknown())).optional(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      receiptOnly: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, targetName, regexes, jsonText, uploadId, receiptOnly }) => {
    const rawList = uploadId
      ? parseJsonText(consumeUploadPayload(uploadId))
      : jsonText !== undefined
        ? parseJsonText(jsonText)
        : regexes;
    if (!Array.isArray(rawList)) {
      throw new Error('Missing or invalid regexes payload (expected JSON array)');
    }
    const norm = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
    const convertWithFallback = (existing: RegexScript[]) => convertTavernRegexList(rawList, existing);

    let changed = false;
    let normalizedOut: ReturnType<typeof toTavernRegex>[] = [];
    if (scope === 'global') {
      const existing = storage.getGlobalRegexScripts();
      const next = convertWithFallback(existing);
      changed = !isDeepStrictEqual(norm(existing), norm(next));
      if (changed) {
        storage.saveGlobalRegexScripts(next);
        syncAppResourceMetadata();
      }
      normalizedOut = next.map((r, i) => toTavernRegex(r, i));
    } else if (scope === 'preset') {
      const preset = findPresetByNameOrInUse(targetName ?? 'in_use');
      if (!preset) throw new Error(`Preset not found: ${targetName ?? 'in_use'}`);
      const existing = preset.regexScripts ?? [];
      const next = convertWithFallback(existing);
      changed = !isDeepStrictEqual(norm(existing), norm(next));
      if (changed) {
        storage.savePreset(withRegexScripts(preset, next));
        syncAppResourceMetadata();
      }
      normalizedOut = next.map((r, i) => toTavernRegex(r, i));
    } else {
      const config = storage.getConfig();
      const card =
        !targetName || targetName === 'current'
          ? (config.activeCardId ? storage.getCard(config.activeCardId) : null)
          : storage.listCards().find((c) => c.name === targetName || c.avatar === targetName || `${c.name}.png` === targetName) ?? null;
      if (!card) throw new Error(`Character not found: ${targetName ?? 'current'}`);
      const existing = card.regexScripts ?? [];
      const next = convertWithFallback(existing);
      changed = !isDeepStrictEqual(norm(existing), norm(next));
      if (changed) {
        storage.saveCard(withRegexScripts(card, next));
        syncAppResourceMetadata();
      }
      normalizedOut = next.map((r, i) => toTavernRegex(r, i));
    }

    if (receiptOnly) {
      return {
        content: [{ type: 'text', text: changed ? 'regexes saved' : 'regexes unchanged' }],
        structuredContent: { ok: true, changed, scope, count: normalizedOut.length, regexes: normalizedOut },
      };
    }
    return {
      content: [{ type: 'text', text: changed ? 'regexes saved' : 'regexes unchanged' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_toggle_card_regex',
  {
    title: 'Toggle Character Card Regex Script',
    description: 'Enable or disable a regex script inside a character card.',
    inputSchema: {
      cardId: z.string(),
      index: z.number().int().nonnegative(),
      disabled: z.boolean(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, index, disabled }) => {
    const card = storage.getCard(cardId);
    if (!card) throw new Error(`Card not found: ${cardId}`);
    if (!card.regexScripts || index < 0 || index >= card.regexScripts.length) {
      throw new Error(`Card regex index out of range: ${index}`);
    }
    const nextRegexes = card.regexScripts.map((r, i) => (i === index ? { ...r, disabled } : r));
    storage.saveCard({ ...card, regexScripts: nextRegexes });
    return {
      content: [{ type: 'text', text: 'card regex toggled' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_toggle_card_helper',
  {
    title: 'Toggle Character Card Helper Script',
    description: 'Enable or disable a helper script inside a character card.',
    inputSchema: {
      cardId: z.string(),
      index: z.number().int().nonnegative(),
      enabled: z.boolean(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, index, enabled }) => {
    const card = storage.getCard(cardId);
    if (!card) throw new Error(`Card not found: ${cardId}`);
    if (!card.tavernHelperScripts || index < 0 || index >= card.tavernHelperScripts.length) {
      throw new Error(`Card helper script index out of range: ${index}`);
    }
    const nextHelpers = card.tavernHelperScripts.map((s, i) => (i === index ? { ...s, enabled } : s));
    storage.saveCard({ ...card, tavernHelperScripts: nextHelpers });
    return {
      content: [{ type: 'text', text: 'card helper script toggled' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_update_config',
  {
    title: 'Update Tavern Config',
    description: 'Update active card, preset, lorebooks, user persona, or injection settings.',
    inputSchema: {
      enabled: z.boolean().optional(),
      allowExternalApiProxy: z.boolean().optional(),
      allowHostDomHelperMount: z.boolean().optional(),
      userName: z.string().optional(),
      userPersona: z.string().optional(),
      activeCardId: z.string().nullable().optional(),
      activePresetId: z.string().nullable().optional(),
      activeLorebookIds: z.array(z.string()).optional(),
      cooldownTurns: z.number().optional(),
      postHistoryRefreshInterval: z.number().optional(),
      enablePostHistoryInjection: z.boolean().optional(),
      statelessPerTurn: z.boolean().optional(),
      directorMode: z.boolean().optional(),
      directorSubagentType: z.enum(['self', 'story-writer', 'story-writer-enhanced']).optional(),
      writerCommitMode: z.enum(['mcp_tool', 'plain_text_stop_hook']).optional(),
      enhancedSubagentAcknowledged: z.boolean().optional(),
      uiScale: z.number().min(80).max(130).optional(),
      proseFontSize: z.number().min(12).max(22).optional(),
      proseLineHeight: z.number().min(1.4).max(2.2).optional(),
      maxReadingWidth: z.number().min(0).max(1400).optional(),
      enableRegexBeautify: z.boolean().optional(),
      unknownTagMode: z.enum(['fold', 'keep', 'hide']).optional(),
      authorsNote: z.string().optional(),
      authorsNoteEnabled: z.boolean().optional(),
      visibleFloorLimit: z.number().int().min(2).max(200).optional(),
      memoryPlugin: z
        .object({
          enabled: z.boolean().optional(),
          recentFullFloors: z.number().int().min(1).max(200).optional(),
          summaryLengthHint: z.number().int().min(50).max(800).optional(),
          customPrompt: z.string().optional(),
          summaryDisplayMode: z.enum(['fold', 'hide']).optional(),
          longTermMode: z.enum(['light_summary', 'table_db_takeover', 'hybrid_both']).optional(),
        })
        .optional(),
      sensitiveWordFilter: z
        .object({
          enabled: z.boolean().optional(),
          useBuiltInWords: z.boolean().optional(),
          customWordsText: z.string().max(200_000).optional(),
          excludeWordsText: z.string().max(100_000).optional(),
          injectHint: z.boolean().optional(),
        })
        .optional(),
      promptPadding: z
        .object({
          enabled: z.boolean().optional(),
          mode: z.enum(['random', 'fixed']).optional(),
          fixedEntryId: z.string().max(120).optional(),
          useBuiltInPool: z.boolean().optional(),
          customCorpusText: z.string().max(500_000).optional(),
          customIgnoreInstruction: z.string().max(2_000).optional(),
        })
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (patch) => {
    const prev = storage.getConfig();
    const mergedPatch: Partial<TavernConfig> = { ...patch } as Partial<TavernConfig>;
    if (patch.memoryPlugin) {
      mergedPatch.memoryPlugin = resolveMemoryPluginConfig({
        ...prev.memoryPlugin,
        ...patch.memoryPlugin,
      });
    }
    if (patch.sensitiveWordFilter) {
      mergedPatch.sensitiveWordFilter = resolveSensitiveWordFilterConfig({
        ...prev.sensitiveWordFilter,
        ...patch.sensitiveWordFilter,
      });
    }
    if (patch.promptPadding) {
      mergedPatch.promptPadding = resolvePromptPaddingConfig({
        ...prev.promptPadding,
        ...patch.promptPadding,
      });
    }
    const next = storage.saveConfig(mergedPatch);
    if ((patch.enabled === false && prev.enabled) ||
        (patch.directorMode !== undefined && patch.directorMode !== prev.directorMode)) {
      const session = storage.getSession(DEFAULT_SESSION_ID);
      clearTurnHandoff(session);
      storage.saveSession(session);
    }
    if (patch.directorMode === false) {
      const shared = storage.getSession(DEFAULT_SESSION_ID);
      shared.pendingPlotPlan = undefined;
      if (shared.pendingAnalyzerQueue) {
        const kept = shared.pendingAnalyzerQueue.filter((j) => j.kind !== 'plot_plan');
        shared.pendingAnalyzerQueue = kept.length > 0 ? kept : undefined;
      }
      if (shared.activeAnalyzerJob?.kind === 'plot_plan') {
        shared.activeAnalyzerJob = undefined;
      }
      storage.saveSession(shared);
    }
    // When switching active card, restore active chat slot's statData or card [initvar]
    if (patch.activeCardId !== undefined && patch.activeCardId !== prev.activeCardId) {
      if (patch.activeCardId) {
        syncSessionToStoryKey(next, getActiveStoryKey(next));
      } else {
        const session = storage.getSession(DEFAULT_SESSION_ID);
        session.statData = {};
        session.state = createDefaultState();
        session.latestOptions = [];
        session.storyContextEpoch = (session.storyContextEpoch ?? 0) + 1;
        clearTurnHandoff(session);
        storage.saveSession(session);
      }
    }
    return {
      content: [{ type: 'text', text: 'config updated' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_preview_sensitive_filter',
  {
    title: 'Preview Sensitive Word Bopomofo Filter',
    description: 'Preview how text is converted to Taiwan Bopomofo using the current or draft filter config.',
    inputSchema: {
      text: z.string().max(20_000),
      config: z
        .object({
          enabled: z.boolean().optional(),
          useBuiltInWords: z.boolean().optional(),
          customWordsText: z.string().max(200_000).optional(),
          excludeWordsText: z.string().max(100_000).optional(),
          injectHint: z.boolean().optional(),
        })
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ text, config: draftConfig }) => {
    const current = resolveSensitiveWordFilterConfig(storage.getConfig().sensitiveWordFilter);
    const effective = resolveSensitiveWordFilterConfig({
      ...current,
      ...draftConfig,
    });
    const result = filterSensitiveWordsToBopomofo(text, effective, { forceEnable: true });
    return {
      content: [{ type: 'text', text: result.text }],
      structuredContent: {
        filteredText: result.text,
        hitCount: result.hitCount,
        matchedWords: result.matchedWords,
        activeWordCount: result.activeWordCount,
        builtInCount: BUILTIN_SENSITIVE_WORDS.length,
      },
    };
  },
);

registerAppAction(
  'story_app_preview_prompt_padding',
  {
    title: 'Preview Random Prompt Prefix Padding',
    description: 'Randomly draws one entry from the active calibration corpus pool and returns the wrapped block.',
    inputSchema: {
      config: z
        .object({
          enabled: z.boolean().optional(),
          mode: z.enum(['random', 'fixed']).optional(),
          fixedEntryId: z.string().max(120).optional(),
          useBuiltInPool: z.boolean().optional(),
          customCorpusText: z.string().max(500_000).optional(),
          customIgnoreInstruction: z.string().max(2_000).optional(),
        })
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ config: draftConfig }) => {
    const current = resolvePromptPaddingConfig(storage.getConfig().promptPadding);
    const effective = resolvePromptPaddingConfig({
      ...current,
      ...draftConfig,
    });
    const res = buildPromptPaddingBlock(effective, { forceEnable: true });
    return {
      content: [{ type: 'text', text: res.block }],
      structuredContent: {
        block: res.block,
        title: res.entry?.title ?? '',
        charLength: res.entry?.content.length ?? 0,
        poolSize: res.poolSize,
        builtInCount: res.builtInCount,
      },
    };
  },
);

registerAppAction(
  'story_app_user_personas',
  {
    title: 'Manage Player Personas',
    inputSchema: {
      revision: z.string().optional(),
      change: z.discriminatedUnion('type', [
        z.object({ type: z.literal('create'), name: z.string(), description: z.string() }),
        z.object({ type: z.literal('edit'), id: z.string(), name: z.string(), description: z.string() }),
        z.object({ type: z.literal('activate'), id: z.string() }),
        z.object({ type: z.literal('delete'), id: z.string() }),
      ]).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ change, revision }) => {
    const current = storage.getConfig();
    const next = change ? storage.saveConfig(changeUserPersona(current, change, revision)) : current;
    const library = readUserPersonas(next);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        ...library, revision: personaRevision(library), legacyUserName: next.legacyUserName,
      },
    };
  },
);

registerAppAction(
  'story_app_select_greeting',
  {
    title: 'Select Opening Greeting (Alternate Greetings)',
    description: 'Switch the active opening greeting index (0 = first_mes, 1..N = alternate_greetings) for the current card/slot.',
    inputSchema: {
      index: z.number().int().min(0),
    },
    _meta: APP_ONLY_META,
  },
  async ({ index }) => {
    const config = storage.getConfig();
    if (!config.activeCardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: buildBootstrapPayload(),
      };
    }
    const card = storage.getCard(config.activeCardId);
    const total = card ? 1 + (card.alternateGreetings?.length ?? 0) : 1;
    const clamped = Math.max(0, Math.min(total - 1, index));
    const storyKey = getActiveStoryKey(config);
    const nextConfig = storage.saveConfig({
      activeGreetingIndices: {
        ...(config.activeGreetingIndices ?? {}),
        [storyKey]: clamped,
      },
    });
    // When no turns have been committed yet, re-initialize MVU stat_data with this opening's embedded <update> patch
    if (storyLog.readTurns(storyKey).length === 0) {
      syncSessionToStoryKey(nextConfig, storyKey);
    }
    return {
      content: [{ type: 'text', text: `selected greeting ${clamped + 1}/${total}` }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_edit_greeting',
  {
    title: 'Edit Active Opening Greeting Content',
    description: 'Edit the text of the currently selected opening greeting (firstMessage or alternateGreeting) on the active card.',
    inputSchema: {
      index: z.number().int().min(0),
      content: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ index, content }) => {
    const config = storage.getConfig();
    if (!config.activeCardId) {
      throw new Error('No active character card');
    }
    const card = storage.getCard(config.activeCardId);
    if (!card) {
      throw new Error(`Card not found: ${config.activeCardId}`);
    }
    if (index === 0) {
      card.firstMessage = content;
    } else {
      const alts = [...(card.alternateGreetings ?? [])];
      if (index - 1 >= 0 && index - 1 < alts.length) {
        alts[index - 1] = content;
        card.alternateGreetings = alts;
      }
    }
    storage.saveCard(card);
    return {
      content: [{ type: 'text', text: `edited greeting #${index}` }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_new_chat_slot',
  {
    title: 'Start New Playthrough Chat Slot',
    description:
      'Create a brand-new playthrough chat log for the active card without deleting previous playthroughs, and reset MVU stat_data from [initvar].',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const config = storage.getConfig();
    if (!config.activeCardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: buildBootstrapPayload(),
      };
    }
    const { slotId, storyKey } = storyLog.createSlot(config.activeCardId);
    const next = storage.saveConfig({
      activeChatSlots: {
        ...(config.activeChatSlots ?? {}),
        [config.activeCardId]: slotId,
      },
    });
    syncSessionToStoryKey(next, storyKey);
    return {
      content: [{ type: 'text', text: `created new playthrough slot ${slotId}` }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_import_chat_history',
  {
    title: 'Import SillyTavern Chat History',
    description:
      'Import a SillyTavern .jsonl chat export into the active character card (reuses current empty slot or creates a new playthrough slot so existing chats are never overwritten).',
    inputSchema: {
      filename: z.string(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      cardId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, jsonText, uploadId, cardId }) => {
    const config = storage.getConfig();
    const targetCardId = cardId || config.activeCardId;
    if (!targetCardId) {
      throw new Error('No active character card. Please select or import a character card first.');
    }
    const card = storage.getCard(targetCardId);
    if (!card) {
      throw new Error(`Card not found: ${targetCardId}`);
    }
    const rawText = uploadId
      ? consumeUploadPayload(uploadId)
      : jsonText !== undefined
        ? assertJsonTextByteLimit(jsonText)
        : undefined;
    if (!rawText) {
      throw new Error('Missing chat history payload (expected jsonText or uploadId).');
    }

    const greetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
    const parsed = parseSillyTavernChatJsonl(rawText, { greetings, fallbackUserName: config.userName || 'User' });

    const currentSlotId = config.activeChatSlots?.[targetCardId] || 'default';
    const currentStoryKey = resolveStoryKey(targetCardId, currentSlotId);
    const currentCount = storyLog.countTurns(currentStoryKey);

    let slotId = currentSlotId;
    let storyKey = currentStoryKey;
    if (currentCount > 0) {
      const created = storyLog.createSlot(targetCardId);
      slotId = created.slotId;
      storyKey = created.storyKey;
    }

    storyLog.replaceTurns(storyKey, parsed.turns.map(turn => ({
      ...turn, userName: turn.userName || parsed.userName || config.userName || 'User',
    })));
    // Reset old TableDB snapshots on this replaced slot so unrelated snapshots never contaminate imported history
    storage.deleteStoryTableDatabase(storyKey);

    const nextPatch: Partial<TavernConfig> = {
      activeCardId: targetCardId,
      activeChatSlots: {
        ...(config.activeChatSlots ?? {}),
        [targetCardId]: slotId,
      },
    };
    if (parsed.greetingIndex !== undefined) {
      nextPatch.activeGreetingIndices = {
        ...(config.activeGreetingIndices ?? {}),
        [storyKey]: parsed.greetingIndex,
      };
    }

    const nextConfig = storage.saveConfig(nextPatch);
    syncSessionToStoryKey(nextConfig, storyKey);

    const summaryBits = [
      `Imported ${parsed.turns.length} turns from ${filename}`,
      parsed.greetingIndex !== undefined ? `greeting #${parsed.greetingIndex}` : null,
      parsed.statDataTurnCount > 0 ? `${parsed.statDataTurnCount} MVU snapshots` : null,
    ].filter(Boolean);

    return {
      content: [{ type: 'text', text: summaryBits.join(' · ') }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_switch_chat_slot',
  {
    title: 'Switch Playthrough Chat Slot',
    description: 'Switch the active character card to an existing saved playthrough chat slot.',
    inputSchema: {
      slotId: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ slotId }) => {
    const config = storage.getConfig();
    if (!config.activeCardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: buildBootstrapPayload(),
      };
    }
    const target = slotId || 'default';
    // Reject unknown slot ids instead of persisting them: a stale id in `activeChatSlots` would
    // point every later read at a file that does not exist.
    const knownSlots = storyLog.listSlots(
      config.activeCardId,
      config.activeChatSlots?.[config.activeCardId] || 'default',
    );
    if (!knownSlots.some((s) => s.slotId === target)) {
      return {
        content: [{ type: 'text', text: `slot not found: ${target}` }],
        structuredContent: buildBootstrapPayload(),
      };
    }
    if (target === (config.activeChatSlots?.[config.activeCardId] || 'default')) {
      return { content: [{ type: 'text', text: 'slot already active' }], structuredContent: buildBootstrapPayload() };
    }
    const next = storage.saveConfig({
      activeChatSlots: {
        ...(config.activeChatSlots ?? {}),
        [config.activeCardId]: target,
      },
    });
    syncSessionToStoryKey(next, getActiveStoryKey(next));
    return {
      content: [{ type: 'text', text: `switched to slot ${target}` }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_delete_chat_slot',
  {
    title: 'Delete Playthrough Chat Slot',
    description: 'Permanently delete a specific playthrough chat slot for the active card.',
    inputSchema: {
      slotId: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ slotId }) => {
    const config = storage.getConfig();
    if (!config.activeCardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: buildBootstrapPayload(),
      };
    }
    const storyKey = resolveStoryKey(config.activeCardId, slotId);
    storyLog.deleteSlot(storyKey);
    storage.deleteChatAnalysisLorebook(storyKey);
    storage.deleteStoryAnalyzerState(storyKey);
    storage.deleteStoryTableDatabase(storyKey);
    const sessionForCleanup = storage.getSession(DEFAULT_SESSION_ID);
    if (sessionForCleanup.scopedVariables) {
      let cleaned = false;
      if (sessionForCleanup.scopedVariables.chatByStoryKey && storyKey in sessionForCleanup.scopedVariables.chatByStoryKey) {
        delete sessionForCleanup.scopedVariables.chatByStoryKey[storyKey];
        cleaned = true;
      }
      if (sessionForCleanup.scopedVariables.scriptByStoryKey && storyKey in sessionForCleanup.scopedVariables.scriptByStoryKey) {
        delete sessionForCleanup.scopedVariables.scriptByStoryKey[storyKey];
        cleaned = true;
      }
      if (cleaned) storage.saveSession(sessionForCleanup);
    }
    const currentSlot = config.activeChatSlots?.[config.activeCardId] || 'default';
    let next = config;
    if (currentSlot === slotId) {
      next = storage.saveConfig({
        activeChatSlots: {
          ...(config.activeChatSlots ?? {}),
          [config.activeCardId]: 'default',
        },
      });
    }
    if (currentSlot === slotId) syncSessionToStoryKey(next, getActiveStoryKey(next));
    return {
      content: [{ type: 'text', text: `deleted slot ${slotId}` }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_set_chat_variables',
  {
    title: 'Save Playthrough Chat Variables',
    description: 'Replace the active chat metadata variables if the previous value still matches.',
    inputSchema: {
      cardId: z.string(), chatSlot: z.string(), previous: z.record(z.unknown()), variables: z.record(z.unknown()),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, chatSlot, previous, variables }) => {
    const config = storage.getConfig();
    if (cardId !== config.activeCardId || chatSlot !== (config.activeChatSlots?.[cardId] || 'default')) {
      throw new Error('聊天存档已切换');
    }
    const key = getActiveStoryKey(config);
    const session = storage.getSession(DEFAULT_SESSION_ID);
    const current = session.scopedVariables?.chatByStoryKey?.[key] ?? {};
    if (!isDeepStrictEqual(current, variables)) {
      if (!isDeepStrictEqual(current, previous)) throw new Error('聊天变量已变更，请刷新后重试');
      session.scopedVariables ??= {};
      session.scopedVariables.chatByStoryKey ??= {};
      session.scopedVariables.chatByStoryKey[key] = variables;
      storage.saveSession(session);
    }
    return { content: [], structuredContent: { saved: true } };
  },
);

registerAppAction(
  'story_app_set_stat_data',
  {
    title: 'Update MVU stat_data from Side-Pane Shim',
    description: 'Persist stat_data changes triggered by a card frontend or TavernHelper shim.',
    inputSchema: {
      statData: z.record(z.unknown()),
      expected: z.object({
        cardId: z.string(), chatSlot: z.string(), turnId: z.string().nullable(), greetingIndex: z.number().int().min(0),
      }).optional(),
      messageVariables: z.boolean().optional(),
      receiptOnly: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ statData, expected, messageVariables, receiptOnly }) => {
    if (messageVariables && !expected) {
      return { isError: true, content: [{ type: 'text', text: 'Message writes require the active card, slot and turn.' }] };
    }
    if (expected) {
      const config = storage.getConfig();
      const cardId = config.activeCardId || 'default';
      const chatSlot = config.activeChatSlots?.[cardId] || 'default';
      const storyKey = getActiveStoryKey(config);
      const card = config.activeCardId ? storage.getCard(config.activeCardId) : undefined;
      const greetingIndex = Math.max(0, Math.min(card?.alternateGreetings?.length ?? 0, config.activeGreetingIndices?.[storyKey] ?? 0));
      if (cardId !== expected.cardId || chatSlot !== expected.chatSlot || greetingIndex !== expected.greetingIndex ||
          !storyLog.checkLatestSnapshot(storyKey, expected.turnId, messageVariables ? statData : undefined)) {
        return { isError: true, content: [{ type: 'text', text: '楼层或存档已切换，已取消过期的变量写入' }] };
      }
    }
    const session = storage.getSession(DEFAULT_SESSION_ID);
    if (!isDeepStrictEqual(session.statData ?? {}, statData)) {
      session.statData = statData;
      storage.saveSession(session);
    }
    return {
      content: [{ type: 'text', text: 'stat_data saved' }],
      structuredContent: receiptOnly ? { statData: readableMvuData(statData) } : buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_get_earlier_turns',
  {
    title: 'Read Earlier Story Floors',
    description: 'Page backwards from a saved turn in the active chat without sending MVU snapshots.',
    inputSchema: { cardId: z.string(), chatSlot: z.string(), beforeTurnId: z.string(), floorCount: z.number().int().min(1).max(200) },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, chatSlot, beforeTurnId, floorCount }) => {
    const config = storage.getConfig();
    if (config.activeCardId !== cardId || (config.activeChatSlots?.[cardId] || 'default') !== chatSlot) {
      throw new Error('聊天存档已切换');
    }
    const history = storyLog.readTurns(getActiveStoryKey(config));
    const end = history.findIndex(turn => turn.turnId === beforeTurnId);
    if (end < 0) throw new Error('历史楼层已变更，请刷新后重试');
    const page = splitTurnsByRecentFloors(history.slice(0, end), floorCount);
    return { content: [], structuredContent: {
      turns: page.fullEntries.map(({ turn: { statData, mvuCommands, ...text } }) => text),
      earlierFloorCount: countStoryFloors(page.summarizedTurns),
    } };
  },
);

registerAppAction(
  'story_app_get_turn_stat_data',
  {
    title: 'Read Floor MVU Snapshot',
    description: 'Read a saved MVU snapshot by turnId, or preload a batch of floor snapshots by turnIds.',
    inputSchema: {
      cardId: z.string(), chatSlot: z.string(),
      turnId: z.string().optional(), turnIds: z.array(z.string()).min(1).max(16).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, chatSlot, turnId, turnIds }) => {
    if ((turnId === undefined) === (turnIds === undefined)) {
      return { isError: true, content: [{ type: 'text', text: 'Supply either turnId or turnIds.' }] };
    }
    const config = storage.getConfig();
    const activeId = config.activeCardId || 'default';
    const slot = config.activeChatSlots?.[activeId] || 'default';
    const byId = cardId === activeId && chatSlot === slot
      ? storyLog.readSnapshots(getActiveStoryKey(config), turnIds ?? [turnId!])
      : undefined;
    if (turnIds) {
      const snapshots: Record<string, Record<string, unknown> | null> = Object.create(null);
      let bytes = 0;
      for (const id of turnIds) {
        const raw = byId?.get(id);
        const snapshot = raw == null ? null : readableMvuData(raw);
        const size = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
        // Always return one snapshot, even if it exceeds the usual batch size.
        if (bytes && bytes + size > 256 * 1024) break;
        snapshots[id] = snapshot;
        bytes += size;
      }
      return { content: [], structuredContent: { snapshots } };
    }
    const statData = byId?.get(turnId!);
    return {
      content: [],
      structuredContent: statData === undefined ? { found: false } : { found: true, statData: readableMvuData(statData) },
    };
  },
);

registerAppAction(
  'story_app_set_scoped_vars',
  {
    title: 'Update Isolated Scoped Variables from Side-Pane Shim',
    description:
      'Persist non-message TavernHelper variable scopes (chat/script/character/preset/global) cleanly separate from MVU stat_data.',
    inputSchema: {
      scope: z.enum(['chat', 'character', 'preset', 'global', 'script']),
      scriptId: z.string().optional(),
      cardId: z.string().optional(),
      chatSlot: z.string().optional(),
      presetId: z.string().optional(),
      data: z.record(z.unknown()),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, scriptId, cardId: targetCardId, chatSlot: targetChatSlot, presetId: targetPresetId, data }) => {
    // Defence in depth: the side-pane drops oversized payloads before calling, but any other
    // caller could still hand us something that would bloat sessions/default.json.
    let serializedChars = 0;
    try {
      serializedChars = JSON.stringify(data ?? {}).length;
    } catch {
      return {
        content: [{ type: 'text', text: `scoped_vars(${scope}) rejected: payload is not serializable` }],
        isError: true,
      };
    }
    if (serializedChars > MAX_SCOPED_VARS_JSON_CHARS) {
      return {
        content: [
          {
            type: 'text',
            text: `scoped_vars(${scope}) rejected: ${serializedChars} chars exceeds limit ${MAX_SCOPED_VARS_JSON_CHARS}`,
          },
        ],
        isError: true,
      };
    }
    const config = storage.getConfig();
    const cardId = targetCardId?.trim() || config.activeCardId || 'default';
    const slotId = targetChatSlot?.trim() || config.activeChatSlots?.[cardId] || 'default';
    const presetId = targetPresetId?.trim() || config.activePresetId || 'default';
    const storyKey = resolveStoryKey(cardId, slotId);
    const session = storage.getSession(DEFAULT_SESSION_ID);
    const buckets = (session.scopedVariables ??= {});
    if (scope === 'chat') {
      (buckets.chatByStoryKey ??= {})[storyKey] = data;
    } else if (scope === 'character') {
      (buckets.characterByCardId ??= {})[cardId] = data;
    } else if (scope === 'preset') {
      (buckets.presetById ??= {})[presetId] = data;
    } else if (scope === 'global') {
      buckets.global = data;
    } else if (scope === 'script') {
      const key = (scriptId && scriptId.trim()) || '__default__';
      const byStory = (buckets.scriptByStoryKey ??= {});
      (byStory[storyKey] ??= {})[key] = data;
    }
    storage.saveSession(session);
    return {
      content: [{ type: 'text', text: `scoped_vars(${scope}) saved` }],
    };
  },
);

registerAppAction(
  'story_app_edit_turn',
  {
    title: 'Edit Story Turn Narrative',
    description: 'Edit a committed turn narrative and/or its user message in the local JSONL story log.',
    inputSchema: {
      turnId: z.string(),
      narrative: z.string().optional(),
      userMessage: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ turnId, narrative, userMessage }) => {
    const config = storage.getConfig();
    const storyKey = getActiveStoryKey(config);
    if (narrative === undefined && userMessage === undefined) {
      throw new Error('narrative 与 userMessage 至少需要提供一个');
    }
    if (narrative !== undefined) {
      storyLog.editTurn(storyKey, turnId, narrative);
    }
    if (userMessage !== undefined) {
      storyLog.editTurnUserMessage(storyKey, turnId, userMessage);
    }
    return {
      content: [{ type: 'text', text: 'turn edited' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_append_turn',
  {
    title: 'Append Assistant Floor',
    description: 'Append an assistant floor from script-supplied text without a model round-trip (TavernHelper.createChatMessages).',
    inputSchema: {
      narrative: z.string(),
      userMessage: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ narrative, userMessage }) => {
    const config = storage.getConfig();
    const storyKey = getActiveStoryKey(config);
    const session = storage.getSession(DEFAULT_SESSION_ID);
    const text = storyTurnText(narrative);
    const turn = storyLog.appendTurn(storyKey, {
      narrative: text.narrative,
      userName: config.userName || 'User',
      ...(text.displayNarrative !== undefined ? { displayNarrative: text.displayNarrative } : {}),
      ...(text.memorySummary ? { memorySummary: text.memorySummary } : {}),
      ...(userMessage?.trim() ? { userMessage: userMessage.trim() } : {}),
      statData: session.statData,
    });
    return {
      content: [{ type: 'text', text: `appended turn #${turn.index}` }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_edit_turn_summary',
  {
    title: 'Edit Story Turn Memory Summary',
    description: 'Edit or backfill the concise memorySummary for a specific turn in the JSONL story log.',
    inputSchema: {
      turnId: z.string(),
      memorySummary: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ turnId, memorySummary }) => {
    const config = storage.getConfig();
    storyLog.editTurnSummary(getActiveStoryKey(config), turnId, memorySummary);
    return {
      content: [{ type: 'text', text: 'turn memory summary updated' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_rollback_turn',
  {
    title: 'Rollback or Delete Story Turn (with MVU stat_data restore)',
    description:
      'Roll back JSONL story log to a specific turn and automatically restore MVU stat_data to that exact floor.',
    inputSchema: {
      turnId: z.string(),
      inclusive: z.boolean(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ turnId, inclusive }) => {
    const config = storage.getConfig();
    const storyKey = getActiveStoryKey(config);
    storyLog.rollbackToTurn(storyKey, turnId, inclusive);
    const remainingAfterRollback = storyLog.readTurns(storyKey);
    const activeCardForRollback = config.activeCardId ? storage.getCard(config.activeCardId) : null;
    syncAnalyzerOnHistoryMutation(storage, activeCardForRollback, storyKey, remainingAfterRollback);
    syncTableDbAfterRollback(storage, storyKey, remainingAfterRollback, activeCardForRollback);

    // Restore MVU stat_data (including alternate greeting index), live state, and latestOptions atomically
    syncSessionToStoryKey(config, storyKey);
    const shared = storage.getSession(DEFAULT_SESSION_ID);
    clearTurnHandoff(shared);
    shared.directorTurnState = 'idle';
    shared.stagedSidePaneInput = undefined;
    shared.stagedSidePaneInputAt = undefined;
    shared.pendingDirectorInput = undefined;
    shared.pendingDirectorInputAt = undefined;
    shared.stagedScriptPrompts = undefined;
    shared.stagedScriptPromptsAt = undefined;
    shared.pendingDirectorScriptPrompts = undefined;
    shared.pendingAnalyzerQueue = undefined;
    shared.activeAnalyzerJob = undefined;
    storage.saveSession(shared);

    return {
      content: [{ type: 'text', text: 'story and stat_data rolled back' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_prepare_fork',
  {
    title: 'Prepare Branched Session Fork',
    description: 'Stage the current edited/rolled-back JSONL story log and MVU stat_data so the next new conversation resumes seamlessly.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const config = storage.getConfig();
    const cardId = config.activeCardId || 'default';
    const session = storage.getSession(DEFAULT_SESSION_ID);
    const turns = storyLog.readTurns(getActiveStoryKey(config));
    storage.setPendingFork({
      cardId,
      turns,
      state: { ...session.state },
      statData: session.statData ?? {},
      createdAt: new Date().toISOString(),
    });
    return {
      content: [{ type: 'text', text: 'pending fork staged' }],
      structuredContent: {
        ...buildBootstrapPayload(),
        forkReady: true,
        turnCount: turns.length,
      },
    };
  },
);

registerAppAction(
  'story_app_toggle_card_lore_entry',
  {
    title: 'Toggle Embedded Card Lorebook Entry',
    description: 'Enable or disable a single entry inside a character card embedded lorebook.',
    inputSchema: {
      cardId: z.string(),
      uid: z.string().optional(),
      entryKey: z.string().optional(),
      enabled: z.boolean(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, uid, entryKey, enabled }) => {
    const card = storage.getCard(cardId);
    if (!card || !card.embeddedLorebook) throw new Error(`Embedded lorebook not found for card: ${cardId}`);
    if (entryKey === undefined && uid === undefined) throw new Error('请提供条目键或 UID');
    const book = card.embeddedLorebook;
    if (entryKey !== undefined && card.id !== cardId) throw new Error('找不到角色卡');
    const entry = entryKey === undefined
      ? book.entries.find(e => e.uid === uid)
      : book.entries[embeddedWorldInfoIndex(book, entryKey)];
    if (entry) {
      entry.enabled = enabled;
      storage.saveCard(card);
    }
    return {
      content: [{ type: 'text', text: 'embedded lore entry toggled' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_stage_director_input',
  {
    title: 'Stage Real User Input for Director Mode',
    description:
      'Stages the real user turn text and any pre-generation helper-script prompt injections locally so the side-pane reader can send only a minimal floor-trigger signal to the main director chat.',
    inputSchema: {
      text: z.string().optional(),
      submissionId: z.string().uuid().optional(),
      promptsOnly: z.boolean().optional(),
      source: z.enum(['ui', 'im']).optional(),
      imTarget: z.object({
        provider: z.enum(['telegram', 'feishu', 'discord', 'matrix']),
        chatId: z.string(),
        receiveIdType: z.enum(['chat_id', 'open_id']).optional(),
        replyToMessageId: z.string().optional(),
      }).optional(),
      injectedPrompts: z.array(z.object({
        id: z.string(),
        content: z.string(),
        position: z.string().optional(),
        depth: z.number().optional(),
        role: z.enum(['system', 'user', 'assistant']).optional(),
        should_scan: z.boolean().optional(),
      })).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ text, submissionId, promptsOnly, source, imTarget, injectedPrompts }) => {
    const trimmed = (text ?? '').trim();
    const now = Date.now();
    const session = storage.getSession(DEFAULT_SESSION_ID);
    // Stage ONLY into stagedSidePaneInput (never pendingDirectorInput directly) so unbound / failed sends
    // can never hijack unrelated sessions or subagents; PreInvocation promotes it only after verifying rpModeActive.
    if (!promptsOnly) {
      session.stagedSidePaneInput = trimmed || undefined;
      session.stagedSidePaneInputAt = trimmed ? now : undefined;
      session.stagedSubmissionId = trimmed ? submissionId : undefined;
      session.lastTurnSource = source ?? 'ui';
      session.lastTurnImTarget = source === 'im' ? imTarget : undefined;
    }
    const cleanedPrompts = (injectedPrompts ?? []).filter((p) => p && typeof p.content === 'string' && p.content.trim().length > 0);
    session.stagedScriptPrompts = cleanedPrompts.length > 0 ? cleanedPrompts : undefined;
    session.stagedScriptPromptsAt = cleanedPrompts.length > 0 ? now : undefined;
    storage.saveSession(session);
    return {
      content: [{ type: 'text', text: 'staged' }],
      structuredContent: { ok: true, promptCount: cleanedPrompts.length },
    };
  },
);

registerAppAction(
  'story_app_cancel_submission',
  {
    title: 'Cancel precisely one sidebar submission',
    inputSchema: { submissionId: z.string().uuid() },
    _meta: APP_ONLY_META,
  },
  async ({ submissionId }) => {
    const session = storage.getSession(DEFAULT_SESSION_ID);
    const activeMatches = submissionId === session.activeSubmissionId;
    const stagedMatches = submissionId === session.stagedSubmissionId;
    // An old pane or a delayed click must not invalidate a newer/other turn.
    const canceled = (activeMatches && (!session.stagedSubmissionId || stagedMatches)) ||
      (stagedMatches && (!session.activeSubmissionId || activeMatches));
    if (canceled) {
      clearTurnHandoff(session);
      storage.saveSession(session);
    }
    return {
      content: [{ type: 'text', text: canceled ? 'submission canceled' : 'submission no longer active' }],
      structuredContent: { canceled },
    };
  },
);

registerAppAction(
  'story_app_delete_asset',
  {
    title: 'Delete Tavern Asset',
    description: 'Delete a card, preset, or lorebook by id.',
    inputSchema: {
      kind: z.enum(['card', 'preset', 'lorebook']),
      id: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ kind, id }) => {
    const prevCardId = storage.getConfig().activeCardId;
    if (kind === 'card') {
      storage.deleteCard(id);
      if (prevCardId === id) {
        const session = storage.getSession(DEFAULT_SESSION_ID);
        session.statData = {};
        session.state = createDefaultState();
        session.latestOptions = [];
        session.storyContextEpoch = (session.storyContextEpoch ?? 0) + 1;
        clearTurnHandoff(session);
        storage.saveSession(session);
      }
    }
    if (kind === 'preset') storage.deletePreset(id);
    if (kind === 'lorebook') storage.deleteLorebook(id);
    syncAppResourceMetadata();
    return {
      content: [{ type: 'text', text: 'deleted' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_update_im_bridge',
  {
    title: 'Update External IM Bridge Config & Secrets',
    description:
      'Persist external IM two-way bridge settings (Telegram/Feishu/Discord/Matrix) in config.json and isolate tokens/secrets in im-secrets.json.',
    inputSchema: {
      imBridge: z.object({
        enabled: z.boolean().optional(),
        provider: z.enum(['telegram', 'feishu', 'discord', 'matrix']).optional(),
        inboundMode: z.enum(['auto', 'sidecar', 'relay', 'outbound_only']).optional(),
        inboundEnabled: z.boolean().optional(),
        outboundEnabled: z.boolean().optional(),
        onlyReplyToImTurns: z.boolean().optional(),
        outputFormat: z.object({
          mode: z.enum(['clean', 'raw', 'summary']).optional(),
          includeThinking: z.boolean().optional(),
          includeHeader: z.boolean().optional(),
          includeStats: z.boolean().optional(),
          statsDetail: z.enum(['mvu', 'basic']).optional(),
          includeOptions: z.boolean().optional(),
          includeSummary: z.boolean().optional(),
          stripHtmlWidgets: z.boolean().optional(),
          stripCustomTags: z.boolean().optional(),
          maxChunkChars: z.number().int().min(500).max(4096).optional(),
        }).optional(),
        telegram: z.object({
          apiBaseUrl: z.string().optional(),
          defaultChatId: z.string().optional(),
          allowedChatIds: z.array(z.string()).optional(),
          pollTimeoutSec: z.number().int().min(5).max(50).optional(),
        }).optional(),
        feishu: z.object({
          domain: z.enum(['feishu', 'lark']).optional(),
          appId: z.string().optional(),
          defaultChatId: z.string().optional(),
          defaultReceiveIdType: z.enum(['chat_id', 'open_id']).optional(),
          allowedChatIds: z.array(z.string()).optional(),
        }).optional(),
        discord: z.object({
          apiBaseUrl: z.string().optional(),
          gatewayUrl: z.string().optional(),
          defaultChannelId: z.string().optional(),
          allowedChannelIds: z.array(z.string()).optional(),
          allowedUserIds: z.array(z.string()).optional(),
          displayStyle: z.enum(['prose', 'embed', 'plain']).optional(),
          useEmbeds: z.boolean().optional(),
          quoteDialogue: z.boolean().optional(),
          spoilerThinking: z.boolean().optional(),
          attachAvatar: z.boolean().optional(),
          enableButtons: z.boolean().optional(),
          enableTypingFeedback: z.boolean().optional(),
          embedColor: z.number().int().min(0).max(0xffffff).optional(),
        }).optional(),
        matrix: z.object({
          homeserverUrl: z.string().optional(),
          botUserId: z.string().optional(),
          defaultRoomId: z.string().optional(),
          allowedRoomIds: z.array(z.string()).optional(),
          allowedSenderIds: z.array(z.string()).optional(),
          syncTimeoutMs: z.number().int().min(5000).max(50000).optional(),
        }).optional(),
      }).optional(),
      telegramBotToken: z.string().optional(),
      clearTelegramBotToken: z.boolean().optional(),
      feishuAppSecret: z.string().optional(),
      clearFeishuAppSecret: z.boolean().optional(),
      discordBotToken: z.string().optional(),
      clearDiscordBotToken: z.boolean().optional(),
      matrixAccessToken: z.string().optional(),
      clearMatrixAccessToken: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    imBridge,
    telegramBotToken,
    clearTelegramBotToken,
    feishuAppSecret,
    clearFeishuAppSecret,
    discordBotToken,
    clearDiscordBotToken,
    matrixAccessToken,
    clearMatrixAccessToken,
  }) => {
    if (imBridge) {
      const current = resolveImBridgeConfig(storage.getConfig().imBridge);
      const merged: ImBridgeConfig = resolveImBridgeConfig({
        ...current,
        ...imBridge,
        outputFormat: { ...current.outputFormat, ...(imBridge.outputFormat ?? {}) },
        telegram: { ...current.telegram, ...(imBridge.telegram ?? {}) },
        feishu: { ...current.feishu, ...(imBridge.feishu ?? {}) },
        discord: { ...current.discord, ...(imBridge.discord ?? {}) },
        matrix: { ...current.matrix, ...(imBridge.matrix ?? {}) },
      });
      storage.saveConfig({ imBridge: merged });
    }
    if (clearTelegramBotToken) {
      storage.saveImSecrets({ telegramBotToken: '' });
    } else if (telegramBotToken !== undefined && telegramBotToken.trim().length > 0) {
      storage.saveImSecrets({ telegramBotToken: telegramBotToken.trim() });
    }
    if (clearFeishuAppSecret) {
      storage.saveImSecrets({ feishuAppSecret: '' });
    } else if (feishuAppSecret !== undefined && feishuAppSecret.trim().length > 0) {
      storage.saveImSecrets({ feishuAppSecret: feishuAppSecret.trim() });
    }
    if (clearDiscordBotToken) {
      storage.saveImSecrets({ discordBotToken: '' });
    } else if (discordBotToken !== undefined && discordBotToken.trim().length > 0) {
      storage.saveImSecrets({ discordBotToken: discordBotToken.trim() });
    }
    if (clearMatrixAccessToken) {
      storage.saveImSecrets({ matrixAccessToken: '' });
    } else if (matrixAccessToken !== undefined && matrixAccessToken.trim().length > 0) {
      storage.saveImSecrets({ matrixAccessToken: matrixAccessToken.trim() });
    }
    imRelayManager.syncNow();
    return {
      content: [{ type: 'text', text: 'im bridge updated' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_im_test_send',
  {
    title: 'Send External IM Connectivity Test',
    description: 'Send a test message to the configured Telegram/Feishu/Discord/Matrix target and return the delivery result.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const result = await sendImTestMessage(storage);
    return {
      content: [{ type: 'text', text: result.detail }],
      structuredContent: {
        ok: result.ok,
        detail: result.detail,
        chunksSent: result.chunksSent,
        imBridgeStatus: buildSanitizedImBridgeStatus(storage),
      },
      ...(result.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_im_poll_inbox',
  {
    title: 'Poll External IM Inbound Relay Queue',
    description:
      'Refreshes sidebar relay heartbeat; pops the next queued inbound only when the sidebar is ready.',
    inputSchema: { takeMessage: z.boolean().default(false) },
    _meta: APP_ONLY_META,
  },
  async ({ takeMessage }) => {
    storage.updateImRuntime((cur) => ({
      ...cur,
      relayHeartbeatAt: Date.now(),
    }));
    imRelayManager.syncNow();
    const status = buildSanitizedImBridgeStatus(storage);
    const shouldPopForRelay = takeMessage && status.effectiveOwner === 'relay';
    const message = shouldPopForRelay ? popNextReadyInboundMessage(storage) : null;
    return {
      content: [{ type: 'text', text: message ? 'message' : 'empty' }],
      structuredContent: {
        message,
        imBridgeStatus: buildSanitizedImBridgeStatus(storage),
      },
    };
  },
);

registerAppAction(
  'story_app_get_analyzer_status',
  {
    title: 'Get Periodic Analyzer Status',
    description: 'Return current card periodic-analyzer config, bookmarks, dynamic archive entries, and logs.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const analyzerStatus = buildAnalyzerStatusSnapshot(storage);
    return {
      content: [{ type: 'text', text: analyzerStatus.hasCardConfig ? 'ready' : 'none' }],
      structuredContent: { analyzerStatus },
    };
  },
);

registerAppAction(
  'story_app_update_analyzer_config',
  {
    title: 'Update Periodic Analyzer Configuration',
    description: 'Persist periodic-analyzer executor, model tier, external API settings, and isolated API key.',
    inputSchema: {
      enabled: z.boolean().optional(),
      executor: z.enum(['subagent', 'external_api']).optional(),
      subagentModel: z.enum(['flash', 'flash_lite', 'pro', 'inherit']).optional(),
      enableSanitizer: z.boolean().optional(),
      respectCardFraming: z.boolean().optional(),
      useMemorySummary: z.boolean().optional(),
      summarySource: z.enum(['auto', 'off', 'memory_summary', 'table_db']).optional(),
      unlimitedInputChars: z.boolean().optional(),
      activePresetId: z.string().optional(),
      externalApi: z
        .object({
          url: z.string().optional(),
          model: z.string().optional(),
          thinkingEnabled: z.boolean().optional(),
          temperature: z.number().nullable().optional(),
          topP: z.number().nullable().optional(),
          maxTokens: z.number().nullable().optional(),
          reasoningEffort: z.enum(['low', 'medium', 'high', '']).optional(),
        })
        .optional(),
      externalApiKey: z.string().optional(),
      clearExternalApiKey: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const cfg = storage.getConfig();
    const current = resolvePeriodicAnalyzerConfig(cfg.periodicAnalyzer);
    const nextPresets = { ...(current.activePresetByCard ?? {}) };
    if (args.activePresetId !== undefined && cfg.activeCardId) {
      nextPresets[cfg.activeCardId] = args.activePresetId.trim();
    }

    const nextExt = { ...current.externalApi };
    if (args.externalApi) {
      if (args.externalApi.url !== undefined) nextExt.url = args.externalApi.url.trim().replace(/\/+$/, '');
      if (args.externalApi.model !== undefined) nextExt.model = args.externalApi.model.trim();
      if (args.externalApi.thinkingEnabled !== undefined) nextExt.thinkingEnabled = args.externalApi.thinkingEnabled;
      if (args.externalApi.reasoningEffort !== undefined) nextExt.reasoningEffort = args.externalApi.reasoningEffort;
      if ('temperature' in args.externalApi) {
        nextExt.temperature = args.externalApi.temperature ?? undefined;
      }
      if ('topP' in args.externalApi) {
        nextExt.topP = args.externalApi.topP ?? undefined;
      }
      if ('maxTokens' in args.externalApi) {
        nextExt.maxTokens = args.externalApi.maxTokens ?? undefined;
      }
    }

    const nextAnalyzer = resolvePeriodicAnalyzerConfig({
      ...current,
      ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
      ...(args.executor !== undefined ? { executor: args.executor } : {}),
      ...(args.subagentModel !== undefined ? { subagentModel: args.subagentModel } : {}),
      ...(args.enableSanitizer !== undefined ? { enableSanitizer: args.enableSanitizer } : {}),
      ...(args.respectCardFraming !== undefined ? { respectCardFraming: args.respectCardFraming } : {}),
      ...(args.useMemorySummary !== undefined ? { useMemorySummary: args.useMemorySummary } : {}),
      ...(args.summarySource !== undefined ? { summarySource: args.summarySource } : {}),
      ...(args.unlimitedInputChars !== undefined ? { unlimitedInputChars: args.unlimitedInputChars } : {}),
      externalApi: nextExt,
      activePresetByCard: nextPresets,
    });

    storage.saveConfig({ periodicAnalyzer: nextAnalyzer });
    if (!nextAnalyzer.enabled) {
      // Remove only queued ruby_archive jobs when periodicAnalyzer is turned off (keep table_db/plot_plan intact!)
      const shared = storage.getSession(DEFAULT_SESSION_ID);
      if (shared.pendingAnalyzerQueue) {
        const kept = shared.pendingAnalyzerQueue.filter((j) => (j.kind ?? 'ruby_archive') !== 'ruby_archive');
        shared.pendingAnalyzerQueue = kept.length > 0 ? kept : undefined;
      }
      if (shared.activeAnalyzerJob && (shared.activeAnalyzerJob.kind ?? 'ruby_archive') === 'ruby_archive') {
        shared.activeAnalyzerJob = undefined;
      }
      storage.saveSession(shared);
      if (!resolveTableDatabaseConfig(cfg.tableDatabase).enabled && !resolvePlotPlannerConfig(cfg.plotPlanner).enabled) {
        clearPendingAnalyzerQueue(storage);
      }
    }
    if (args.clearExternalApiKey) {
      storage.saveAnalyzerSecrets({ externalApiKey: '' });
    } else if (args.externalApiKey !== undefined && args.externalApiKey.trim()) {
      storage.saveAnalyzerSecrets({ externalApiKey: args.externalApiKey.trim() });
    }

    return {
      content: [{ type: 'text', text: 'analyzer config updated' }],
      structuredContent: {
        analyzerStatus: buildAnalyzerStatusSnapshot(storage),
        tableDbStatus: getTableDatabaseStatusSnapshot(storage, { skipDiskIfDisabled: true }),
      },
    };
  },
);

registerAppAction(
  'story_app_run_analyzer',
  {
    title: 'Run Periodic Analyzer Task(s)',
    description: 'Manually trigger one or all periodic analyzer tasks via external API or stage subagent jobs.',
    inputSchema: {
      taskSpec: z.string().optional(),
      runAll: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ taskSpec, runAll }, { signal }) => {
    const result = await runManualAnalyzerTasks(storage, { taskSpec, runAll, signal });
    return {
      content: [{ type: 'text', text: result.summary }],
      structuredContent: {
        result,
        analyzerStatus: buildAnalyzerStatusSnapshot(storage),
      },
      ...(result.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_rollback_analyzer',
  {
    title: 'Rollback Last Analyzer Output Snapshot',
    description: 'Restore the single-slot pre-overwrite snapshot of the most recently updated dynamic archive entry.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const res = rollbackAnalyzerOutput(storage);
    return {
      content: [{ type: 'text', text: res.ok ? `已回滚档案条目：${res.outputKey}` : (res.reason ?? '回滚失败') }],
      structuredContent: {
        result: res,
        analyzerStatus: buildAnalyzerStatusSnapshot(storage),
      },
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_fetch_analyzer_models',
  {
    title: 'Fetch External Analyzer API Models',
    description: 'Probe configured OpenAI-compatible external auxiliary API endpoint and list available models.',
    inputSchema: {
      url: z.string().optional(),
      apiKey: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ url, apiKey }, { signal }) => {
    const res = await fetchAnalyzerExternalModels(storage, { url, apiKey, signal });
    return {
      content: [{ type: 'text', text: res.ok ? `找到 ${res.models.length} 个模型` : (res.error ?? '拉取失败') }],
      structuredContent: res,
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_update_analyzer_entry',
  {
    title: 'Edit, Toggle, or Delete Dynamic Analysis Lorebook Entry',
    description: 'Modify content, enabled state, or remove an entry in the current playthrough dynamic archive lorebook.',
    inputSchema: {
      uid: z.string(),
      content: z.string().optional(),
      enabled: z.boolean().optional(),
      deleteEntry: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ uid, content, enabled, deleteEntry }) => {
    const config = storage.getConfig();
    const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
    if (!card) {
      return {
        content: [{ type: 'text', text: '未激活角色卡' }],
        structuredContent: { analyzerStatus: buildAnalyzerStatusSnapshot(storage) },
        isError: true,
      };
    }
    const storyKey = getActiveStoryKey(config);
    const book =
      storage.getChatAnalysisLorebook(storyKey) ??
      createEmptyChatAnalysisLorebook(storyKey, card.name);
    const idx = book.entries.findIndex((e) => e.uid === uid);
    if (idx >= 0) {
      if (deleteEntry) {
        book.entries.splice(idx, 1);
      } else {
        book.entries[idx] = {
          ...book.entries[idx],
          ...(content !== undefined ? { content } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
        };
      }
      storage.saveChatAnalysisLorebook(storyKey, book);
    }
    return {
      content: [{ type: 'text', text: deleteEntry ? 'entry deleted' : 'entry updated' }],
      structuredContent: { analyzerStatus: buildAnalyzerStatusSnapshot(storage) },
    };
  },
);

registerAppAction(
  'story_app_get_table_db_status',
  {
    title: 'Get Structured Memory Database & QRF Plot Planner Status',
    description: 'Read structured memory database tables, locks, snapshots, logs, and QRF plot planner configuration.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    return {
      content: [{ type: 'text', text: 'table db status loaded' }],
      structuredContent: { tableDbStatus: getTableDatabaseStatusSnapshot(storage) },
    };
  },
);

registerAppAction(
  'story_app_update_table_db_config',
  {
    title: 'Update Structured Memory Database & QRF Plot Planner Config',
    description: 'Persist TableDB settings, QRF Plot Planner settings, or optional directorMode linkage.',
    inputSchema: {
      tableDatabase: z
        .object({
          enabled: z.boolean().optional(),
          autoUpdateFrequency: z.number().int().min(1).max(50).optional(),
          autoUpdateThreshold: z.number().int().min(1).max(50).optional(),
          updateBatchSize: z.number().int().min(1).max(20).optional(),
          skipUpdateFloors: z.number().int().min(0).max(20).optional(),
          recentChronicleBlueLightCount: z.number().int().min(0).max(30).optional(),
          specialIndexLockEnabled: z.boolean().optional(),
          externalModelOverride: z.string().optional(),
          worldbookTokenBudget: z.number().int().min(2048).max(65536).optional(),
        })
        .optional(),
      plotPlanner: z
        .object({
          enabled: z.boolean().optional(),
          contextTurns: z.number().int().min(1).max(30).optional(),
          includeTableDbContext: z.boolean().optional(),
          enableChronicleRecall: z.boolean().optional(),
          customPrompt: z.string().optional(),
          externalModelOverride: z.string().optional(),
        })
        .optional(),
      enableDirectorMode: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const cfg = storage.getConfig();
    const patch: Partial<TavernConfig> = {};

    if (args.enableDirectorMode === true) {
      patch.directorMode = true;
    }

    if (args.tableDatabase) {
      const nextDb = resolveTableDatabaseConfig({
        ...cfg.tableDatabase,
        ...args.tableDatabase,
      });
      patch.tableDatabase = nextDb;
      if (!nextDb.enabled) {
        const shared = storage.getSession(DEFAULT_SESSION_ID);
        if (shared.pendingAnalyzerQueue) {
          const kept = shared.pendingAnalyzerQueue.filter((j) => j.kind !== 'table_db');
          shared.pendingAnalyzerQueue = kept.length > 0 ? kept : undefined;
        }
        if (shared.activeAnalyzerJob?.kind === 'table_db') {
          shared.activeAnalyzerJob = undefined;
        }
        storage.saveSession(shared);
      }
    }

    if (args.plotPlanner) {
      const nextPlot = resolvePlotPlannerConfig({
        ...cfg.plotPlanner,
        ...args.plotPlanner,
      });
      patch.plotPlanner = nextPlot;
      if (!nextPlot.enabled) {
        const shared = storage.getSession(DEFAULT_SESSION_ID);
        shared.pendingPlotPlan = undefined;
        if (shared.pendingAnalyzerQueue) {
          const kept = shared.pendingAnalyzerQueue.filter((j) => j.kind !== 'plot_plan');
          shared.pendingAnalyzerQueue = kept.length > 0 ? kept : undefined;
        }
        if (shared.activeAnalyzerJob?.kind === 'plot_plan') {
          shared.activeAnalyzerJob = undefined;
        }
        storage.saveSession(shared);
      }
    }

    storage.saveConfig(patch);
    return {
      content: [{ type: 'text', text: 'table database config updated' }],
      structuredContent: {
        tableDbStatus: getTableDatabaseStatusSnapshot(storage),
        analyzerStatus: buildAnalyzerStatusSnapshot(storage),
      },
    };
  },
);

registerAppAction(
  'story_app_run_table_db',
  {
    title: 'Manually Run Structured Memory Table Fill',
    description: 'Trigger manual table fill via external API or queue subagent jobs.',
    inputSchema: {
      targetSheetKeys: z.array(z.string()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ targetSheetKeys }, { signal }) => {
    const result = await runManualTableDbUpdate(storage, { targetSheetKeys, signal });
    return {
      content: [{ type: 'text', text: result.summary }],
      structuredContent: {
        result,
        tableDbStatus: getTableDatabaseStatusSnapshot(storage),
      },
      ...(result.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_mutate_table_db_row',
  {
    title: 'Edit, Add, Delete, Lock Row or Restore TableDB Snapshot',
    description: 'Mutate a row or restore a floor snapshot in the active story structured memory database.',
    inputSchema: {
      action: z.enum(['update_row', 'add_row', 'delete_row', 'toggle_lock', 'clear_sheet', 'restore_snapshot']),
      sheetUid: z.string().optional(),
      rowIndex: z.number().int().optional(),
      cells: z.array(z.string()).optional(),
      rowId: z.string().optional(),
      ordinal: z.number().int().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const res = mutateStoryTableDbRow(storage, args);
    return {
      content: [{ type: 'text', text: res.message }],
      structuredContent: {
        result: res,
        tableDbStatus: getTableDatabaseStatusSnapshot(storage),
      },
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_import_table_db_template',
  {
    title: 'Import Shujuku Table Template JSON',
    description: 'Import a community shujuku template JSON (or reset to built-in 8 default sheets).',
    inputSchema: {
      templateJson: z.string().optional(),
      templateName: z.string().optional(),
      resetToDefault: z.boolean().optional(),
      applyToCurrentStory: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const res = applyCustomTemplateToTableDb(storage, args);
    return {
      content: [{ type: 'text', text: res.ok ? `已应用模板：${res.templateName} (${res.sheetCount} 表)` : (res.error ?? '导入失败') }],
      structuredContent: {
        result: res,
        tableDbStatus: getTableDatabaseStatusSnapshot(storage),
      },
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_export_table_db_template',
  {
    title: 'Export Shujuku Table Template JSON',
    description: 'Export current structured memory database schema (optionally with data rows) in shujuku template JSON format.',
    inputSchema: {
      includeDataRows: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ includeDataRows }) => {
    const res = exportActiveTableDbTemplateJson(storage, Boolean(includeDataRows));
    return {
      content: [{ type: 'text', text: res.json }],
      structuredContent: res,
    };
  },
);

async function main() {
  publishRuntimeDataDirPointer(storage.rootDir);
  imRelayManager.startWatchLoop();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.once('SIGINT', () => imRelayManager.stop());
  process.once('SIGTERM', () => imRelayManager.stop());
}

if (isDirectMain(import.meta.url)) {
  main().catch((err) => {
    console.error('TavernInAGY MCP server error:', err);
    process.exit(1);
  });
}

import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { App } from '@modelcontextprotocol/ext-apps';
import * as zod4 from 'zod4';
import * as lodash from 'lodash-es';
import * as jsYaml from 'js-yaml';
import type {
  ImBridgeConfig,
  ImQueuedInboundMessage,
  ImTargetRef,
  MemoryPluginConfig,
  PromptPaddingConfig,
  RegexScript,
  SensitiveWordFilterConfig,
  ScriptInjectedPrompt,
  TavernHelperScript,
  TavernHelperScriptButton,
  UserPersonaChange,
} from '../core/types';
import { UserPersonas, type PersonaSnapshot } from './UserPersonas';
import { CharacterCardLibrary } from './CharacterCardLibrary';
import { ImBridgeSettings, type ImBridgeStatusSummary } from './ImBridgeSettings';
import {
  PeriodicAnalyzerSettings,
  type AnalyzerStatusSummary,
} from './PeriodicAnalyzerSettings';
import {
  TableDatabaseSettings,
  type TableDatabaseStatusSummary,
} from './TableDatabaseSettings';
import {
  SensitiveFilterSettings,
  type SensitiveFilterPreviewResult,
} from './SensitiveFilterSettings';
import {
  PromptPaddingSettings,
  type PromptPaddingPreviewResult,
} from './PromptPaddingSettings';
import { createChatApiFetch, type SandboxApiProxy, type SandboxProxyResult } from './sandbox-api-proxy';
import { installWindowExportBridge, type SandboxExportHandler } from './export-bridge';
import { createWorldInfoFetch, readWorldbook, type NativeWorldInfo, type WorldbookTarget } from './world-info';
import { createWorldbookWriteQueue } from './worldbook-write-queue';
import { stableStringify } from './stable-json';
import { callAppTool } from './app-rpc';
import { createContextEventSource, createFunctionToolRegistry, ST_EVENT_TYPES } from './st-context';
import { countStoryFloors, resolveMemoryPluginConfig, splitTurnsByRecentFloors } from '../core/memory-engine';
import { MvuTreeView } from './MvuTreeView';
import { TavernFrontendHost, type CardFrontendPayload } from './TavernFrontendHost';
import { MvuZodRuntimeHost, type MvuZodRuntimeHandle } from './MvuZodRuntimeHost';
import { FloorRenderer } from './FloorRenderer';
import { loadFrontendWithScriptCache, type HelperScriptCache } from './helper-script-cache';
import { GlobalHelperManager, prepareGlobalHelperImport } from './GlobalHelperManager';
import { RegexManager, type RegexImportMode, type RegexMutation, type RegexSummary } from './RegexManager';
import { ExternalWorldbookEditor } from './ExternalWorldbookEditor';
import { EmbeddedWorldbookEntryEditor } from './WorldbookEntryEditor';
import { isRegexImportJson, parseRegexImportJson } from '../core/regex-parser';
import { StoryFloor } from './StoryFloor';
import { preferredPanelHeight } from './panel-height';
import { buildChatRows, type ChatRowTarget } from './chat-rows';
import {
  isProseBeautifierScript,
  type SandboxMessageMutator,
  type SandboxMessageOp,
  type SandboxMessageResult,
  type SandboxScopedVariables,
  type SandboxStatUpdate,
  reloadSandboxDefaults,
  type SandboxWorldbookEntry,
} from './sandbox-shim';
import { unpackCharacterCardPng } from './png-unpack';
import { UiTemplatesPanel } from './UiTemplatesPanel';
import type { RpHubUiTemplate } from '../core/types';

if (typeof window !== 'undefined') {
  const w = window as unknown as Record<string, unknown>;
  w.__TAVERN_ZOD4__ = zod4;
  w.__TAVERN_RELOAD_DEFAULTS__ = reloadSandboxDefaults;
  w.__TAVERN_LODASH__ = lodash;
  w.__TAVERN_YAML__ = {
    ...jsYaml,
    parse: jsYaml.load,
    stringify: jsYaml.dump,
  };
}

const ST_COMPAT_IMAGE_RE =
  /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)|<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;

function extractLatestImageUrls(text: string): string[] {
  const urls: string[] = [];
  if (!text) return urls;
  ST_COMPAT_IMAGE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ST_COMPAT_IMAGE_RE.exec(text))) {
    const url = (match[1] || match[2] || '').trim();
    if (/^(?:https?:\/\/|\/\/|blob:|data:image\/(?:png|webp|jpe?g|avif);)/i.test(url)) urls.push(url);
  }
  return urls;
}

interface EmbeddedLoreEntrySummary {
  entryKey?: string;
  uid: string;
  comment: string;
  keys: string[];
  constant: boolean;
  enabled: boolean;
  order: number;
}

interface HelperScriptSummary extends Pick<TavernHelperScript, 'id' | 'button'> {
  index: number;
  name: string;
  enabled: boolean;
  charLength: number;
}

interface CardSummary {
  id: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  allGreetings?: string[];
  activeGreetingIndex?: number;
  tags: string[];
  /** Full card fields for the ACTIVE card only, consumed by in-floor sandbox widgets. */
  charData?: CardFrontendPayload['charData'];
  avatarDataUrl?: string;
  avatarSize?: number;
  importedAt?: string;
  avatar?: string;
  hasEmbeddedLorebook: boolean;
  embeddedLorebookName?: string;
  charWorldbookName?: string;
  embeddedLorebookCount: number;
  embeddedLorebookEntries?: EmbeddedLoreEntrySummary[];
  hasFrontendHtml?: boolean;
  hasHelperScripts?: boolean;
  uiTemplates?: RpHubUiTemplate[];
  regexScripts?: RegexSummary[];
  regexRevision?: string;
  helperScripts?: HelperScriptSummary[];
}

interface PresetPromptSummary {
  identifier: string;
  name: string;
  role: string;
  enabled: boolean;
  marker: boolean;
  isSectionHeader: boolean;
  charLength: number;
}

interface PresetSummary {
  id: string;
  name: string;
  regexCount: number;
  samplingMeta: Record<string, unknown>;
  prompts: PresetPromptSummary[];
  regexScripts?: RegexSummary[];
  regexRevision?: string;
  helperScripts?: HelperScriptSummary[];
}

interface LorebookSummary {
  id: string;
  name: string;
  entryCount: number;
  constantCount: number;
  scanDepth: number;
  tokenBudget: number;
}

interface LiveState {
  location: string;
  timeOfDay: string;
  mood: string;
  outfit: string;
  affection: number;
  inventory: string[];
  activeGoals: string[];
  summary: string;
}

interface WaveOption {
  label: string;
  category: string;
  text: string;
}

interface StoryTurnItem {
  userOnly?: true;
  turnId: string;
  index: number;
  userMessage?: string;
  userName?: string;
  narrative: string;
  displayNarrative?: string;
  memorySummary?: string;
  statsSnapshot?: {
    location?: string;
    mood?: string;
    outfit?: string;
    affection?: number;
  };
  createdAt: string;
}

interface ChatSlotSummary {
  slotId: string;
  storyKey: string;
  label: string;
  turnCount: number;
  updatedAt: string;
}

interface HistoryPage {
  turns: StoryTurnItem[];
  earlierFloorCount: number;
}

interface TavernConfig {
  enabled: boolean;
  allowExternalApiProxy?: boolean;
  allowHostDomHelperMount?: boolean;
  userName: string;
  userPersona: string;
  legacyUserName?: string;
  activeCardId: string | null;
  activePresetId: string | null;
  activeLorebookIds: string[];
  cooldownTurns: number;
  postHistoryRefreshInterval: number;
  enablePostHistoryInjection: boolean;
  statelessPerTurn?: boolean;
  directorMode?: boolean;
  directorSubagentType?: 'self' | 'story-writer' | 'story-writer-enhanced';
  writerCommitMode?: 'mcp_tool' | 'plain_text_stop_hook';
  enhancedSubagentAcknowledged?: boolean;
  uiScale?: number;
  proseFontSize?: number;
  proseLineHeight?: number;
  maxReadingWidth?: number;
  enableRegexBeautify?: boolean;
  unknownTagMode?: 'fold' | 'keep' | 'hide';
  authorsNote?: string;
  authorsNoteEnabled?: boolean;
  visibleFloorLimit?: number;
  memoryPlugin?: MemoryPluginConfig;
  sensitiveWordFilter?: SensitiveWordFilterConfig;
  promptPadding?: PromptPaddingConfig;
  imBridge?: ImBridgeConfig;
}

interface BootstrapData {
  earlierFloorCount?: number;
  chatVariables?: Record<string, unknown>;
  statBeforePreview?: Record<string, unknown>;
  panelPreview?: true;
  addedResourceOrigins?: string[];
  config: TavernConfig;
  cards: CardSummary[];
  presets: PresetSummary[];
  lorebooks: LorebookSummary[];
  sessionState: LiveState;
  statData?: Record<string, unknown>;
  uiTemplateStates?: Record<string, Record<string, unknown>>;
  scopedVariables?: SandboxScopedVariables;
  latestOptions: WaveOption[];
  storyTurns: StoryTurnItem[];
  chatSlots?: ChatSlotSummary[];
  activeChatSlot?: string;
  storyRevision?: string;
  globalRegexScripts?: RegexSummary[];
  globalRegexRevision?: string;
  globalHelperScripts?: Array<HelperScriptSummary & { id: string; contentHash: string }>;
  activeDisplayRegexScripts?: RegexScript[];
  imBridgeStatus?: ImBridgeStatusSummary;
  analyzerStatus?: AnalyzerStatusSummary;
  tableDbStatus?: TableDatabaseStatusSummary;
  dataDir: string;
  versionInfo?: {
    runtimeVersion: string;
    manifestVersion?: string;
  };
}

const UI_VERSION = '0.10.0';

type TabKey = 'chat' | 'personas' | 'cards' | 'presets' | 'lorebooks' | 'memory' | 'state';
type RegexScope = 'global' | 'preset' | 'card';

interface RegexTarget {
  scope: RegexScope;
  targetId?: string;
}

interface PendingRegexImport extends RegexTarget {
  fileName: string;
  jsonText: string;
  count: number;
}

/**
 * Hard cap for a single persisted scoped-variable bucket. Protects `sessions/default.json`
 * from being inflated by base64 blobs, battle logs, or runaway tick state. 256 KB is far above
 * anything a normal card stores in chat/script scope, and far below anything that would make the
 * full-file `saveSession` rewrite hurt.
 */
const MAX_SCOPED_VARS_JSON_CHARS = 256_000;
/** Warn once per bucket so a per-tick writer cannot flood the console. */
const scopedOversizeWarned = new Set<string>();

export function AppView() {
  const appRef = useRef<App | null>(null);
  const floorStatCacheRef = useRef<Map<string, Map<string, Record<string, unknown>>>>(new Map());
  const scopedVarsRef = useRef<SandboxScopedVariables>({
    chat: {},
    character: {},
    preset: {},
    global: {},
    script: {},
  });
  const scopedVarsRevRef = useRef<number>(0);
  const scopedContextKeyRef = useRef<string>('');
  const scopedTargetRef = useRef<{ cardId: string; chatSlot: string; presetId: string }>({
    cardId: 'default',
    chatSlot: 'default',
    presetId: 'default',
  });
  const scopedPersistedJsonRef = useRef<Map<string, string>>(new Map());
  const scopedPendingRef = useRef<
    Map<
      string,
      {
        scope: 'chat' | 'character' | 'preset' | 'global' | 'script';
        scriptId?: string;
        data: Record<string, unknown>;
        json: string;
        target: { cardId: string; chatSlot: string; presetId: string };
      }
    >
  >(new Map());
  const scopedPersistTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const composerTextRef = useRef<string>('');
  const [data, setData] = useState<BootstrapData | null>(null);
  const [tab, setTab] = useState<TabKey>('chat');
  const [cardLibraryEpoch, setCardLibraryEpoch] = useState(0);
  const [cardAvatarRefresh, setCardAvatarRefresh] = useState(0);
  const loadCardAvatars = useCallback(async (ids: string[], signal: AbortSignal) => {
    const app = appRef.current;
    if (!app) return [];
    const response = await callAppTool(app, 'story_app_card_avatars', { ids }, { signal });
    const result = response.structuredContent as { avatars?: Array<{ id: string; dataUrl: string }> } | undefined;
    return response.isError ? [] : result?.avatars ?? [];
  }, []);
  // A player can leave the card tab before a star write returns. Make the
  // reopened shelf wait for that write rather than displaying an old snapshot.
  const favoriteWriteTail = useRef<Promise<void>>(Promise.resolve());
  const requestCardFavorites = useCallback((change?: { id: string; favorite: boolean }, signal?: AbortSignal) => {
    const work = favoriteWriteTail.current.then(async () => {
      signal?.throwIfAborted();
      const app = appRef.current;
      if (!app) throw new Error('插件尚未连接');
      const response = await callAppTool(app, 'story_app_card_favorites', change ? { change } : {}, { signal });
      const data = response.structuredContent as { favoriteIds?: string[] } | undefined;
      if (response.isError || !Array.isArray(data?.favoriteIds)) {
        throw new Error(response.content.find((item) => item.type === 'text')?.text || '无法读取角色卡收藏');
      }
      return data.favoriteIds;
    });
    if (change) favoriteWriteTail.current = work.then(() => undefined, () => undefined);
    return work;
  }, []);
  const [memorySubTab, setMemorySubTab] = useState<'window' | 'table_db' | 'plot_planner'>('window');
  const [personaRefresh, setPersonaRefresh] = useState(0);
  const requestPersonas = useCallback(async (change?: UserPersonaChange, revision?: string) => {
    const app = appRef.current;
    if (!app) throw new Error('面板尚未连接');
    const res = await callAppTool(app, 'story_app_user_personas', change ? { change, revision } : {});
    if (res.isError) throw new Error(res.content.find(c => c.type === 'text')?.text || '读取人设失败');
    const snapshot = res.structuredContent as unknown as PersonaSnapshot;
    if (!snapshot.profiles.some(p => p.id === snapshot.activeId)) throw new Error('未找到当前玩家');
    return snapshot;
  }, []);
  const onPersonaSnapshot = useCallback((snapshot: PersonaSnapshot) => {
    const active = snapshot.profiles.find(p => p.id === snapshot.activeId);
    if (!active) return;
    setData(prev => prev && ({
      ...prev,
      config: { ...prev.config, userName: active.name, userPersona: active.description, legacyUserName: snapshot.legacyUserName },
    }));
  }, []);
  const [statusMsg, setStatusMsg] = useState<string>('正在连接 TavernInAGY 本地引擎...');
  const [helperNotice, setHelperNotice] = useState('');
  const noticeDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (helperNotice && noticeDialog.current && !noticeDialog.current.open) noticeDialog.current.showModal();
  }, [helperNotice]);
  const [enhancedConfirmOpen, setEnhancedConfirmOpen] = useState(false);
  const [enhancedConfirmBusy, setEnhancedConfirmBusy] = useState(false);
  const [subagentSwitching, setSubagentSwitching] = useState(false);
  const enhancedConfirmDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (enhancedConfirmOpen && enhancedConfirmDialog.current && !enhancedConfirmDialog.current.open) {
      enhancedConfirmDialog.current.showModal();
    }
  }, [enhancedConfirmOpen]);
  const [presetSearch, setPresetSearch] = useState('');
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const readOnly = false;
  const [hostCanMessage, setHostCanMessage] = useState(false);
  const canMessage = hostCanMessage;
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<string>('');
  const [editingOpening, setEditingOpening] = useState<boolean>(false);
  const [editingOpeningDraft, setEditingOpeningDraft] = useState<string>('');
  const [extraFloors, setExtraFloors] = useState(0);
  const [earlierPage, setEarlierPage] = useState<HistoryPage | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const historyRequest = useRef<symbol | null>(null);
  const [showSavedOpening, setShowSavedOpening] = useState(false);
  const [composerText, setComposerText] = useState<string>('');
  const [pendingSend, setPendingSend] = useState<string | null>(null);
  const sendingRef = useRef<boolean>(false);
  const pendingBaseLastTurnIdRef = useRef<string | null>(null);
  const [cardFrontend, setCardFrontend] = useState<{ signature: string; payload: CardFrontendPayload } | null>(null);
  const helperScriptCache = useRef<HelperScriptCache>(new Map());
  const [frontendRetry, setFrontendRetry] = useState(0);
  const runtimeRef = useRef<MvuZodRuntimeHandle>(null);
  const [runtimeRevision, setRuntimeRevision] = useState(0);
  const [runtimeReady, setRuntimeReady] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const pendingUserTextRef = useRef<string | null>(null);
  const submissionIdRef = useRef<string | null>(null);
  const [buttonOverrides, setButtonOverrides] = useState(() => new Map<string, TavernHelperScriptButton[]>());
  const [newOrigins, setNewOrigins] = useState<string[]>([]);
  const [pendingProxySetting, setPendingProxySetting] = useState<boolean | null>(null);
  const proxyScope = JSON.stringify([data?.config.activeCardId, data?.activeChatSlot]);
  const generationSequence = useRef(0);
  const [generationReceipt, setGenerationReceipt] = useState<{
    scope: string; time: string; status?: number; excerpt: string;
  } | null>(null);
  const eventSource = useMemo(createContextEventSource, []);
  const completionSettingsRef = useRef<Record<string, unknown>>({});
  const toolRegistry = useMemo(() => createFunctionToolRegistry(() => completionSettingsRef.current), []);
  const worldbookCacheRef = useRef(new Map<string, Promise<unknown>>());
  const handleButtonsSync = useCallback((id: string, buttons: TavernHelperScriptButton[]) => {
    setButtonOverrides(previous => new Map(previous).set(id, buttons));
  }, []);
  const handleApiProxy = useCallback<SandboxApiProxy>(async (mode, payload, signal) => {
    const sequence = mode === 'generate' ? ++generationSequence.current : undefined;
    if (sequence !== undefined) setGenerationReceipt(null);
    let response: SandboxProxyResult | undefined;
    try {
      const result = appRef.current
        ? await callAppTool(
            appRef.current,
            'story_app_proxy_chat_api',
            { mode, payload },
            { timeout: mode === 'generate' ? 185_000 : 35_000, signal },
          )
        : undefined;
      const value = result?.structuredContent as SandboxProxyResult | undefined;
      if (!result?.isError && value && Number.isInteger(value.status)) response = value;
    } finally {
      if (sequence === generationSequence.current) {
        const body = response?.body as { choices?: Array<{ message?: { content?: unknown }; text?: string }> } | null;
        const choice = body?.choices?.[0];
        const content = choice?.message?.content ?? choice?.text;
        const reply = typeof content === 'string' ? content :
          Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : '').join('') : '';
        setGenerationReceipt({ scope: proxyScope, time: new Date().toLocaleTimeString(), status: response?.status,
          excerpt: reply.length > 300 ? reply.slice(0, 300) + '…' : reply });
      }
    }
    if (!response) {
      return { status: 502, body: { error: { message: '侧栏无法连接模型转发工具' } } };
    }
    return response;
  }, [proxyScope]);
  const handleExportFile = useCallback<SandboxExportHandler>(async (payload) => {
    const app = appRef.current;
    if (!app) return;
    try {
      const res = await callAppTool(app, 'story_app_save_export', {
        filename: payload.filename,
        content: payload.content,
        encoding: payload.encoding ?? 'utf8',
        mimeType: payload.mimeType,
      });
      const sc = res?.structuredContent as { ok?: boolean; savedPath?: string; filename?: string; bytes?: number } | undefined;
      if (!res?.isError && sc?.savedPath) {
        const kb = Math.max(0.1, (sc.bytes ?? payload.content.length) / 1024).toFixed(1);
        setStatusMsg(`已导出文件至本地：${sc.savedPath} (${kb} KB)`);
      } else {
        setStatusMsg(`导出文件失败：请检查侧栏连接或稍后重试`);
      }
    } catch (err) {
      setStatusMsg(`导出文件失败：${String(err)}`);
    }
  }, []);
  const [mvuSchemaCount, setMvuSchemaCount] = useState<number>(0);
  const [scriptErrors, setScriptErrors] = useState<Array<{ scriptName: string; message: string; at: string }>>([]);
  const [jumpingGreeting, setJumpingGreeting] = useState<boolean>(false);
  const [jumpGreetingInput, setJumpGreetingInput] = useState<string>('');
  const [pendingRegexImport, setPendingRegexImport] = useState<PendingRegexImport | null>(null);
  const [regexBusy, setRegexBusy] = useState(false);
  const regexBusyRef = useRef(false);
  const regexFileRequestRef = useRef(0);
  const [showPresetHelperList, setShowPresetHelperList] = useState<boolean>(false);
  const [showCardHelperList, setShowCardHelperList] = useState<boolean>(false);
  const [showEmbeddedLore, setShowEmbeddedLore] = useState<boolean>(true);
  const embeddedEditorId = useId();
  const [editingEmbeddedLore, setEditingEmbeddedLore] = useState<{ cardId: string; entryKey: string; locked: boolean } | null>(null);
  const [openExternalBookId, setOpenExternalBookId] = useState<string | null>(null);
  const [editingPromptId, setEditingPromptId] = useState<string | null>(null);
  const [editingPromptContent, setEditingPromptContent] = useState<string>('');
  const [editingPromptRole, setEditingPromptRole] = useState<'system' | 'user' | 'assistant'>('system');
  const [draftUiScale, setDraftUiScale] = useState<number | null>(null);
  const [draftFontSize, setDraftFontSize] = useState<number | null>(null);
  const [draftLineHeight, setDraftLineHeight] = useState<number | null>(null);
  const [authorsNoteDraft, setAuthorsNoteDraft] = useState<string>('');
  const [memoryPromptDraft, setMemoryPromptDraft] = useState<string>('');
  const [recentFloorsDraft, setRecentFloorsDraft] = useState<string>('10');
  const [summaryLengthDraft, setSummaryLengthDraft] = useState<string>('200');
  const [visibleFloorLimitDraft, setVisibleFloorLimitDraft] = useState<string>('10');
  const [editingSummaryTurnId, setEditingSummaryTurnId] = useState<string | null>(null);
  const [editingSummaryDraft, setEditingSummaryDraft] = useState<string>('');
  const [dismissedVersionWarning, setDismissedVersionWarning] = useState<boolean>(false);

  useEffect(() => {
    const app = new App({ name: 'TavernInAGY', version: UI_VERSION }, {}, { autoResize: false });
    appRef.current = app;
    let lastRequestedHeight: number | undefined;
    const syncHost = () => {
      if (appRef.current !== app) return;
      const caps = app.getHostCapabilities();
      setHostCanMessage(Boolean(caps?.message));
      const height = preferredPanelHeight(app.getHostContext());
      if (height === lastRequestedHeight) return;
      lastRequestedHeight = height;
      if (height !== undefined) void app.sendSizeChanged({ height }).catch(() => {
        if (lastRequestedHeight === height) lastRequestedHeight = undefined;
      });
    };

    app.ontoolresult = async (result) => {
      const sc = result?.structuredContent as
        | (BootstrapData & { delta?: false })
        | {
            delta: true;
            committedTurn?: StoryTurnItem;
            sessionState?: LiveState;
            statData?: Record<string, unknown>;
            uiTemplateStates?: Record<string, Record<string, unknown>>;
            latestOptions?: WaveOption[];
          }
        | undefined;
      if (!sc) return;

      if ('delta' in sc && sc.delta) {
        setData((prev) => {
          if (!prev) return prev;
          const nextTurns = sc.committedTurn
            ? [
                ...prev.storyTurns.filter((t) => t.turnId !== sc.committedTurn!.turnId),
                sc.committedTurn,
              ]
            : prev.storyTurns;
          return {
            ...prev,
            storyTurns: nextTurns.length > 200 ? nextTurns.slice(-200) : nextTurns,
            earlierFloorCount: prev.earlierFloorCount === undefined ? undefined : prev.earlierFloorCount + countStoryFloors(nextTurns.slice(0, -200)),
            statBeforePreview: undefined,
            sessionState: sc.sessionState ?? prev.sessionState,
            statData: sc.statData ?? prev.statBeforePreview ?? prev.statData,
            uiTemplateStates: sc.uiTemplateStates ?? prev.uiTemplateStates,
            latestOptions: sc.latestOptions ?? prev.latestOptions,
          };
        });
        setPendingSend(null);
        setStatusMsg(
          sc.committedTurn
            ? `已同步第 #${sc.committedTurn.index} 楼与最新状态`
            : '正文与 MVU 状态已同步',
        );
        return;
      }

      if ('config' in sc && sc.config) {
        // Older story_open_panel results omit display regexes as well as the transcript.
        // A launch notification may be delivered again after the full bootstrap.
        if (sc.panelPreview || (sc.activeDisplayRegexScripts === undefined && sc.storyTurns?.length === 0)) {
          setData(prev => prev ?? { ...sc, panelPreview: true });
          return;
        }
        setData((prev) => ({
          ...sc,
          activeDisplayRegexScripts: sc.activeDisplayRegexScripts ?? prev?.activeDisplayRegexScripts,
          cards: sc.cards.map((c) => {
            const old = prev?.cards.find((x) => x.id === c.id);
            return {
              ...c,
              avatarDataUrl: c.avatarDataUrl ?? (c.id === sc.config.activeCardId ? old?.avatarDataUrl : undefined),
              embeddedLorebookEntries: c.embeddedLorebookEntries ?? old?.embeddedLorebookEntries,
            };
          }),
        }));
        setPendingSend(null);
        setStatusMsg('正文与 MVU 状态已同步');
      }
    };

    app.onhostcontextchanged = syncHost;

    app
      .connect()
      .then(async () => {
        if (appRef.current !== app) return;
        syncHost();
        await callTool('story_app_bootstrap', {});
      })
      .catch((err) => {
        if (appRef.current === app) setStatusMsg(`连接失败: ${String(err)}`);
      });
    return () => {
      if (appRef.current === app) appRef.current = null;
      void app.close().catch(() => {});
    };
  }, []);

  // Sync controlled text & numeric drafts whenever persisted config updates
  useEffect(() => {
    if (!data?.config) return;
    setAuthorsNoteDraft(data.config.authorsNote ?? '');
    setMemoryPromptDraft(data.config.memoryPlugin?.customPrompt ?? '');
    setRecentFloorsDraft(String(data.config.memoryPlugin?.recentFullFloors ?? 10));
    setSummaryLengthDraft(String(data.config.memoryPlugin?.summaryLengthHint ?? 200));
    setVisibleFloorLimitDraft(String(data.config.visibleFloorLimit ?? 10));
  }, [
    data?.config.authorsNote,
    data?.config.memoryPlugin?.customPrompt,
    data?.config.memoryPlugin?.recentFullFloors,
    data?.config.memoryPlugin?.summaryLengthHint,
    data?.config.visibleFloorLimit,
  ]);

  // Reset transient editing & pagination state whenever active card or playthrough slot switches
  useEffect(() => {
    setEditingTurnId(null);
    setEditingOpening(false);
    setEditingSummaryTurnId(null);
    setJumpingGreeting(false);
    setShowSavedOpening(false);
  }, [data?.config.activeCardId, data?.activeChatSlot]);

  // Keep composerTextRef synced and bridge native `input` events dispatched by preset option widgets
  useEffect(() => {
    composerTextRef.current = composerText;
  }, [composerText]);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const onNativeInput = () => {
      composerTextRef.current = el.value;
      setComposerText(el.value);
    };
    el.addEventListener('input', onNativeInput);
    return () => el.removeEventListener('input', onNativeInput);
  }, [tab, Boolean(data)]);

  // Reset pagination when switching active card or chat slot
  useEffect(() => {
    setEditingOpening(false);
    setEditingTurnId(null);
  }, [data?.config.activeCardId, data?.activeChatSlot, data?.config.visibleFloorLimit]);

  useLayoutEffect(() => {
    historyRequest.current = null;
    setExtraFloors(0);
    setEarlierPage(null);
    setLoadingEarlier(false);
    return () => { historyRequest.current = null; };
  }, [data?.storyTurns, data?.config.activeCardId, data?.activeChatSlot, data?.config.visibleFloorLimit]);

  // Auto-scroll to bottom when new turns arrive or user sends a message
  useEffect(() => {
    if (tab === 'chat') {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [data?.storyTurns?.[data.storyTurns.length - 1]?.turnId, pendingSend, tab]);

  // Adaptive auto-poll while waiting for a reply (2.5s for first 3 min, then 5s up to 20 min)
  useEffect(() => {
    if (!pendingSend) return;
    let cancelled = false;
    const startedAt = Date.now();
    const MAX_POLL_MS = 20 * 60 * 1000;
    let timer = 0;
    let knownStoryRevision = data?.storyRevision;

    const pollOnce = async () => {
      if (cancelled) return;
      if (Date.now() - startedAt > MAX_POLL_MS) {
        setPendingSend(null);
        setStatusMsg('等待同步超时，如左侧已完成回复，请点击右上角「刷新」同步。');
        return;
      }
      const app = appRef.current;
      if (app) {
        try {
          const res = await callAppTool(app, 'story_app_bootstrap', knownStoryRevision ? { knownStoryRevision } : {});
          const sc = res?.structuredContent as BootstrapData | undefined;
          if (!cancelled && sc && sc.config) {
            knownStoryRevision = sc.storyRevision;
            const turns = sc.storyTurns ?? [];
            const latestTurn = turns[turns.length - 1];
            const latestId = latestTurn?.turnId ?? null;
            if (latestId && latestId !== pendingBaseLastTurnIdRef.current) {
              setData(sc);
              setPendingSend(null);
              setStatusMsg(`已自动同步第 #${latestTurn.index} 楼正文`);
              return;
            }
          }
        } catch {
          // ignore transient poll errors
        }
      }
      if (!cancelled) {
        const delay = Date.now() - startedAt < 180_000 ? 2500 : 5000;
        timer = window.setTimeout(pollOnce, delay);
      }
    };

    timer = window.setTimeout(pollOnce, 2500);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // Keep this wait's initial revision; a render or manual refresh must not reset its timeout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingSend]);

  // Sidebar Relay loop: refreshes relay heartbeat and receives queued external IM inbound messages
  // whenever Sidecar is offline (in 'auto' or 'relay' inbound mode).
  const imRelayActive = Boolean(
    data?.config.imBridge?.enabled &&
      data.config.imBridge.inboundEnabled &&
      (data.config.imBridge.inboundMode === 'auto' || data.config.imBridge.inboundMode === 'relay') &&
      canMessage,
  );
  const sendTextToChatRef = useRef<
    ((text: string, origin?: { source?: 'ui' | 'im'; imTarget?: ImTargetRef }) => Promise<void>) | null
  >(null);

  const imPendingRef = useRef(pendingSend);
  imPendingRef.current = pendingSend;
  useEffect(() => {
    if (!imRelayActive) return;
    let cancelled = false;
    let timer = 0;

    const pollInbox = async () => {
      if (cancelled) return;
      const app = appRef.current;
      if (app && !sendingRef.current) {
        try {
          // While a local turn is pending keep our heartbeat without taking off the queue.
          const res = await callAppTool(app, 'story_app_im_poll_inbox', { takeMessage: !imPendingRef.current });
          const sc = res?.structuredContent as
            | { message?: ImQueuedInboundMessage | null; imBridgeStatus?: ImBridgeStatusSummary }
            | undefined;
          if (!cancelled && sc) {
            if (sc.imBridgeStatus) {
              setData((prev) => (prev ? { ...prev, imBridgeStatus: sc.imBridgeStatus } : prev));
            }
            if (sc.message && !imPendingRef.current && !sendingRef.current && sendTextToChatRef.current) {
              setStatusMsg(`收到外部 IM 指令（${sc.message.provider}），正在触发演绎...`);
              void sendTextToChatRef.current(sc.message.text, {
                source: 'im',
                imTarget: {
                  provider: sc.message.provider,
                  chatId: sc.message.chatId,
                  receiveIdType: sc.message.receiveIdType,
                  replyToMessageId: sc.message.messageId,
                },
              });
            }
          }
        } catch {
          // ignore transient poll errors
        }
      }
      if (!cancelled) {
        timer = window.setTimeout(pollInbox, imPendingRef.current ? 5000 : 2500);
      }
    };

    timer = window.setTimeout(pollInbox, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [imRelayActive]);

  async function callTool(
    name: string, args: Record<string, unknown>, options?: { throwOnError?: boolean },
  ): Promise<BootstrapData | undefined> {
    const app = appRef.current;
    if (!app) {
      if (options?.throwOnError) throw new Error('酒馆面板尚未连接');
      return undefined;
    }
    const caps = app.getHostCapabilities();
    if (caps) {
      setHostCanMessage(Boolean(caps.message));
    }
    try {
      const res = await callAppTool(app, name, args);
      if (res?.isError) {
        const errText =
          (res.content ?? [])
            .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
            .filter(Boolean)
            .join(' ') || '未知工具错误';
        if (options?.throwOnError) throw new Error(errText);
        setStatusMsg(`操作失败: ${errText}`);
        return undefined;
      }
      const sc = res?.structuredContent as BootstrapData | undefined;
      if (sc && sc.config) {
        if (name === 'story_app_bootstrap' || name === 'story_app_replace_worldbook' || name === 'story_app_save_worldinfo' || name.includes('lorebook') || name.startsWith('story_app_import_') || name.startsWith('story_app_delete_')) {
          worldbookCacheRef.current.clear();
        }
        setData(sc);
        if (name === 'story_app_bootstrap') {
          setCardAvatarRefresh((rev) => rev + 1);
          setStatusMsg((prev) => (prev === '正在连接 TavernInAGY 本地引擎...' ? '正文与 MVU 状态已同步' : prev));
        }
        if (sc.addedResourceOrigins?.length) {
          const added = sc.addedResourceOrigins;
          setNewOrigins(previous => [...new Set([...previous, ...added])]);
        }
        const latestId = sc.storyTurns?.[sc.storyTurns.length - 1]?.turnId ?? null;
        if (
          name === 'story_app_bootstrap' ||
          name === 'story_app_rollback_turn' ||
          (latestId && latestId !== pendingBaseLastTurnIdRef.current)
        ) {
          setPendingSend(null);
        }
      }
      return sc;
    } catch (err) {
      if (options?.throwOnError) throw err;
      setStatusMsg(`操作失败: ${String(err)}`);
      return undefined;
    }
  }

  async function handleSelectDirectorSubagent(raw: string): Promise<void> {
    const currentType: 'self' | 'story-writer' | 'story-writer-enhanced' =
      data?.config.directorSubagentType === 'self'
        ? 'self'
        : data?.config.directorSubagentType === 'story-writer-enhanced'
          ? 'story-writer-enhanced'
          : 'story-writer';
    const nextType: 'self' | 'story-writer' | 'story-writer-enhanced' =
      raw === 'self'
        ? 'self'
        : raw === 'story-writer-enhanced'
          ? 'story-writer-enhanced'
          : 'story-writer';
    if (nextType === currentType || subagentSwitching || enhancedConfirmBusy || Boolean(pendingSend)) {
      return;
    }
    if (
      nextType === 'story-writer-enhanced' &&
      !data?.config.enhancedSubagentAcknowledged
    ) {
      setEnhancedConfirmOpen(true);
      return;
    }
    setSubagentSwitching(true);
    try {
      const ok = await callTool('story_app_update_config', {
        directorSubagentType: nextType,
      });
      setStatusMsg(
        ok
          ? nextType === 'self'
            ? '已切换为内置 self 子智能体'
            : nextType === 'story-writer-enhanced'
              ? '已切换为加强版子智能体（内置破甲词 · 同步联动写作与分析子体）'
              : '已切换为插件 story-writer 纯净子智能体（默认）'
          : '切换写作子智能体类型失败，请查看下方错误提示',
      );
    } finally {
      setSubagentSwitching(false);
    }
  }

  async function stageUploadText(
    text: string,
    label: string,
  ): Promise<{ jsonText?: string; uploadId?: string } | null> {
    const CHUNK_SIZE = 384 * 1024;
    if (text.length <= CHUNK_SIZE) {
      return { jsonText: text };
    }
    const app = appRef.current;
    if (!app) return null;
    const uploadId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const totalChunks = Math.ceil(text.length / CHUNK_SIZE);
    for (let i = 0; i < totalChunks; i += 1) {
      setStatusMsg(`正在分片上传${label} (${i + 1}/${totalChunks})...`);
      const slice = text.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      try {
        const res = await callAppTool(app, 'story_app_upload_chunk', {
          uploadId,
          chunkIndex: i,
          totalChunks,
          data: slice,
        });
        if (res?.isError) {
          const errText =
            (res.content ?? [])
              .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
              .filter(Boolean)
              .join(' ') || '分片上传失败';
          setStatusMsg(`上传失败: ${errText}`);
          return null;
        }
      } catch (err) {
        setStatusMsg(`分片上传失败 (${i + 1}/${totalChunks}): ${String(err)}`);
        return null;
      }
    }
    return { uploadId };
  }

  async function sendTextToChat(
    rawText: string,
    origin?: { source?: 'ui' | 'im'; imTarget?: ImTargetRef },
  ) {
    const text = rawText.trim();
    if (!text || sendingRef.current || pendingSend) return;
    const app = appRef.current;
    if (!app || !canMessage) {
      setStatusMsg('左侧尚未建立对话：请先在左侧发送第一句，再重开或刷新此面板以启用直聊。');
      return;
    }
    sendingRef.current = true;
    const useDirector = Boolean(data?.config.directorMode);
    const useStateless = !useDirector && Boolean(data?.config.statelessPerTurn);
    composerTextRef.current = '';
    setComposerText('');
    if (composerRef.current) {
      composerRef.current.value = '';
    }
    const currentTurns = data?.storyTurns ?? [];
    pendingBaseLastTurnIdRef.current = currentTurns[currentTurns.length - 1]?.turnId ?? null;
    pendingUserTextRef.current = text;
    let submissionId: string | null = null;
    setPendingSend(text);
    try {
      if (useDirector) {
        // getRandomValues also works in restricted/non-secure iframe contexts where randomUUID is absent.
        const bytes = window.crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const id = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
        submissionId = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
      }
      submissionIdRef.current = submissionId;
      let injectedPrompts: ScriptInjectedPrompt[] = [];
      if (frontend && frontend.helperScripts.length > 0 && runtimeReady && runtimeRef.current) {
        setStatusMsg('正在运行卡片战前脚本与副模型解析...');
        try {
          injectedPrompts = await runtimeRef.current.prepareGeneration(text, 'normal');
        } catch {
          injectedPrompts = [];
        }
      }
      setStatusMsg(
        useDirector
          ? data?.config.directorSubagentType === 'story-writer-enhanced'
            ? '已交由导演派发全新加强版子智能体落笔（写完自动销毁并同步）...'
            : data?.config.directorSubagentType === 'self'
              ? '已交由导演派发内置 self 子智能体落笔（写完自动销毁并同步）...'
              : '已交由导演派发全新 story-writer 子智能体落笔（写完自动销毁并同步）...'
          : '已发送，等待角色落笔回应（完成后将自动同步）...',
      );
      let outboundText = text;
      if (submissionId) {
        const stageRes = await callAppTool(app, 'story_app_stage_director_input', {
          text,
          submissionId,
          source: origin?.source ?? 'ui',
          ...(origin?.imTarget ? { imTarget: origin.imTarget } : {}),
          injectedPrompts,
        });
        if (stageRes?.isError || !stageRes?.structuredContent) throw new Error('未能准备这轮输入');
        outboundText = `第 #${currentTurns.length + 1} 楼 · 开始演绎 [${submissionId}]`;
      } else if (injectedPrompts.length > 0 || origin?.source === 'im') {
        try {
          await callAppTool(app, 'story_app_stage_director_input', {
            promptsOnly: origin?.source !== 'im',
            ...(origin?.source === 'im' ? { text, source:'im', imTarget: origin.imTarget } : {}),
            injectedPrompts,
          });
        } catch {
          // Preserve the native non-director path even if helper prompt staging fails.
        }
      }
      const payload = useStateless
        ? ({
            role: 'user',
            content: [{ type: 'text', text: outboundText }],
            _meta: { 'com.google.antigravity/message': { target: 'new' } },
          } as Parameters<App['sendMessage']>[0])
        : {
            role: 'user' as const,
            content: [{ type: 'text' as const, text: outboundText }],
          };
      const delivery = await app.sendMessage(payload);
      if (delivery.isError) throw new Error('宿主未接收消息，原指令已放回输入框');
    } catch (err) {
      if (submissionId) await callAppTool(app, 'story_app_cancel_submission', { submissionId }).catch(() => {});
      if (submissionIdRef.current === submissionId) submissionIdRef.current = null;
      setPendingSend(null);
      composerTextRef.current = text;
      setComposerText(text);
      setStatusMsg(`发送失败: ${String(err)}`);
      emitHostEvent(ST_EVENT_TYPES.GENERATION_STOPPED, []);
    } finally {
      pendingUserTextRef.current = null;
      sendingRef.current = false;
    }
  }
  sendTextToChatRef.current = sendTextToChat;

  async function restorePendingInput() {
    const app = appRef.current;
    const submissionId = submissionIdRef.current;
    if (!pendingSend || sendingRef.current) return;
    if (!submissionId) {
      // Ordinary host chat doesn't provide a submission handle. This clears UI waiting only.
      setPendingSend(null);
      setStatusMsg('已结束侧栏等待，未取消左侧生成；如果要重发，请先在左侧停止原回复。');
      return;
    }
    if (!app) return;
    sendingRef.current = true;
    try {
      const result = await callAppTool(app, 'story_app_cancel_submission', { submissionId });
      if (result?.isError || !result?.structuredContent) throw new Error('取消未确认');
      if (submissionIdRef.current !== submissionId) return;
      submissionIdRef.current = null;
      setPendingSend(null);
      if (result.structuredContent.canceled && !composerTextRef.current.trim()) {
        composerTextRef.current = pendingSend;
        setComposerText(pendingSend);
      }
      setStatusMsg(result.structuredContent.canceled ? '已撤销本轮落盘资格，可编辑后重发。' : '这轮已结束或不再有效。');
      emitHostEvent(ST_EVENT_TYPES.GENERATION_STOPPED, []);
    } catch {
      setStatusMsg('暂时无法取消这轮，请稍后重试。');
    } finally {
      sendingRef.current = false;
    }
  }

  async function prepareReplay(turn: StoryTurnItem | undefined) {
    if (!turn || !canMessage || rollingBack || pendingSend || sendingRef.current) return;
    setRollingBack(true);
    try {
      const ok = await callTool('story_app_rollback_turn', { turnId: turn.turnId, inclusive: false });
      if (!ok) return;
      const prompt = turn.userMessage ?? '';
      composerTextRef.current = prompt;
      setComposerText(prompt);
      composerRef.current?.focus();
      setStatusMsg(prompt.trim()
        ? `已撤回第 #${turn.index} 楼并将原指令填回输入框，按 Enter 即可重发`
        : `已撤回第 #${turn.index} 楼，请输入新指令`);
    } finally {
      setRollingBack(false);
    }
  }

  async function handleCardUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg(`正在解析角色卡 ${file.name}...`);
    try {
      const isPng = file.name.toLowerCase().endsWith('.png');
      let jsonText: string;
      let avatarDataUrl: string | undefined;
      if (isPng) {
        const unpacked = await unpackCharacterCardPng(file);
        jsonText = unpacked.jsonText;
        avatarDataUrl = unpacked.avatarDataUrl;
      } else {
        jsonText = await file.text();
        JSON.parse(jsonText);
      }
      const staged = await stageUploadText(jsonText, `角色卡 ${file.name}`);
      if (!staged) return;
      setStatusMsg(`正在保存角色卡 ${file.name}...`);
      const ok = await callTool('story_app_import_card', {
        filename: file.name,
        ...staged,
        avatarDataUrl,
        isPng: false,
        setActive: true,
      });
      if (ok) {
        setCardLibraryEpoch((rev) => rev + 1);
        setStatusMsg(`已导入并启用角色卡: ${file.name}`);
      }
    } catch (err) {
      setStatusMsg(`导入角色卡失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  }

  async function handlePresetUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.currentTarget.files?.[0];
    if (!file) return;
    e.currentTarget.value = '';
    const targetId = activePreset?.id;
    const request = ++regexFileRequestRef.current;
    setStatusMsg(`正在解析社区预设 ${file.name}...`);
    try {
      const jsonText = await file.text();
      if (request !== regexFileRequestRef.current) return;
      const raw: unknown = JSON.parse(jsonText);
      if (isRegexImportJson(raw)) {
        stageRegexImport({ scope: 'preset', targetId }, file.name, jsonText, raw);
        return;
      }
      const staged = await stageUploadText(jsonText, `预设 ${file.name}`);
      if (!staged) return;
      const ok = await callTool('story_app_import_preset', {
        filename: file.name,
        ...staged,
        setActive: true,
      });
      if (ok) {
        setStatusMsg(`已导入并启用预设: ${file.name}`);
      }
    } catch (err) {
      if (request === regexFileRequestRef.current) {
        setStatusMsg(`导入预设失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async function importGlobalHelpers(file: File) {
    let saved = false;
    await runScriptMutation(async () => {
      try {
        const text = prepareGlobalHelperImport(await file.text(), file.name);
        const staged = await stageUploadText(text, '全局助手');
        if (!staged) return;
        const result = await callTool('story_app_import_helper_script', { filename: file.name, mode: 'append', ...staged });
        if (result?.config) {
          saved = true;
          setStatusMsg('全局助手已导入，请手动启用可信脚本。');
        }
      } catch (err) {
        setStatusMsg(`导入助手脚本失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    return saved;
  }

  function stageRegexImport(target: RegexTarget, fileName: string, jsonText: string, raw: unknown) {
    const count = parseRegexImportJson(raw).length;
    setPendingRegexImport({ ...target, fileName, jsonText, count });
    setStatusMsg(target.scope === 'preset' && !target.targetId
      ? '已识别正则 JSON。请先激活要导入的预设。'
      : '已识别正则 JSON。请选择追加合并或覆盖替换。');
  }

  async function handleRegexFile(target: RegexTarget, file: File) {
    const request = ++regexFileRequestRef.current;
    try {
      const jsonText = await file.text();
      if (request !== regexFileRequestRef.current) return;
      stageRegexImport(target, file.name, jsonText, JSON.parse(jsonText));
    } catch (error) {
      if (request === regexFileRequestRef.current) {
        setStatusMsg(`读取正则失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async function runScriptMutation(operation: () => Promise<void>) {
    if (regexBusyRef.current) return;
    regexBusyRef.current = true;
    setRegexBusy(true);
    try {
      await operation();
    } finally {
      regexBusyRef.current = false;
      setRegexBusy(false);
    }
  }

  async function loadRegexRule(target: RegexTarget, index: number, revision: string): Promise<RegexScript> {
    const app = appRef.current;
    if (!app) throw new Error('酒馆面板尚未连接');
    let offset = 0;
    const parts: string[] = [];
    for (;;) {
      const result = await callAppTool(app, 'story_app_get_regex', { ...target, revision, index, offset });
      if (result.isError) {
        throw new Error(result.content?.flatMap(item => item.type === 'text' ? [item.text] : []).join(' ') || '读取正则失败');
      }
      const page = result.structuredContent as { chunk?: string; next?: number | null } | undefined;
      if (!page || typeof page.chunk !== 'string' || !page.chunk.length) throw new Error('正则内容读取不完整');
      parts.push(page.chunk);
      if (page.next === null) break;
      if (page.next !== offset + page.chunk.length) throw new Error('正则分页位置无效');
      offset = page.next;
    }
    return JSON.parse(parts.join('')) as RegexScript;
  }

  function renderRegexManager(
    title: string, target: RegexTarget, revision: string | undefined, rules: RegexSummary[] = [],
  ) {
    const pending = pendingRegexImport?.scope === target.scope &&
      (pendingRegexImport.targetId === target.targetId ||
        (target.scope === 'preset' && pendingRegexImport.targetId === undefined))
      ? pendingRegexImport : undefined;
    return (
      <RegexManager
        key={`${target.scope}:${target.targetId ?? ''}`}
        title={title}
        rules={rules}
        revision={revision}
        disabled={regexBusy || !revision}
        pendingImport={pending}
        loadRule={(index, loadedRevision) => loadRegexRule(target, index, loadedRevision)}
        saveRule={async (index, loadedRevision, patch) => {
          if (regexBusyRef.current) throw new Error('另一项正则操作正在执行，请稍后重试');
          await runScriptMutation(async () => {
            const staged = await stageUploadText(JSON.stringify(patch), '正则修改');
            if (!staged) throw new Error('正则修改上传未完成');
            const result = await callTool('story_app_edit_regex', {
              ...target, revision: loadedRevision, index, ...staged,
            }, { throwOnError: true });
            if (!result?.config) throw new Error('未收到正则保存确认，请刷新列表后重试');
            setStatusMsg('正则脚本已保存。');
          });
        }}
        onPickFile={file => handleRegexFile(target, file)}
        onCancelImport={() => setPendingRegexImport(null)}
        onImport={(mode: RegexImportMode) => {
          if (!pending || !revision) return;
          void runScriptMutation(async () => {
            const staged = await stageUploadText(pending.jsonText, `正则 ${pending.fileName}`);
            if (!staged) return;
            setStatusMsg(`正在导入正则 ${pending.fileName}...`);
            const ok = await callTool('story_app_import_regex', { ...target, revision, mode, ...staged });
            if (!ok) return;
            setPendingRegexImport(current => current === pending ? null : current);
            setStatusMsg(`已${mode === 'replace' ? '覆盖导入' : '追加导入'} ${pending.count} 条正则到${title}。`);
          });
        }}
        onManage={(mutation: RegexMutation) => {
          if (!revision) return;
          void runScriptMutation(async () => {
            const ok = await callTool('story_app_manage_regex', { ...target, revision, ...mutation });
            if (!ok) return;
            const action = mutation.action === 'clear' ? '清空'
              : mutation.action === 'delete' ? '删除' : mutation.disabled ? '停用' : '启用';
            setStatusMsg(`已${action}${title}${mutation.action === 'clear' ? '' : '中的一条规则'}。`);
          });
        }}
      />
    );
  }

  async function handleLorebookUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg(`正在导入世界书 ${file.name}...`);
    try {
      const jsonText = await file.text();
      JSON.parse(jsonText);
      const staged = await stageUploadText(jsonText, `世界书 ${file.name}`);
      if (!staged) return;
      const ok = await callTool('story_app_import_lorebook', {
        filename: file.name,
        ...staged,
        activate: true,
      });
      if (ok) {
        setStatusMsg(`已导入世界书: ${file.name}`);
      }
    } catch (err) {
      setStatusMsg(`导入世界书失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  }

  async function handleImportChatHistory(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setStatusMsg(`正在解析并上传聊天记录 ${file.name}...`);
      const text = await file.text();
      const staged = await stageUploadText(text, `聊天记录 ${file.name}`);
      if (!staged) return;
      const ok = await callTool('story_app_import_chat_history', {
        filename: file.name,
        ...staged,
      });
      if (ok) {
        setStatusMsg(`已导入聊天记录: ${file.name}（共 ${ok.storyTurns?.length ?? 0} 轮）`);
      }
    } catch (err) {
      setStatusMsg(`导入聊天记录失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  }

  async function handleForkBranch() {
    await callTool('story_app_prepare_fork', {});
    const app = appRef.current;
    if (app && canMessage) {
      try {
        await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: '请从当前分支点无缝续写下一轮剧情。' }],
          _meta: { 'com.google.antigravity/message': { target: 'new' } },
        } as Parameters<App['sendMessage']>[0]);
        setStatusMsg('已拉起全新分支会话，新窗口将自动接力修剪后的楼层！');
        return;
      } catch {
        // Fallback to manual new chat
      }
    }
    setStatusMsg('分支状态已就绪！请新建对话，系统将自动接力修剪后的楼层。');
  }

  const activeCard = useMemo(() => {
    if (!data?.config.activeCardId) return null;
    return data.cards.find((c) => c.id === data.config.activeCardId) ?? null;
  }, [data]);
  const activeEmbeddedEdit = editingEmbeddedLore?.cardId === activeCard?.id ? editingEmbeddedLore : null;

  const activePreset = useMemo(() => {
    if (!data?.config.activePresetId) return null;
    return data.presets.find((p) => p.id === data.config.activePresetId) ?? null;
  }, [data]);
  completionSettingsRef.current = activePreset?.samplingMeta ?? {};

  // Include backend content hashes so equal-length edits invalidate the stage.
  // Disabled global imports should not restart existing card or preset scripts.
  const enabledHelperSig = useMemo(() => JSON.stringify([
    activeCard?.id, activePreset?.id, activeCard?.helperScripts, activePreset?.helperScripts,
    data?.globalHelperScripts?.filter(script => script.enabled),
  ]), [activeCard, activePreset, data?.globalHelperScripts]);
  const needsFrontend = !data?.panelPreview && Boolean(
    activeCard?.hasHelperScripts || activeCard?.hasFrontendHtml ||
    activePreset?.helperScripts?.some(s => s.enabled) || data?.globalHelperScripts?.some(s => s.enabled)
  );
  const frontend = needsFrontend && cardFrontend?.signature === enabledHelperSig &&
    cardFrontend.payload.cardId === (activeCard?.id ?? '') &&
    (!('presetId' in cardFrontend.payload) || (cardFrontend.payload.presetId ?? null) === (activePreset?.id ?? null))
    ? cardFrontend.payload : null;
  const cardKey = data?.config.activeCardId ?? '';
  const slotKey = data?.activeChatSlot ?? 'default';
  const savedSnapshots = useMemo(() => new Map<string, Record<string, unknown> | null>(), [cardKey, slotKey]);
  // A new turn can notify scripts before the saved snapshots arrive. Keep the last two
  // observed assistant states available until their persisted versions have been read.
  const recentSnapshots = useMemo(() => new Map<string, Record<string, unknown>>(), [cardKey, slotKey]);
  const newestTurnId = data?.storyTurns?.at(-1)?.turnId;
  useLayoutEffect(() => {
    if (!newestTurnId || !data?.statData) return;
    recentSnapshots.delete(newestTurnId);
    recentSnapshots.set(newestTurnId, data.statData);
    if (recentSnapshots.size > 2) recentSnapshots.delete(recentSnapshots.keys().next().value!);
  }, [newestTurnId, data?.statData, recentSnapshots]);
  const [hydratedSnapshots, setHydratedSnapshots] = useState<typeof savedSnapshots | null>(null);
  const historicalIds = JSON.stringify((data?.storyTurns ?? []).slice(0, -1).map(turn => turn.turnId));
  const needsScriptHistory = Boolean(frontend?.helperScripts.length);
  useEffect(() => {
    if (!needsScriptHistory || !appRef.current) return;
    const app = appRef.current;
    const ids: string[] = JSON.parse(historicalIds);
    const currentIds = new Set(ids);
    for (const id of savedSnapshots.keys()) if (!currentIds.has(id)) savedSnapshots.delete(id);
    const missing = ids.filter(id => !savedSnapshots.has(id));
    let cancelled = false;
    async function preload() {
      for (let start = 0; start < missing.length && !cancelled;) {
        const turnIds = missing.slice(start, start + 16);
        const result = await callAppTool(app, 'story_app_get_turn_stat_data', { cardId: cardKey, chatSlot: slotKey, turnIds });
        const snapshots = result.structuredContent?.snapshots as Record<string, Record<string, unknown> | null> | undefined;
        if (result.isError || !snapshots) throw new Error('读取历史楼层变量失败');
        const received = turnIds.filter(id => Object.hasOwn(snapshots, id));
        if (!received.length) throw new Error('历史楼层变量响应缺失');
        if (!cancelled) for (const id of received) {
          if (!savedSnapshots.has(id)) savedSnapshots.set(id, snapshots[id]);
        }
        start += received.length;
      }
    }
    void preload().catch(() => {
      if (!cancelled) setStatusMsg('部分历史楼层变量未能读取');
    }).finally(() => {
      if (!cancelled) setHydratedSnapshots(savedSnapshots);
    });
    return () => { cancelled = true; };
  }, [cardKey, slotKey, historicalIds, needsScriptHistory, savedSnapshots, runtimeRevision]);
  const floorCharacter = activeCard?.charData ?? frontend?.charData;
  const floorAvatar = activeCard?.avatar ?? frontend?.charData?.avatar;
  const floorExtensions = frontend?.customExtensions;
  // Bootstrap polling returns fresh objects for unchanged character data. Preserve the
  // frame when only object identity changes, including for cards without helper scripts.
  const floorCardContext = useMemo(() => ({
    cardId: cardKey,
    chatSlot: slotKey,
    charData: floorCharacter && { ...floorCharacter, avatar: floorAvatar },
    customExtensions: floorExtensions,
  }), [cardKey, slotKey, floorExtensions, floorCharacter?.name, floorAvatar,
    floorCharacter?.description, floorCharacter?.personality, floorCharacter?.scenario,
    floorCharacter?.first_mes, JSON.stringify(floorCharacter?.tags)]);
  const loadFloorSnapshot = useCallback(async (turnId: string) => {
    if (savedSnapshots.has(turnId)) return savedSnapshots.get(turnId) ?? null;
    const result = appRef.current
      ? await callAppTool(appRef.current, 'story_app_get_turn_stat_data', { cardId: cardKey, chatSlot: slotKey, turnId })
      : undefined;
    const snapshot = result?.structuredContent as { found: boolean; statData?: Record<string, unknown> } | undefined;
    if (result?.isError || !snapshot) throw new Error('读取楼层变量失败');
    const value = snapshot.found ? snapshot.statData ?? {} : null;
    if (!savedSnapshots.has(turnId)) savedSnapshots.set(turnId, value);
    return savedSnapshots.get(turnId) ?? null;
  }, [cardKey, slotKey, savedSnapshots]);
  const revisions = useMemo(() => new Map<string, string>(), [cardKey, slotKey]);
  const opening = activeCard?.allGreetings?.[activeCard.activeGreetingIndex ?? 0] ?? activeCard?.firstMessage;
  const chatBuffer = useMemo(() => [] as Array<{ name: string; is_user: boolean; is_system: boolean; mes: string; message: string }>, [cardKey, slotKey]);
  const chatView = useMemo(() => buildChatRows({
    opening,
    characterName: activeCard?.name || 'Character',
    userName: data?.config.legacyUserName || data?.config.userName || 'User',
    activeGreetingIndex: activeCard?.activeGreetingIndex ?? 0,
    greetings: activeCard?.allGreetings?.length ? activeCard.allGreetings : [opening ?? ''],
    turns: data?.storyTurns ?? [],
    statData: data?.statData,
    savedSnapshots,
    recentSnapshots,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [opening, activeCard?.name, activeCard?.activeGreetingIndex, activeCard?.allGreetings,
    data?.config.legacyUserName, data?.config.userName, data?.storyTurns, data?.statData, savedSnapshots, recentSnapshots]);
  const storedChat = chatView.rows as unknown as Array<{ name: string; is_user: boolean; is_system: boolean; mes: string; message: string }>;
  const chatViewRef = useRef(chatView);
  chatViewRef.current = chatView;
  function readWorldbookCached(name: string, format: 'native' | 'helper') {
    const app = appRef.current;
    if (!app) return Promise.reject(new Error('酒馆面板尚未连接'));
    const cacheKey = `${cardKey}\0${format}\0${name}`;
    const existing = worldbookCacheRef.current.get(cacheKey);
    if (existing) {
      return existing as Promise<Awaited<ReturnType<typeof readWorldbook>>>;
    }
    const pending = readWorldbook(app, { bookName: name, cardId: cardKey }, format).then(
      (result) => {
        if (!result) worldbookCacheRef.current.delete(cacheKey);
        return result;
      },
      (err) => {
        worldbookCacheRef.current.delete(cacheKey);
        throw err;
      },
    );
    worldbookCacheRef.current.set(cacheKey, pending);
    return pending;
  }
  function invalidateWorldbookCache(name?: string) {
    if (!name) {
      worldbookCacheRef.current.clear();
      return;
    }
    worldbookCacheRef.current.delete(`${cardKey}\0native\0${name}`);
    worldbookCacheRef.current.delete(`${cardKey}\0helper\0${name}`);
  }
  async function loadWorldInfo(name: string) {
    const result = await readWorldbookCached(name, 'native');
    if (!result) return null;
    revisions.set(name, result.revision);
    return result.value as NativeWorldInfo;
  }
  async function persistWorldbook(target: WorldbookTarget, name: string, document: NativeWorldInfo, revision: string) {
    const app = appRef.current;
    if (!app) throw new Error('酒馆面板尚未连接');
    const payload = await stageUploadText(JSON.stringify(document), '世界书 ' + name);
    if (!payload) throw new Error('世界书上传未完成');
    const result = await callAppTool(app, 'story_app_save_worldinfo', { ...target, revision, ...payload });
    const receipt = result.structuredContent as { saved?: boolean; revision?: string } | undefined;
    if (result.isError || !receipt?.saved || !receipt.revision) throw new Error(result.content?.flatMap(x => x.type === 'text' ? [x.text] : []).join(' ') || '世界书保存失败');
    return receipt.revision;
  }
  async function saveWorldInfo(name: string, document: NativeWorldInfo, _immediately = false) {
    if (!revisions.has(name)) await loadWorldInfo(name);
    const revision = revisions.get(name);
    if (!revision) throw new Error('找不到要保存的世界书');
    const savedRevision = await persistWorldbook({ bookName: name, cardId: cardKey }, name, document, revision);
    revisions.set(name, savedRevision);
    invalidateWorldbookCache(name);
    await reloadWorldInfoEditor(name);
  }
  async function loadEditableWorldbook(target: WorldbookTarget) {
    const app = appRef.current;
    if (!app) throw new Error('酒馆面板尚未连接');
    const result = await readWorldbook(app, target, 'native');
    if (!result || Array.isArray(result.value)) throw new Error('找不到这本世界书');
    return { document: result.value, revision: result.revision };
  }
  async function saveExternalWorldbook(book: LorebookSummary, document: NativeWorldInfo, revision: string) {
    const savedRevision = await persistWorldbook({ bookId: book.id }, book.name, document, revision);
    invalidateWorldbookCache();
    const entries = Object.values(document.entries);
    setData(current => current && {
      ...current,
      lorebooks: current.lorebooks.map(item => item.id === book.id ? {
        ...item, entryCount: entries.length,
        constantCount: entries.filter(entry => entry.constant === true && entry.disable !== true).length,
      } : item),
    });
    return savedRevision;
  }
  async function saveEmbeddedWorldbookEntry(card: CardSummary, entryKey: string, document: NativeWorldInfo, revision: string) {
    const edited = document.entries[entryKey];
    if (!edited) throw new Error('找不到要保存的词条');
    const savedRevision = await persistWorldbook({ embeddedCardId: card.id, entryKey }, card.embeddedLorebookName || card.name, document, revision);
    invalidateWorldbookCache();
    setData(current => current && {
      ...current,
      cards: current.cards.map(item => item.id === card.id && item.embeddedLorebookEntries ? {
        ...item,
        embeddedLorebookEntries: item.embeddedLorebookEntries.map(entry => (entry.entryKey ?? entry.uid) === entryKey ? {
          ...entry,
          comment: typeof edited.comment === 'string' ? edited.comment : entry.comment,
          keys: Array.isArray(edited.key) ? edited.key.filter(value => typeof value === 'string') : entry.keys,
          constant: typeof edited.constant === 'boolean' ? edited.constant : entry.constant,
          enabled: typeof edited.disable === 'boolean' ? !edited.disable : entry.enabled,
        } : entry),
      } : item),
    });
    return savedRevision;
  }
  async function reloadWorldInfoEditor(name: string) {
    const fresh = await handleGetWorldbook(name);
    if (!fresh.found) throw new Error('刷新世界书失败');
    setData(current => current && current.config.activeCardId === cardKey ? {
      ...current,
      cards: current.cards.map(card => card.id === cardKey && [card.embeddedLorebookName, card.charWorldbookName].includes(name)
        ? { ...card, embeddedLorebookCount: fresh.entries.length, embeddedLorebookEntries: fresh.entries.map(entry => ({
          entryKey: entry.entryKey, uid: String(entry.uid), comment: entry.comment ?? entry.name ?? '', keys: entry.keys ?? [],
          constant: entry.constant ?? false, enabled: entry.enabled ?? !entry.disable, order: entry.order ?? 100,
        })) } : card),
      lorebooks: current.lorebooks.map(book => book.id === name || book.name === name ? { ...book, entryCount: fresh.entries.length } : book),
    } : current);
    await eventSource.emit(ST_EVENT_TYPES.WORLDINFO_UPDATED, name, fresh.entries);
  }
  const extensionSettings = useMemo(() => ({ regexBinding: {}, variables: { global: {} } }), [enabledHelperSig]);
  const rowExtras = useMemo(() => new Map<string | object, Record<string, unknown>>(), [cardKey, slotKey]);
  const readContext = () => {
    const chatId = data?.activeChatSlot || 'default';
    const name1 = data?.config.userName || 'User';
    const name2 = activeCard?.name || 'Character';
    const charData = {
      name: name2, description: activeCard?.description, personality: activeCard?.personality,
      scenario: activeCard?.scenario, first_mes: activeCard?.firstMessage, tags: activeCard?.tags,
      ...frontend?.charData,
      extensions: {
        ...frontend?.customExtensions,
        world: frontend?.customExtensions.world || activeCard?.charWorldbookName || frontend?.charWorldbookName || activeCard?.embeddedLorebookName || '',
      },
    };
    const draft = pendingUserTextRef.current;
    // ST keeps the chat array identity until the user switches character or slot.
    if (chatBuffer[0] !== storedChat[0] || chatBuffer.length !== storedChat.length + (draft ? 1 : 0) ||
        (draft && chatBuffer.at(-1)?.mes !== draft)) {
      chatBuffer.splice(0, chatBuffer.length, ...storedChat);
      if (draft) chatBuffer.push({ name: name1, is_user: true, is_system: false, mes: draft, message: draft });
    }
    return {
      name1, name2, chatId, getCurrentChatId: () => chatId, characterId: activeCard ? 0 : undefined, groupId: null,
      characters: activeCard ? [{ ...charData, avatar: frontend?.charData?.avatar || activeCard.avatar || name2 + '.png', data: charData }] : [],
      chat: chatBuffer, loadWorldInfo, saveWorldInfo, reloadWorldInfoEditor,
      rowTarget: (row: typeof chatBuffer[number]) => chatView.targets[chatBuffer.indexOf(row)],
      rowExtras, extensionSettings, saveSettingsDebounced: () => {}, onlineStatus: 'connected',
      chatCompletionSettings: activePreset?.samplingMeta ?? {},
      // The AGY model's tokenizer is not exposed here. UTF-8 bytes give card budget checks a conservative estimate.
      getTokenCountAsync: async (value: string) => new TextEncoder().encode(String(value)).length,
      chatMetadata: { variables: scopedVarsRef.current.chat ?? {} },
      replaceChatVariables: (value: Record<string, unknown>, scope: { cardId?: string; chatSlot: string }) => {
        if (scope.cardId !== cardKey || scope.chatSlot !== slotKey) throw new Error('聊天存档已切换');
        const nextData = value && typeof value === 'object' && !Array.isArray(value) ? structuredClone(value) : {};
        scopedVarsRef.current.chat = nextData;
        window.postMessage({ type: 'tavern:updateScopedVars', widgetId: '', scope: 'chat', data: nextData }, '*');
      },
      eventSource, eventTypes: ST_EVENT_TYPES, getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
      ToolManager: toolRegistry.ToolManager,
      registerFunctionTool: toolRegistry.registerFunctionTool,
      unregisterFunctionTool: toolRegistry.unregisterFunctionTool,
      canPerformToolCalls: toolRegistry.canPerformToolCalls,
    };
  };
  const contextReader = useRef(readContext);
  useLayoutEffect(() => { contextReader.current = readContext; });
  useLayoutEffect(() => {
    const host = window as Window & { SillyTavern?: { getContext: () => unknown } };
    const previous = host.SillyTavern;
    const originalFetch = window.fetch;
    const api = { getContext: () => contextReader.current() };
    for (const key of [
      'extensionSettings', 'saveSettingsDebounced', 'name1', 'name2', 'chatId', 'characterId', 'groupId',
      'onlineStatus', 'getCurrentChatId', 'characters', 'chat', 'chatMetadata', 'chatCompletionSettings',
      'eventSource', 'eventTypes', 'getRequestHeaders', 'ToolManager', 'registerFunctionTool',
      'unregisterFunctionTool', 'canPerformToolCalls',
    ] as const) Object.defineProperty(api, key, { get: () => contextReader.current()[key] });
    host.SillyTavern = api;
    const worldFetch = createWorldInfoFetch(originalFetch.bind(window), name => contextReader.current().loadWorldInfo(name), document.baseURI);
    window.fetch = createChatApiFetch(worldFetch, handleApiProxy, document.baseURI);
    const uninstallExportBridge = installWindowExportBridge(window, handleExportFile);
    return () => {
      uninstallExportBridge();
      if (previous) host.SillyTavern = previous; else delete host.SillyTavern;
      window.fetch = originalFetch;
    };
  }, [handleApiProxy, handleExportFile]);

  const cardRegexRevision = activeCard?.regexRevision;

  useEffect(() => {
    setCardFrontend(null);
    setMvuSchemaCount(0);
    setScriptErrors([]);
    toolRegistry.clear();
  }, [enabledHelperSig, toolRegistry]);
  useEffect(() => {
    return () => {
      toolRegistry.clear();
    };
  }, [enabledHelperSig, runtimeRevision, toolRegistry]);
  useEffect(() => {
    worldbookCacheRef.current.clear();
  }, [cardKey]);
  useEffect(() => { setButtonOverrides(new Map()); }, [enabledHelperSig, data?.config.userName]);

  // Extract enabled SillyTavern `#chat .mes .mes_text` prose-beautifier scripts for FloorRenderer
  const activeProseBeautifierScripts = useMemo(() => {
    return (frontend?.helperScripts ?? []).filter(
      (s) => s.enabled && isProseBeautifierScript(s.content),
    );
  }, [frontend]);

  // Auto-load global, preset and character helpers into the same background sandbox.
  useEffect(() => {
    if (!needsFrontend) {
      setCardFrontend(null);
      setMvuSchemaCount(0);
      return;
    }
    let cancelled = false;
    const app = appRef.current;
    if (!app) return;
    // Some transports turn an undefined field into null; omit cardId entirely
    // when loading global/preset helpers without an active character.
    const targetCardId = activeCard?.id;
    const targetPresetId = activePreset?.id ?? null;
    void loadFrontendWithScriptCache(async skipScriptHashes => {
      const res = await callAppTool(app, 'story_app_get_card_frontend', {
        ...(targetCardId === undefined ? {} : { cardId: targetCardId }),
        ...(skipScriptHashes ? { skipScriptHashes } : {}),
      });
      const sc = res?.structuredContent as CardFrontendPayload | undefined;
      if (res.isError || !sc || sc.cardId !== (targetCardId ?? '') ||
          ('presetId' in sc && (sc.presetId ?? null) !== targetPresetId)) {
        throw new Error('前端目标已切换或资源未能读取');
      }
      return sc;
    }, helperScriptCache.current)
      .then(({ payload, cache }) => {
        if (cancelled) return;
        helperScriptCache.current = cache;
        setCardFrontend({ signature: enabledHelperSig, payload });
      })
      .catch(() => {
        if (!cancelled) setStatusMsg('前端资源加载失败，请在「状态与设置」重新加载。');
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledHelperSig, cardRegexRevision, activeCard?.hasFrontendHtml, needsFrontend, frontendRetry]);

  const statWriteQueue = useRef(Promise.resolve());
  const statWriteVersion = useRef(0);
  const greetingIndex = activeCard?.activeGreetingIndex ?? 0;
  const showSettlementPreview = useCallback<SandboxStatUpdate>((statData, origin) => {
    setData(prev => {
      if (!prev || !origin || prev.config.activeCardId !== origin.cardId ||
          prev.activeChatSlot !== origin.chatSlot || prev.storyTurns.at(-1)?.turnId !== origin.turnId) return prev;
      return { ...prev, statData, statBeforePreview: prev.statBeforePreview ?? prev.statData ?? {} };
    });
  }, []);
  const handleSilentStatUpdate = useCallback<SandboxStatUpdate>((statData, origin) => {
    const app = appRef.current;
    if (!app || readOnly) return;
    const expected = { cardId: cardKey || 'default', chatSlot: slotKey, turnId: newestTurnId ?? null, greetingIndex };
    if (origin && ((origin.cardId !== undefined && origin.cardId !== expected.cardId) ||
        (origin.chatSlot !== undefined && origin.chatSlot !== expected.chatSlot) ||
        (origin.turnId !== undefined && origin.turnId !== expected.turnId) ||
        (origin.greetingIndex !== undefined && origin.greetingIndex !== expected.greetingIndex))) {
      setStatusMsg('楼层或存档已切换，已取消过期的变量写入');
      return;
    }
    const version = ++statWriteVersion.current;
    statWriteQueue.current = statWriteQueue.current.then(async () => {
      const result = await callAppTool(app, 'story_app_set_stat_data', {
        statData,
        expected,
        messageVariables: origin?.messageVariables,
        receiptOnly: true,
      });
      if (result.isError) throw new Error(result.content?.find(item => item.type === 'text')?.text || '变量保存失败');
      const currentStat = result.structuredContent?.statData as Record<string, unknown> | undefined;
      if (origin?.messageVariables && newestTurnId && currentStat) savedSnapshots.set(newestTurnId, currentStat);
      if (!currentStat || version !== statWriteVersion.current) return;
      setData(prev => {
        const card = prev?.cards.find(item => item.id === prev.config.activeCardId);
        if (!prev || (prev.config.activeCardId || 'default') !== expected.cardId ||
            (prev.activeChatSlot || 'default') !== expected.chatSlot ||
            (prev.storyTurns.at(-1)?.turnId ?? null) !== expected.turnId ||
            (card?.activeGreetingIndex ?? 0) !== expected.greetingIndex) return prev;
        if (stableStringify(prev.statData ?? {}) === stableStringify(currentStat)) return prev;
        return { ...prev, statData: currentStat };
      });
    }).catch(error => setStatusMsg(error instanceof Error ? error.message : '变量保存失败'));
  }, [cardKey, slotKey, newestTurnId, greetingIndex, savedSnapshots, readOnly]);

  const broadcastScopedVars = useCallback(
    (payload: Record<string, unknown>) => {
      const frames = document.querySelectorAll('iframe');
      frames.forEach((frame) => {
        try {
          frame.contentWindow?.postMessage(payload, '*');
        } catch {
          // ignore cross-origin or detached frames
        }
      });
    },
    [],
  );

  const emitHostEvent = useCallback(
    (event: string, args: unknown[] = [], originWidgetId = '') => {
      if (!event) return;
      broadcastScopedVars({
        type: 'tavern:hostEvent',
        originWidgetId,
        event,
        args,
      });
      void eventSource.emit(event, ...args).catch(() => {});
    },
    [broadcastScopedVars, eventSource],
  );

  // Global cross-iframe event relay: forward eventEmit() from one sandbox iframe to all peer iframes & host eventSource
  useEffect(() => {
    const onBroadcast = (evt: MessageEvent) => {
      const msg = evt.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'tavern:eventBroadcast') return;
      if (typeof msg.event !== 'string' || !msg.event) return;
      const originWidgetId = typeof msg.widgetId === 'string' ? msg.widgetId : '';
      const args = Array.isArray(msg.args) ? msg.args : [];
      emitHostEvent(msg.event, args, originWidgetId);
    };
    window.addEventListener('message', onBroadcast);
    return () => window.removeEventListener('message', onBroadcast);
  }, [emitHostEvent]);

  // Broadcast CHAT_CHANGED ('chat_id_changed') to all mounted iframes when active card or chat slot switches
  const prevBroadcastScopeRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const slot = data?.activeChatSlot;
    if (!slot) return;
    const scopeKey = `${data?.config.activeCardId || ''}:${slot}`;
    if (prevBroadcastScopeRef.current !== undefined && prevBroadcastScopeRef.current !== scopeKey) {
      broadcastScopedVars({ type: 'tavern:chatChanged', chatId: slot });
      void eventSource.emit(ST_EVENT_TYPES.CHAT_CHANGED, slot).catch(() => {});
    }
    prevBroadcastScopeRef.current = scopeKey;
  }, [data?.config.activeCardId, data?.activeChatSlot, broadcastScopedVars, eventSource]);

  const persistScopedBucket = useCallback(
    (
      bucketKey: string,
      entry: {
        scope: 'chat' | 'character' | 'preset' | 'global' | 'script';
        scriptId?: string;
        data: Record<string, unknown>;
        json: string;
        target: { cardId: string; chatSlot: string; presetId: string };
      },
    ) => {
      const app = appRef.current;
      if (!app) return;
      // Oversized payloads are dropped BEFORE they reach the MCP tool: the tool call would be
      // rejected server-side anyway, but marking it persisted here stops the 1500ms debounce from
      // retrying (and re-warning) forever while a card keeps ticking.
      if (entry.json.length > MAX_SCOPED_VARS_JSON_CHARS) {
        scopedPersistedJsonRef.current.set(bucketKey, entry.json);
        if (!scopedOversizeWarned.has(bucketKey)) {
          scopedOversizeWarned.add(bucketKey);
          console.warn(
            `[TavernInAGY] scoped variables "${bucketKey}" are ${entry.json.length} chars (limit ${MAX_SCOPED_VARS_JSON_CHARS}); kept in memory only, not persisted.`,
          );
        }
        return;
      }
      scopedPersistedJsonRef.current.set(bucketKey, entry.json);
      callAppTool(app, 'story_app_set_scoped_vars', {
        scope: entry.scope,
        ...(entry.scriptId ? { scriptId: entry.scriptId } : {}),
        cardId: entry.target.cardId,
        chatSlot: entry.target.chatSlot,
        presetId: entry.target.presetId,
        data: entry.data,
      })
        .catch(() => {
          // Allow retry on next mutation if transient IPC failure occurred
          if (scopedPersistedJsonRef.current.get(bucketKey) === entry.json) {
            scopedPersistedJsonRef.current.delete(bucketKey);
          }
        });
    },
    [],
  );

  const flushPendingScopedVars = useCallback(() => {
    scopedPersistTimersRef.current.forEach((timer) => clearTimeout(timer));
    scopedPersistTimersRef.current.clear();
    const pendingEntries = Array.from(scopedPendingRef.current.entries());
    scopedPendingRef.current.clear();
    for (const [bucketKey, entry] of pendingEntries) {
      if (scopedPersistedJsonRef.current.get(bucketKey) === entry.json) continue;
      persistScopedBucket(bucketKey, entry);
    }
  }, [persistScopedBucket]);

  // Sync initial / slot-switched scopedVariables from backend into memory & live iframes
  const activeScopedContextKey = data
    ? `${data.config.activeCardId || 'default'}|${data.activeChatSlot || 'default'}|${data.config.activePresetId || 'default'}`
    : '';
  useEffect(() => {
    if (!data || !data.scopedVariables) return;
    const contextChanged = scopedContextKeyRef.current !== activeScopedContextKey;
    if (contextChanged) {
      if (scopedContextKeyRef.current) {
        flushPendingScopedVars();
      }
      scopedContextKeyRef.current = activeScopedContextKey;
      scopedTargetRef.current = {
        cardId: data.config.activeCardId || 'default',
        chatSlot: data.activeChatSlot || 'default',
        presetId: data.config.activePresetId || 'default',
      };
      scopedPersistedJsonRef.current.clear();
      const nextScoped: SandboxScopedVariables = {
        chat: data.scopedVariables.chat ?? {},
        character: data.scopedVariables.character ?? {},
        preset: data.scopedVariables.preset ?? {},
        global: data.scopedVariables.global ?? {},
        script: data.scopedVariables.script ?? {},
      };
      scopedVarsRef.current = nextScoped;
      const rev = ++scopedVarsRevRef.current;
      broadcastScopedVars({
        type: 'tavern:scopedVarsSync',
        rev,
        scopedVariables: nextScoped,
      });
    }
  }, [activeScopedContextKey, data, broadcastScopedVars, flushPendingScopedVars]);

  // Global hub: listen to sandbox scoped variable writes, hot-broadcast with origin+rev, and debounce persist
  useEffect(() => {
    const validScopes = new Set(['chat', 'character', 'preset', 'global', 'script']);
    const onMessage = (evt: MessageEvent) => {
      const msg = evt.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'tavern:updateScopedVars') return;
      if (typeof msg.scope !== 'string' || !validScopes.has(msg.scope)) return;
      if (!msg.data || typeof msg.data !== 'object' || Array.isArray(msg.data)) return;

      const scope = msg.scope as 'chat' | 'character' | 'preset' | 'global' | 'script';
      const scriptId = scope === 'script' ? String(msg.scriptId || '__default__') : undefined;
      const nextData = msg.data as Record<string, unknown>;
      const originWidgetId = typeof msg.widgetId === 'string' ? msg.widgetId : '';

      // 1. Update in-memory truth immediately
      const cur = scopedVarsRef.current;
      if (scope === 'script') {
        cur.script = { ...(cur.script ?? {}), [scriptId!]: nextData };
      } else {
        cur[scope] = nextData;
      }

      // 2. Hot-broadcast to all mounted iframes with monotonic rev & originWidgetId to prevent loops
      const rev = ++scopedVarsRevRef.current;
      broadcastScopedVars({
        type: 'tavern:scopedVarsSync',
        originWidgetId,
        rev,
        scope,
        scriptId,
        data: nextData,
      });

      // 3. Content deduplication + 1500ms trailing debounce before disk persistence
      let serialized = '';
      try {
        serialized = stableStringify(nextData);
      } catch {
        return;
      }
      const bucketKey = scope === 'script' ? `script:${scriptId}` : scope;
      if (scopedPersistedJsonRef.current.get(bucketKey) === serialized) {
        const existingTimer = scopedPersistTimersRef.current.get(bucketKey);
        if (existingTimer) {
          clearTimeout(existingTimer);
          scopedPersistTimersRef.current.delete(bucketKey);
        }
        scopedPendingRef.current.delete(bucketKey);
        return;
      }

      scopedPendingRef.current.set(bucketKey, {
        scope,
        scriptId,
        data: nextData,
        json: serialized,
        target: { ...scopedTargetRef.current },
      });
      const prevTimer = scopedPersistTimersRef.current.get(bucketKey);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        scopedPersistTimersRef.current.delete(bucketKey);
        const pending = scopedPendingRef.current.get(bucketKey);
        if (!pending) return;
        scopedPendingRef.current.delete(bucketKey);
        if (scopedPersistedJsonRef.current.get(bucketKey) === pending.json) return;
        persistScopedBucket(bucketKey, pending);
      }, 1500);
      scopedPersistTimersRef.current.set(bucketKey, timer);
    };

    const onPageHide = () => flushPendingScopedVars();
    window.addEventListener('message', onMessage);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('pagehide', onPageHide);
      flushPendingScopedVars();
    };
  }, [broadcastScopedVars, flushPendingScopedVars, persistScopedBucket]);

  const handleGetWorldbook = useCallback(
    async (bookName: string): Promise<{ found: boolean; entries: SandboxWorldbookEntry[] }> => {
      if (!appRef.current) return { found: false, entries: [] };
      try {
        const book = await readWorldbookCached(bookName, 'helper');
        return { found: Boolean(book), entries: book?.value as SandboxWorldbookEntry[] ?? [] };
      } catch {
        return { found: false, entries: [] };
      }
    },
    [cardKey],
  );

  const persistWorldbookBatchRef = useRef<
    (batch: { bookName: string; entries: SandboxWorldbookEntry[]; allowEmpty: boolean; cardId: string }) => Promise<void>
  >(async () => {});

  persistWorldbookBatchRef.current = async ({ bookName, entries, allowEmpty, cardId }) => {
    const app = appRef.current;
    if (!app) return;
    invalidateWorldbookCache(bookName);
    try {
      const res = await callAppTool(app, 'story_app_replace_worldbook', {
        bookName,
        entries,
        allowEmpty,
        cardId,
        receiptOnly: true,
      });
      if (res?.isError) {
        const errText =
          (res.content ?? [])
            .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
            .filter(Boolean)
            .join(' ') || '未知工具错误';
        setStatusMsg(`操作失败: ${errText}`);
        return;
      }
      const receipt = res?.structuredContent as
        | {
            saved?: boolean;
            changed?: boolean;
            bookName?: string;
            bookId?: string;
            embeddedCardId?: string;
            entryCount?: number;
            constantCount?: number;
            embeddedEntries?: EmbeddedLoreEntrySummary[];
          }
        | undefined;
      if (receipt?.changed === false) return;
      if (receipt?.saved) {
        setData((current) => {
          if (!current) return current;
          if (receipt.embeddedCardId) {
            return {
              ...current,
              cards: current.cards.map((card) =>
                card.id === receipt.embeddedCardId
                  ? {
                      ...card,
                      embeddedLorebookCount: receipt.entryCount ?? card.embeddedLorebookCount,
                      embeddedLorebookEntries: receipt.embeddedEntries ?? card.embeddedLorebookEntries,
                    }
                  : card,
              ),
            };
          }
          if (receipt.bookId) {
            return {
              ...current,
              lorebooks: current.lorebooks.map((book) =>
                book.id === receipt.bookId
                  ? {
                      ...book,
                      entryCount: receipt.entryCount ?? book.entryCount,
                      constantCount: receipt.constantCount ?? book.constantCount,
                    }
                  : book,
              ),
            };
          }
          return current;
        });
      }
      try {
        await eventSource.emit(ST_EVENT_TYPES.WORLDINFO_UPDATED, bookName, entries);
      } catch (err) {
        handleScriptError('runtime', String(err));
      }
    } catch (err) {
      setStatusMsg(`操作失败: ${String(err)}`);
    }
  };

  const worldbookWriteQueue = useMemo(
    () =>
      createWorldbookWriteQueue<SandboxWorldbookEntry>(
        (batch) => persistWorldbookBatchRef.current(batch),
        64,
      ),
    [],
  );

  useEffect(() => {
    const onPageHide = () => worldbookWriteQueue.flush();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      worldbookWriteQueue.dispose();
    };
  }, [worldbookWriteQueue]);

  useEffect(() => {
    return () => {
      worldbookWriteQueue.flush();
    };
  }, [cardKey, worldbookWriteQueue]);

  const handleReplaceWorldbook = useCallback(
    (bookName: string, entries: SandboxWorldbookEntry[], allowEmpty?: boolean) => {
      worldbookWriteQueue.enqueue({
        bookName,
        entries,
        allowEmpty: Boolean(allowEmpty),
        cardId: cardKey,
      });
    },
    [cardKey, worldbookWriteQueue],
  );

  /**
   * Applies floor mutations requested by card scripts (TavernHelper.setChatMessages /
   * createChatMessages / deleteChatMessages). The real chat is derived from the JSONL story log,
   * so every write goes through an MCP tool and then a bootstrap refresh.
   */
  const handleMutateMessages = useCallback<SandboxMessageMutator>(async (ops: SandboxMessageOp[]) => {
    const results: SandboxMessageResult[] = [];
    for (const op of ops) {
      results.push(await applySandboxMessageOp(op));
    }
    return results;

    async function applySandboxMessageOp(op: SandboxMessageOp): Promise<SandboxMessageResult> {
      const currentChatView = chatViewRef.current;
      const targets = currentChatView.targets;
      try {
        if (op.kind === 'edit') {
          const messageId = op.message_id;
          const target = typeof messageId === 'number' ? targets[messageId] : null;
          if (!target) return { ok: false, reason: '楼层不存在或尚未加载' };
          const text = op.message ?? '';
          if (target.kind === 'greeting') {
            const res = await callTool('story_app_edit_greeting', { index: target.greetingIndex, content: text });
            if (!res) return { ok: false, reason: '开场白写入失败' };
          } else if (target.kind === 'assistant') {
            const res = await callTool('story_app_edit_turn', { turnId: target.turnId, narrative: text });
            if (!res) return { ok: false, reason: '正文写入失败' };
          } else {
            const res = await callTool('story_app_edit_turn', { turnId: target.turnId, userMessage: text });
            if (!res) return { ok: false, reason: '用户消息写入失败' };
          }
          if (typeof messageId === 'number') emitHostEvent(ST_EVENT_TYPES.MESSAGE_EDITED, [messageId]);
          return { ok: true };
        }
        if (op.kind === 'create') {
          const text = op.message ?? '';
          if (op.role === 'user') {
            // Matches SillyTavern: the text only lands in the input box, no generation is started.
            composerTextRef.current = text;
            setComposerText(text);
            return { ok: true };
          }
          if (op.role === 'assistant') {
            const res = await callTool('story_app_append_turn', { narrative: text });
            return res ? { ok: true } : { ok: false, reason: '追加楼层失败' };
          }
          return { ok: false, reason: '暂不支持插入 system 楼层' };
        }
        if (op.kind === 'delete') {
          const ids = op.message_ids ?? [];
          const lastIndex = currentChatView.lastTurnIndex;
          const assistantTurnIds = new Set<string>();
          const userTurnIds = new Set<string>();
          for (const id of ids) {
            const target = targets[id];
            if (!target) return { ok: false, reason: '楼层不存在或尚未加载' };
            if (target.kind === 'greeting') return { ok: false, reason: '开场白楼层不可删除' };
            if (lastIndex === null || target.index !== lastIndex) {
              return { ok: false, reason: '仅支持删除最新楼层，历史楼层请用回滚' };
            }
            if (target.kind === 'assistant') assistantTurnIds.add(target.turnId);
            else userTurnIds.add(target.turnId);
          }
          for (const turnId of assistantTurnIds) {
            const res = await callTool('story_app_rollback_turn', { turnId, inclusive: false });
            if (!res) return { ok: false, reason: '删除楼层失败' };
            userTurnIds.delete(turnId);
          }
          for (const turnId of userTurnIds) {
            const res = await callTool('story_app_edit_turn', { turnId, userMessage: '' });
            if (!res) return { ok: false, reason: '删除用户楼层失败' };
          }
          return { ok: true };
        }
        return { ok: false, reason: '未知操作' };
      } catch (err) {
        return { ok: false, reason: String(err) };
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardKey]);

  const handleScriptError = useCallback((scriptName: string, message: string) => {
    setScriptErrors((prev) => {
      const exists = prev.some((e) => e.scriptName === scriptName && e.message === message);
      if (exists) return prev;
      return [
        { scriptName, message, at: new Date().toLocaleTimeString() },
        ...prev,
      ].slice(0, 10);
    });
  }, []);

  const groupedPresetSections = useMemo(() => {
    if (!activePreset) return [];
    const query = presetSearch.trim().toLowerCase();
    const groups: Array<{ title: string; id: string; items: PresetPromptSummary[] }> = [];
    let current = { title: '通用模块', id: '__default__', items: [] as PresetPromptSummary[] };

    for (const item of activePreset.prompts) {
      if (item.isSectionHeader) {
        if (current.items.length > 0) groups.push(current);
        current = { title: item.name, id: item.identifier, items: [] };
        continue;
      }
      if (
        query &&
        !item.name.toLowerCase().includes(query) &&
        !item.identifier.toLowerCase().includes(query)
      ) {
        continue;
      }
      current.items.push(item);
    }
    if (current.items.length > 0) groups.push(current);
    return groups;
  }, [activePreset, presetSearch]);

  if (!data || data.panelPreview) {
    return (
      <div className="app-shell">
        <div className="card-box">
          <strong>{activeCard?.name || 'TavernInAGY'}</strong>
          <div className="muted">{statusMsg}</div>
          {data?.panelPreview && <button className="btn" onClick={() => void callTool('story_app_bootstrap', {})}>刷新</button>}
        </div>
      </div>
    );
  }

  const hasMvuInfo = Boolean(
    data.sessionState.timeOfDay ||
      data.sessionState.location ||
      data.sessionState.mood ||
      data.sessionState.outfit ||
      data.sessionState.affection !== 0,
  );

  const runtimeFrontend = needsScriptHistory && historicalIds !== '[]' && hydratedSnapshots !== savedSnapshots ? null : frontend;
  const panelScope = data.config.allowHostDomHelperMount && activeCard && runtimeFrontend?.helperScripts.length
    ? JSON.stringify([enabledHelperSig, slotKey, runtimeRevision, data.config.userName])
    : undefined;
  const enableRegexBeautify = data.config.enableRegexBeautify !== false;
  const unknownTagMode = data.config.unknownTagMode ?? 'fold';
  const visibleFloorLimit = Math.max(2, Math.min(200, data.config.visibleFloorLimit ?? 10));
  const currentTurns = data.storyTurns ?? [];
  const allStoryTurns = earlierPage ? [...earlierPage.turns, ...currentTurns] : currentTurns;
  let panelNarrative = opening ?? '';
  if (panelScope) {
    for (let i = allStoryTurns.length - 1; i >= 0; i--) {
      if (!allStoryTurns[i].userOnly) { panelNarrative = allStoryTurns[i].narrative; break; }
    }
  }
  const floorScopeKey = `${data.config.activeCardId ?? ''}:${data.activeChatSlot ?? 'default'}`;
  const floorStatMap = (() => {
    let bucket = floorStatCacheRef.current.get(floorScopeKey);
    if (!bucket) {
      bucket = new Map<string, Record<string, unknown>>();
      floorStatCacheRef.current.set(floorScopeKey, bucket);
    }
    // Prune stale turnIds from rolled-back or re-rolled branches so old timeline state never resurrects.
    const validKeys = new Set<string>(['__opening__']);
    for (const t of allStoryTurns) validKeys.add(t.turnId);
    for (const key of Array.from(bucket.keys())) {
      if (!validKeys.has(key)) bucket.delete(key);
    }
    const latestFloorKey = allStoryTurns.length > 0 ? allStoryTurns[allStoryTurns.length - 1].turnId : '__opening__';
    if (data.statData && Object.keys(data.statData).length > 0) {
      bucket.set(latestFloorKey, data.statData);
    }
    return bucket;
  })();
  const turnsWithCachedStat = allStoryTurns.map((t) => {
    const cached = floorStatMap.get(t.turnId);
    return cached ? { ...t, statData: cached } : t;
  });
  const remainingOnServer = earlierPage?.earlierFloorCount ?? data.earlierFloorCount ?? 0;
  const recent = splitTurnsByRecentFloors(allStoryTurns, visibleFloorLimit);
  const budget = visibleFloorLimit + extraFloors;
  const visible = extraFloors ? splitTurnsByRecentFloors(allStoryTurns, budget) : recent;
  const hiddenFloors = Math.max(0, remainingOnServer + visible.totalFloors + (opening ? 1 : 0) - budget);
  async function loadEarlierFloors() {
    if (historyRequest.current) return;
    const needed = budget + visibleFloorLimit - visible.totalFloors;
    if (needed <= 0 || remainingOnServer === 0) {
      setExtraFloors(n => n + visibleFloorLimit);
      return;
    }
    const request = Symbol();
    historyRequest.current = request;
    setLoadingEarlier(true);
    try {
      const result = appRef.current
        ? await callAppTool(appRef.current, 'story_app_get_earlier_turns', {
            cardId: cardKey,
            chatSlot: slotKey,
            beforeTurnId: allStoryTurns[0].turnId,
            floorCount: Math.min(needed, 200),
          })
        : undefined;
      if (historyRequest.current !== request) return;
      const page = result?.structuredContent as unknown as HistoryPage | undefined;
      if (!page?.turns?.length) throw new Error('未能读取更早的楼层，请刷新后重试');
      setEarlierPage({ turns: [...page.turns, ...(earlierPage?.turns ?? [])], earlierFloorCount: page.earlierFloorCount });
      setExtraFloors(n => n + visibleFloorLimit);
    } catch (error) {
      if (historyRequest.current === request) setStatusMsg(String(error));
    } finally {
      if (historyRequest.current === request) {
        historyRequest.current = null;
        setLoadingEarlier(false);
      }
    }
  }
  const uiScale = Math.max(80, Math.min(130, draftUiScale ?? data.config.uiScale ?? 100));
  const proseFontSize = Math.max(12, Math.min(22, draftFontSize ?? data.config.proseFontSize ?? 14));
  const proseLineHeight = Math.max(1.4, Math.min(2.2, draftLineHeight ?? data.config.proseLineHeight ?? 1.7));
  const maxReadingWidth = data.config.maxReadingWidth ?? 0;

  const shellStyle = {
    zoom: uiScale / 100,
    height: `${(10000 / uiScale).toFixed(2)}vh`,
    '--prose-font-size': `${proseFontSize}px`,
    '--prose-line-height': String(proseLineHeight),
    '--reading-max-width': maxReadingWidth > 0 ? `${maxReadingWidth}px` : '100%',
  } as React.CSSProperties;

  const activeScopedVars: SandboxScopedVariables =
    scopedContextKeyRef.current === activeScopedContextKey
      ? scopedVarsRef.current
      : (data.scopedVariables ?? scopedVarsRef.current);

  return (
    <div className="app-shell" style={shellStyle}>
      {helperNotice && (
        <dialog ref={noticeDialog} aria-label="卡片提示" className="card-box helper-notice" onClose={() => setHelperNotice('')}>
          <p>{helperNotice}</p>
          <button className="btn" onClick={() => noticeDialog.current?.close()}>关闭</button>
        </dialog>
      )}
      {enhancedConfirmOpen && (
        <dialog
          ref={enhancedConfirmDialog}
          aria-label="加强版子智能体风险提示"
          className="card-box helper-notice"
          onCancel={(e) => {
            if (enhancedConfirmBusy) e.preventDefault();
          }}
          onClose={() => {
            if (!enhancedConfirmBusy) setEnhancedConfirmOpen(false);
          }}
        >
          <strong style={{ display: 'block', marginBottom: 8 }}>风险提示</strong>
          <p style={{ margin: '0 0 14px', lineHeight: 1.6 }}>
            与默认的纯净子智能体不同，本套子智能体内置了较为强力的破甲词，效果较好，请注意使用风险
          </p>
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            <button
              className="btn"
              disabled={enhancedConfirmBusy}
              onClick={() => {
                enhancedConfirmDialog.current?.close();
                setEnhancedConfirmOpen(false);
              }}
            >
              取消
            </button>
            <button
              className="btn btn-primary"
              disabled={enhancedConfirmBusy}
              onClick={async () => {
                setEnhancedConfirmBusy(true);
                try {
                  const ok = await callTool('story_app_update_config', {
                    directorSubagentType: 'story-writer-enhanced',
                    enhancedSubagentAcknowledged: true,
                  });
                  setStatusMsg(
                    ok
                      ? '已切换为加强版子智能体（内置破甲词 · 同步联动写作与分析子体）'
                      : '切换加强版子智能体失败，请查看下方错误提示',
                  );
                } finally {
                  setEnhancedConfirmBusy(false);
                  enhancedConfirmDialog.current?.close();
                  setEnhancedConfirmOpen(false);
                }
              }}
            >
              {enhancedConfirmBusy ? '正在切换...' : '我已知晓'}
            </button>
          </div>
        </dialog>
      )}
      <MvuZodRuntimeHost
        ref={runtimeRef}
        onNotice={setHelperNotice}
        runtimeRevision={runtimeRevision}
        onReadyChange={setRuntimeReady}
        frontend={runtimeFrontend}
        panelScope={panelScope}
        onScriptButtonsSync={handleButtonsSync}
        onApiProxy={handleApiProxy}
        onExportFile={handleExportFile}
        statData={data.statData ?? {}}
        scopedVariables={activeScopedVars}
        userName={data.config.userName || 'User'}
        chatSlot={data.activeChatSlot}
        activeGreetingIndex={greetingIndex}
        storyTurns={turnsWithCachedStat}
        regexScripts={data.activeDisplayRegexScripts ?? []}
        onUpdateStatData={handleSilentStatUpdate}
        onSettlementPreview={readOnly ? showSettlementPreview : undefined}
        onGetWorldbook={handleGetWorldbook}
        onReplaceWorldbook={handleReplaceWorldbook}
        onMutateMessages={readOnly ? undefined : handleMutateMessages}
        onSchemaCountChange={setMvuSchemaCount}
        onScriptError={handleScriptError}
      />
      <div className="header">
        <div className="header-title">
          {activeCard?.avatarDataUrl ? (
            <img
              src={activeCard.avatarDataUrl}
              alt={activeCard.name}
              style={{ width: 22, height: 22, borderRadius: 2, objectFit: 'cover' }}
            />
          ) : (
            <span>🕯️</span>
          )}
          <span>{activeCard ? activeCard.name : 'TavernInAGY'}</span>
          <span className="badge">{data.config.enabled ? 'RP 运行中' : '已暂停'}</span>
        </div>
        <div className="row" style={{ gap: 4 }}>
          {readOnly && newestTurnId && frontend?.helperScripts.some(script => script.enabled) && (
            <button className="btn btn-xs" disabled={!runtimeReady || Boolean(data.statBeforePreview)}
              title="让当前助手用本楼数据结算一次，仅在此阅读器预览"
              onClick={() => runtimeRef.current?.previewSettlement(newestTurnId)}>
              {data.statBeforePreview ? '已预览本楼结算' : '预览本楼结算'}
            </button>
          )}
          <button
            className="btn btn-xs"
            onClick={() => {
              if (tab === 'personas') setPersonaRefresh(n => n + 1);
              void callTool('story_app_bootstrap', {});
            }}
            title="手动同步最新楼层与状态"
          >
            刷新
          </button>
          <button
            className={`btn btn-xs ${data.config.enabled ? '' : 'btn-primary'}`}
            onClick={() =>
              callTool('story_app_update_config', { enabled: !data.config.enabled })
            }
          >
            {data.config.enabled ? '暂停' : '启用'}
          </button>
        </div>
      </div>

      {(() => {
        if (dismissedVersionWarning) return null;
        const manifestVersion = data.versionInfo?.manifestVersion;
        const runtimeVersion = data.versionInfo?.runtimeVersion;
        const hasMismatch = Boolean(
          (manifestVersion && manifestVersion !== UI_VERSION) ||
          (manifestVersion && runtimeVersion && manifestVersion !== runtimeVersion) ||
          (runtimeVersion && runtimeVersion !== UI_VERSION),
        );
        if (!hasMismatch) return null;
        const builtLabel =
          runtimeVersion && runtimeVersion !== UI_VERSION
            ? `后端 v${runtimeVersion} / 前端 v${UI_VERSION}`
            : `v${runtimeVersion || UI_VERSION}`;
        return (
          <aside className="resource-notice" role="status">
            <div>
              <strong>检测到插件配置与已编译产物版本不一致</strong>
              <div>
                {manifestVersion
                  ? `plugin.json 为 v${manifestVersion}，但当前运行的 dist/ 仍为 ${builtLabel}（通常是更新时漏掉了重新构建）。`
                  : `当前运行的构建产物版本不一致（${builtLabel}）。`}
                请在仓库目录运行 <code>npm run update</code>（或 <code>npm run build &amp;&amp; npm run install:plugin</code>），然后刷新 MCP 并重开侧栏。
              </div>
            </div>
            <button
              className="btn btn-xs"
              onClick={() => setDismissedVersionWarning(true)}
              aria-label="关闭版本不一致提示"
            >
              关闭
            </button>
          </aside>
        );
      })()}

      {newOrigins.length > 0 && (
        <aside className="resource-notice" role="status">
          <div>
            <strong>检测到新的第三方资源域名</strong>
            <div className="resource-domains">{newOrigins.join('、')}</div>
            图片或媒体加载失败时，请关闭并重新打开 TavernInAGY 侧栏以更新浏览器 CSP。右上角「刷新」仅同步数据。
          </div>
          <button className="btn btn-xs" onClick={() => setNewOrigins([])} aria-label="关闭资源域名提示">关闭</button>
        </aside>
      )}
      <div className="tabs">
        <button className={`tab-btn ${tab === 'chat' ? 'active' : ''}`} onClick={() => setTab('chat')}>
          正文<span className="tab-extra"> ({data.storyTurns?.length ?? 0})</span>
        </button>
        <button className={`tab-btn ${tab === 'cards' ? 'active' : ''}`} onClick={() => setTab('cards')}>
          角色<span className="tab-extra"> ({data.cards.length})</span>
        </button>
        <button className={`tab-btn ${tab === 'personas' ? 'active' : ''}`} onClick={() => setTab('personas')}
          title={`玩家人设：${data.config.userName || 'User'}`}>
          玩家
        </button>
        <button className={`tab-btn ${tab === 'presets' ? 'active' : ''}`} onClick={() => setTab('presets')}>
          预设<span className="tab-extra"> ({data.presets.length})</span>
        </button>
        <button className={`tab-btn ${tab === 'lorebooks' ? 'active' : ''}`} onClick={() => setTab('lorebooks')}>
          世界书<span className="tab-extra"> ({data.lorebooks.length + (activeCard?.hasEmbeddedLorebook ? 1 : 0)})</span>
        </button>
        <button className={`tab-btn ${tab === 'memory' ? 'active' : ''}`} onClick={() => setTab('memory')}>
          记忆<span className="tab-extra">{(data.config.memoryPlugin?.enabled || data.tableDbStatus?.config.enabled || data.tableDbStatus?.plotPlannerEffectivelyActive) ? ' ●' : ''}</span>
        </button>
        <button className={`tab-btn ${tab === 'state' ? 'active' : ''}`} onClick={() => setTab('state')}>
          <span className="tab-extra">状态与</span>设置
        </button>
      </div>

      {tab === 'chat' && (
        <>
          {hasMvuInfo && (
            <div className="mvu-strip">
              {data.sessionState.timeOfDay && (
                <span>时辰：<strong>{data.sessionState.timeOfDay}</strong></span>
              )}
              {data.sessionState.location && (
                <span>地点：<strong>{data.sessionState.location}</strong></span>
              )}
              {data.sessionState.mood && (
                <span>情绪：<strong>{data.sessionState.mood}</strong></span>
              )}
              {data.sessionState.outfit && (
                <span>衣着：<strong>{data.sessionState.outfit}</strong></span>
              )}
              {data.sessionState.affection !== 0 && (
                <span>好感：<strong>{data.sessionState.affection}</strong></span>
              )}
            </div>
          )}

        </>
      )}
      {(tab === 'chat' || panelScope) && <div className="chat-stream" style={tab === 'chat' ? undefined : { display: 'none' }}>
        {tab === 'chat' && (
          <>
            {!activeCard && (
              <div className="story-paper">
                <div className="story-prose">
                  <p>欢迎来到暖墨书房。请先前往顶部「角色」与「预设」页导入角色卡与社区预设，即可在此直接落笔开演。</p>
                </div>
                <div className="row" style={{ justifyContent: 'flex-start' }}>
                  <button className="btn btn-primary" onClick={() => setTab('cards')}>
                    去导入角色卡
                  </button>
                  <button className="btn" onClick={() => setTab('presets')}>
                    去导入社区预设
                  </button>
                </div>
              </div>
            )}

            {activeCard?.uiTemplates?.length ? (
              <UiTemplatesPanel
                templates={activeCard.uiTemplates}
                states={data.uiTemplateStates}
                placement="top"
                cardContext={floorCardContext}
                charName={activeCard.name}
                userName={data.config.userName || 'User'}
                onSendMessage={sendTextToChat}
                onSetInput={(txt) => {
                  composerTextRef.current = txt;
                  setComposerText(txt);
                  setStatusMsg('已将选项填入下方输入框');
                }}
              />
            ) : null}

            {hiddenFloors > 0 && (
              <button
                className="load-more-floors-btn"
                disabled={loadingEarlier}
                onClick={loadEarlierFloors}
              >
                ↑ 点击加载更早的 {Math.min(visibleFloorLimit, hiddenFloors)} 楼（还有 {hiddenFloors} 楼未显示）
              </button>
            )}

            {hiddenFloors === 0 && activeCard && opening && (() => {
              const allGreetings = activeCard.allGreetings && activeCard.allGreetings.length > 0
                ? activeCard.allGreetings
                : [activeCard.firstMessage];
              const gIdx = Math.max(0, Math.min(allGreetings.length - 1, activeCard.activeGreetingIndex ?? 0));
              const currentOpening = allGreetings[gIdx] || activeCard.firstMessage;
              const selectGreeting = async (targetIdx: number) => {
                const wrapped = ((targetIdx % allGreetings.length) + allGreetings.length) % allGreetings.length;
                setJumpingGreeting(false);
                setEditingOpening(false);
                const ok = await callTool('story_app_select_greeting', { index: wrapped });
                if (ok) {
                  emitHostEvent(ST_EVENT_TYPES.MESSAGE_SWIPED, [0]);
                  emitHostEvent(ST_EVENT_TYPES.MESSAGE_UPDATED, [0]);
                  emitHostEvent(ST_EVENT_TYPES.CHARACTER_FIRST_MESSAGE_SELECTED, [{
                    input: currentOpening,
                    output: allGreetings[wrapped] || '',
                    character: activeCard,
                  }]);
                }
                setStatusMsg(`已切换至第 ${wrapped + 1}/${allGreetings.length} 个开场白`);
              };
              return (
                <div className="story-paper">
                  <div className="row">
                    <span className="muted">#0 · 开场白 · {activeCard.name}</span>
                    <div className="floor-actions floor-actions-visible">
                      <span className="badge">
                        {allGreetings.length > 1 ? `Opening ${gIdx + 1}/${allGreetings.length}` : 'Opening'}
                      </span>
                      {!editingOpening ? (
                        <button
                          className="pencil-btn"
                          title="编辑本层开场白正文"
                          onClick={() => {
                            setEditingOpening(true);
                            setEditingOpeningDraft(currentOpening);
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                            <path d="m15 5 4 4" />
                          </svg>
                        </button>
                      ) : (
                        <>
                          <button
                            className="btn btn-xs btn-primary"
                            onClick={async () => {
                              const ok = await callTool('story_app_edit_greeting', {
                                index: gIdx,
                                content: editingOpeningDraft,
                              });
                              if (ok) {
                                setEditingOpening(false);
                                setStatusMsg('已保存开场白修改');
                                emitHostEvent(ST_EVENT_TYPES.MESSAGE_EDITED, [0]);
                                emitHostEvent(ST_EVENT_TYPES.MESSAGE_UPDATED, [0]);
                              }
                            }}
                          >
                            保存
                          </button>
                          <button
                            className="btn btn-xs"
                            onClick={() => setEditingOpening(false)}
                          >
                            取消
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {editingOpening ? (
                    <textarea
                      className="textarea"
                      style={{ minHeight: 140 }}
                      value={editingOpeningDraft}
                      onChange={(e) => setEditingOpeningDraft(e.target.value)}
                    />
                  ) : allStoryTurns.length > 0 && !showSavedOpening ? (
                    <button className="btn btn-xs" onClick={() => setShowSavedOpening(true)}>展开开场白</button>
                  ) : (
                    <FloorRenderer
                      cardContext={floorCardContext}
                      onApiProxy={handleApiProxy}
                      onExportFile={handleExportFile}
                      key={`opening-${activeCard.id}-${gIdx}`}
                      narrative={currentOpening
                        .replace(/\{\{char\}\}|<char>/gi, activeCard.name)
                        .replace(/\{\{user\}\}|<user>/gi, data.config.userName || 'User')}
                      messageId={0}
                      depth={allStoryTurns.length}
                      regexScripts={data.activeDisplayRegexScripts ?? []}
                      enableRegex={enableRegexBeautify}
                      proseBeautifierScripts={activeProseBeautifierScripts}
                      unknownTagMode={unknownTagMode}
                      charName={activeCard.name}
                      userName={data.config.userName || 'User'}
                      statData={data.statData ?? {}}
                      scopedVariables={activeScopedVars}
                      storyTurns={turnsWithCachedStat}
                      greetings={allGreetings}
                      activeGreetingIndex={gIdx}
                      worldbookNames={frontend?.worldbookNames}
                      charWorldbookName={activeCard.charWorldbookName || frontend?.charWorldbookName}
                      onSendMessage={sendTextToChat}
                      onSetInput={(txt) => {
                        composerTextRef.current = txt;
                        setComposerText(txt);
                        setStatusMsg('已将选项填入下方输入框');
                      }}
                      onUpdateStatData={handleSilentStatUpdate}
                      onGetWorldbook={handleGetWorldbook}
                      onReplaceWorldbook={handleReplaceWorldbook}
                      onMutateMessages={handleMutateMessages}
                      onSelectGreeting={selectGreeting}
                    />
                  )}
                  {allGreetings.length > 1 && (
                    <div className="greeting-swipe-bar">
                      <button
                        className="btn btn-xs"
                        title="上一个开场白"
                        onClick={() => selectGreeting(gIdx - 1)}
                      >
                        ‹
                      </button>
                      {jumpingGreeting ? (
                        <form
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                          onSubmit={(e) => {
                            e.preventDefault();
                            const n = parseInt(jumpGreetingInput, 10);
                            if (Number.isFinite(n) && n >= 1 && n <= allGreetings.length) {
                              selectGreeting(n - 1);
                            } else {
                              setJumpingGreeting(false);
                            }
                          }}
                        >
                          <input
                            type="number"
                            className="input"
                            style={{ width: 54, height: 22, padding: '1px 5px', fontSize: 11, textAlign: 'center' }}
                            min={1}
                            max={allGreetings.length}
                            autoFocus
                            value={jumpGreetingInput}
                            onChange={(e) => setJumpGreetingInput(e.target.value)}
                            onBlur={() => setJumpingGreeting(false)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') setJumpingGreeting(false);
                            }}
                          />
                          <span className="muted">/ {allGreetings.length}</span>
                        </form>
                      ) : (
                        <button
                          className="greeting-counter-btn"
                          title="点击输入序号直接跳转到指定开场白"
                          onClick={() => {
                            setJumpGreetingInput(String(gIdx + 1));
                            setJumpingGreeting(true);
                          }}
                        >
                          {gIdx + 1}/{allGreetings.length}
                        </button>
                      )}
                      <button
                        className="btn btn-xs"
                        title="下一个开场白"
                        onClick={() => selectGreeting(gIdx + 1)}
                      >
                        ›
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}

            {visible.fullEntries.map(({ turn: t, includeUserFull }, idx, arr) => {
              const isEditing = editingTurnId === t.turnId;
              const depth = arr.length - 1 - idx;
              return (
                <React.Fragment key={t.turnId}>
                  {includeUserFull && (
                    <div className="user-bubble">
                      <span className="muted">{t.userName || data.config.legacyUserName || data.config.userName || 'User'}：</span>
                      {t.userMessage}
                    </div>
                  )}
                  {!t.userOnly && <div className="story-paper">
                    <div className="row">
                      <span className="muted">
                        #{t.index} · {activeCard?.name ?? '角色'}
                        {t.statsSnapshot?.location ? ` · ${t.statsSnapshot.location}` : ''}
                      </span>
                      <div className="floor-actions floor-actions-visible">
                        {!isEditing ? (
                          <button
                            className="pencil-btn"
                            title="编辑本层正文"
                            onClick={() => {
                              setEditingTurnId(t.turnId);
                              setEditingDraft(t.displayNarrative ?? t.narrative);
                            }}
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                              <path d="m15 5 4 4" />
                            </svg>
                          </button>
                        ) : (
                          <>
                            <button
                              className="btn btn-xs btn-primary"
                              onClick={async () => {
                                const ok = await callTool('story_app_edit_turn', {
                                  turnId: t.turnId,
                                  narrative: editingDraft,
                                });
                                if (ok) {
                                  setEditingTurnId(null);
                                  setStatusMsg(`已保存第 #${t.index} 楼修改`);
                                  const msgIdx = storedChat.findIndex(
                                    (row) => !row.is_user && (row as { tavernTurnIndex?: number }).tavernTurnIndex === t.index,
                                  );
                                  const messageId = msgIdx >= 0 ? msgIdx : Math.max(0, storedChat.length - 1);
                                  emitHostEvent(ST_EVENT_TYPES.MESSAGE_EDITED, [messageId]);
                                  emitHostEvent(ST_EVENT_TYPES.MESSAGE_UPDATED, [messageId]);
                                }
                              }}
                            >
                              保存
                            </button>
                            <button
                              className="btn btn-xs"
                              onClick={() => setEditingTurnId(null)}
                            >
                              取消
                            </button>
                          </>
                        )}
                        <button
                          className="btn btn-xs"
                          onClick={async () => {
                            const ok = await callTool('story_app_rollback_turn', {
                              turnId: t.turnId,
                              inclusive: true,
                            });
                            if (ok) setStatusMsg(`已保留至第 #${t.index} 楼（可点分支续写）`);
                          }}
                        >
                          保留至此
                        </button>
                        <button
                          className="btn btn-xs btn-danger"
                          disabled={!canMessage || rollingBack || Boolean(pendingSend)}
                          title={canMessage ? '撤回本楼及后续楼层，把本楼原指令填回输入框' : '在已绑定对话的可写酒馆中重发'}
                          onClick={() => prepareReplay(t)}
                        >
                          重Roll
                        </button>
                      </div>
                    </div>
                    {isEditing ? (
                      <textarea
                        className="textarea"
                        style={{ minHeight: 110 }}
                        value={editingDraft}
                        onChange={(e) => setEditingDraft(e.target.value)}
                      />
                    ) : (
                      <StoryFloor
                        cardContext={floorCardContext}
                        turnId={t.turnId}
                        loadSnapshot={loadFloorSnapshot}
                        onApiProxy={handleApiProxy}
                        onExportFile={handleExportFile}
                        narrative={t.narrative}
                        displayNarrative={t.displayNarrative}
                        messageId={t.index}
                        depth={depth}
                        regexScripts={data.activeDisplayRegexScripts ?? []}
                        enableRegex={enableRegexBeautify}
                        proseBeautifierScripts={activeProseBeautifierScripts}
                        allowSandboxIframe={depth < Math.min(10, recent.fullEntries.length)}
                        unknownTagMode={unknownTagMode}
                        memorySummary={t.memorySummary}
                        memorySummaryDisplayMode={data.config.memoryPlugin?.summaryDisplayMode ?? 'fold'}
                        charName={activeCard?.name ?? '角色'}
                        userName={t.userName || data.config.legacyUserName || data.config.userName || 'User'}
                        statData={floorStatMap.get(t.turnId) ?? data.statData ?? {}}
                        scopedVariables={activeScopedVars}
                        storyTurns={turnsWithCachedStat}
                        worldbookNames={frontend?.worldbookNames}
                        charWorldbookName={activeCard?.charWorldbookName || frontend?.charWorldbookName}
                        onSendMessage={sendTextToChat}
                        onSetInput={(txt) => {
                          composerTextRef.current = txt;
                          setComposerText(txt);
                          setStatusMsg('已将选项填入下方输入框');
                        }}
                        onUpdateStatData={handleSilentStatUpdate}
                        onGetWorldbook={handleGetWorldbook}
                        onReplaceWorldbook={handleReplaceWorldbook}
                        onMutateMessages={handleMutateMessages}
                      />
                    )}
                  </div>}
                </React.Fragment>
              );
            })}

            {pendingSend && (
              <>
                <div className="user-bubble">
                  <span className="muted">{data.config.userName || 'User'}：</span>
                  {pendingSend}
                </div>
                <div className="story-paper">
                  <div className="muted">🕯️ {activeCard?.name ?? '角色'} 正在落笔构思中……（若主界面已回复完，可点右上角「刷新」）</div>
                  <button className="btn btn-xs" type="button" onClick={() => void restorePendingInput()}>
                    {submissionIdRef.current ? '取消等待并恢复输入' : '结束侧栏等待'}
                  </button>
                </div>
              </>
            )}

            {activeCard?.uiTemplates?.length ? (
              <UiTemplatesPanel
                templates={activeCard.uiTemplates}
                states={data.uiTemplateStates}
                placement="bottom"
                cardContext={floorCardContext}
                charName={activeCard.name}
                userName={data.config.userName || 'User'}
                onSendMessage={sendTextToChat}
                onSetInput={(txt) => {
                  composerTextRef.current = txt;
                  setComposerText(txt);
                  setStatusMsg('已将选项填入下方输入框');
                }}
              />
            ) : null}

          </>
        )}
        {/* Keep the mount alive across tabs. A stage change discards the whole subtree. */}
        {panelScope && (
          <div key={panelScope} id="chat" className="st-compat-chat-host">
            <div className="mes" {...{ is_user: 'false', is_system: 'false', ch_name: activeCard?.name }}>
              <div className="mes_block">
                <div className="mes_text" hidden>
                  {extractLatestImageUrls(panelNarrative)
                    .map((url, i) => <img loading="lazy" key={i} src={url} alt="" />)}
                </div>
              </div>
            </div>
          </div>
        )}
        {tab === 'chat' && <div ref={chatEndRef} />}
      </div>}
      {tab === 'chat' && (
        <>
          <div className="composer-dock">
            <div className="script-shortcuts">
              {frontend?.helperScripts.flatMap(script => {
                if (!script.enabled || script.button?.enabled === false || !script.id) return [];
                const id = script.id;
                return (buttonOverrides.get(id) ?? script.button?.buttons ?? []).filter(button => button.visible).map((button, index) => (
                  <button key={JSON.stringify([id, button.name, index])} className="btn btn-xs" title={script.name}
                    disabled={!runtimeReady || Boolean(pendingSend) || sendingRef.current}
                    onClick={() => {
                      if (!runtimeReady || pendingSend || sendingRef.current) return;
                      runtimeRef.current?.clickButton(id, button.name);
                    }}>
                    {button.name}
                  </button>
                ));
              })}
            </div>
            {generationReceipt?.scope === proxyScope && (
              <details className="muted">
                <summary>最近一次副模型返回 · {generationReceipt.status ? `HTTP ${generationReceipt.status}` : '转发工具未返回'} · {generationReceipt.time}</summary>
                <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{generationReceipt.excerpt || '没有可显示的模型回复正文。'}</div>
              </details>
            )}
            <div className="composer-row">
              <textarea
                id="send_textarea"
                ref={composerRef}
                className="composer-input"
                placeholder={
                  canMessage
                    ? '请在本框内直接输入发送'
                    : readOnly
                      ? '只读预览中，重开面板并点「载入酒馆」即可编辑'
                      : '请从已有对话打开酒馆侧栏以发送消息'
                }
                value={composerText}
                disabled={!canMessage}
                onChange={(e) => {
                  composerTextRef.current = e.target.value;
                  setComposerText(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    sendTextToChat(composerTextRef.current);
                  }
                }}
              />
              <button
                id="send_but"
                className="btn btn-primary composer-send"
                disabled={!canMessage || Boolean(pendingSend)}
                style={{ opacity: composerText.trim() ? 1 : 0.65 }}
                onClick={() => sendTextToChat(composerRef.current?.value ?? composerTextRef.current)}
              >
                发送
              </button>
            </div>

            <div className="composer-toolbar">
              <div className="composer-toolbar-group">
                {activeCard && (data.chatSlots?.length ?? 0) > 0 && (
                  <select
                    className="input composer-tool-select"
                    style={{ minWidth: 96 }}
                    value={data.activeChatSlot || 'default'}
                    disabled={Boolean(pendingSend)}
                    onChange={(e) =>
                      callTool('story_app_switch_chat_slot', { slotId: e.target.value }).then(() =>
                        setStatusMsg('已切换至选定存档'),
                      )
                    }
                    title="切换该角色卡的历史聊天存档（旧记录全部保留）"
                  >
                    {(data.chatSlots ?? []).map((slot) => (
                      <option key={slot.slotId} value={slot.slotId}>
                        {slot.label}
                      </option>
                    ))}
                  </select>
                )}
                {activeCard && (
                  <button
                    className="btn composer-tool-btn"
                    disabled={Boolean(pendingSend)}
                    onClick={async () => {
                      await callTool('story_app_new_chat_slot', {});
                      setStatusMsg('已开启新存档（旧记录完好保留，随时可在下拉栏切回）');
                    }}
                    title="保留旧聊天记录，新建一个干净存档并重置初始状态"
                  >
                    + 新存档
                  </button>
                )}
                {activeCard && (
                  <label
                    className={`btn composer-tool-btn${pendingSend ? ' is-disabled' : ''}`}
                    title="导入 SillyTavern 导出的 .jsonl 聊天记录（当前存档非空时自动创建新存档，绝不覆盖旧记录）"
                  >
                    导入ST记录
                    <input
                      type="file"
                      accept=".jsonl,application/x-ndjson,text/plain"
                      disabled={Boolean(pendingSend)}
                      style={{ display: 'none' }}
                      onChange={handleImportChatHistory}
                    />
                  </label>
                )}
                <button
                  className="btn composer-tool-btn"
                  disabled={!canMessage || rollingBack || Boolean(pendingSend) || (data.storyTurns?.length ?? 0) === 0}
                  onClick={() => prepareReplay(data.storyTurns.at(-1))}
                  title={canMessage ? '撤回最新一楼并将原指令填回输入框，按 Enter 重发' : '在已绑定对话的可写酒馆中重发'}
                >
                  {rollingBack ? '撤回中...' : '↻ 重Roll本楼'}
                </button>
              </div>

              <div className="composer-toolbar-group">
                <select
                  className="input composer-tool-select"
                  aria-label="写作子智能体类型"
                  value={data.config.directorSubagentType ?? 'story-writer'}
                  disabled={Boolean(pendingSend) || enhancedConfirmBusy || subagentSwitching}
                  onChange={(e) => {
                    void handleSelectDirectorSubagent(e.target.value);
                  }}
                  title="切换写作子智能体（同步联动后台分析子体）：纯净默认版 / 加强破甲版 / 内置 self"
                >
                  <option value="story-writer">纯净子体</option>
                  <option value="story-writer-enhanced">加强破甲</option>
                  <option value="self">内置 self</option>
                </select>
                <button
                  className="btn composer-tool-btn"
                  onClick={() =>
                    callTool('story_app_update_config', {
                      enableRegexBeautify: !enableRegexBeautify,
                    })
                  }
                  title="切换全局、预设和角色卡的正则美化（已持久化）"
                >
                  {enableRegexBeautify ? '正则：开' : '正则：关'}
                </button>
              </div>
            </div>

            <div className="muted" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {statusMsg}
            </div>
          </div>
        </>
      )}

      <UserPersonas open={tab === 'personas'} request={requestPersonas} onSnapshot={onPersonaSnapshot}
        refresh={personaRefresh} pending={Boolean(pendingSend)} />

      {tab !== 'chat' && tab !== 'personas' && (
        <div className="main-scroll">
          {tab === 'cards' && (
            <div className="card-box">
              <div className="row">
                <strong>角色卡库（PNG V2/V3 & JSON）</strong>
                <label className="btn btn-primary">
                  + 导入
                  <input type="file" accept=".png,.json" hidden onChange={handleCardUpload} />
                </label>
              </div>
              <div className="muted">
                💡 在对话中发送 <code>/rp</code> 即可绑定单窗口导演模式（也可选择{' '}
                <strong>story-director</strong>
                ），在此一键切卡即刻生效。
              </div>
              <CharacterCardLibrary
                key={cardLibraryEpoch}
                cards={data.cards}
                avatarRefresh={cardAvatarRefresh}
                activeId={data.config.activeCardId}
                activateDisabled={regexBusy || Boolean(pendingSend)}
                deleteDisabled={regexBusy}
                loadAvatars={loadCardAvatars}
                requestFavorites={requestCardFavorites}
                onSelect={(id) => void callTool('story_app_update_config', { activeCardId: id })}
                onDelete={(id) => void callTool('story_app_delete_asset', { kind: 'card', id })}
              />

              {activeCard && renderRegexManager(
                `角色卡正则脚本（${activeCard.name}）`,
                { scope: 'card', targetId: activeCard.id },
                activeCard.regexRevision,
                activeCard.regexScripts,
              )}

              {activeCard && activeCard.helperScripts && activeCard.helperScripts.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div
                    className="section-header"
                    onClick={() => setShowCardHelperList((v) => !v)}
                  >
                    <span>
                      {showCardHelperList ? '▾' : '▸'} 角色卡助手脚本（{activeCard.name}）
                    </span>
                    <span className="muted">
                      {activeCard.helperScripts.filter((s) => s.enabled).length}/{activeCard.helperScripts.length}
                    </span>
                  </div>
                  {showCardHelperList && (
                    <div className="st-prompt-list">
                      {activeCard.helperScripts.map((s) => (
                        <div
                          key={s.index}
                          className={`st-prompt-row ${s.enabled ? '' : 'disabled'}`}
                        >
                          <div className="st-prompt-left">
                            <span className="st-star">⚙</span>
                            <span className="st-prompt-name" title={s.name}>
                              {s.name}
                            </span>
                            <span className="badge">{Math.max(1, Math.round(s.charLength / 1024))} KB</span>
                          </div>
                          <div className="st-prompt-right">
                            <label className="st-switch">
                              <input
                                type="checkbox"
                                checked={s.enabled}
                                onChange={(e) =>
                                  callTool('story_app_toggle_card_helper', {
                                    cardId: activeCard.id,
                                    index: s.index,
                                    enabled: e.target.checked,
                                  })
                                }
                              />
                              <span className="st-slider" />
                            </label>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {tab === 'presets' && (
            <div className="card-box">
              <div className="row">
                <strong>社区预设（Prompt Manager）</strong>
                <label className="btn btn-primary">
                  + 导入 JSON
                  <input type="file" accept=".json" hidden disabled={regexBusy} onChange={handlePresetUpload} />
                </label>
              </div>
              {data.presets.length > 0 && (
                <div className="row">
                  <select
                    className="input"
                    value={data.config.activePresetId ?? ''}
                    disabled={regexBusy}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        activePresetId: e.target.value || null,
                      })
                    }
                  >
                    <option value="">（不使用预设，仅角色卡默认拼装）</option>
                    {data.presets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}（{p.prompts.length} 条 / 正则 {p.regexCount}）
                      </option>
                    ))}
                  </select>
                  {activePreset && (
                    <button
                      className="btn btn-danger"
                      disabled={regexBusy}
                      onClick={() => callTool('story_app_delete_asset', { kind: 'preset', id: activePreset.id })}
                    >
                      删
                    </button>
                  )}
                </div>
              )}

              {pendingRegexImport?.scope === 'preset' && !pendingRegexImport.targetId && !activePreset && (
                <div className="regex-import-choice">
                  <div>已识别 <strong>{pendingRegexImport.fileName}</strong> 中的 {pendingRegexImport.count} 条正则。请先导入或激活一个预设，再选择导入方式。</div>
                  <div className="regex-manager-actions">
                    <button type="button" className="btn btn-xs" onClick={() => setPendingRegexImport(null)}>取消</button>
                  </div>
                </div>
              )}

              {renderRegexManager('全局正则脚本', { scope: 'global' }, data.globalRegexRevision, data.globalRegexScripts)}

              {data.globalHelperScripts && (
                <GlobalHelperManager
                  scripts={data.globalHelperScripts}
                  busy={regexBusy || !!data.panelPreview}
                  onImport={importGlobalHelpers}
                  onToggle={({ id, index }, enabled) => void runScriptMutation(async () => {
                    if (await callTool('story_app_toggle_global_helper', { id, index, enabled })) {
                      setStatusMsg(enabled ? '已启用全局助手。' : '已停用全局助手。');
                    }
                  })}
                  onDelete={({ id, index }) => void runScriptMutation(async () => {
                    if (await callTool('story_app_delete_global_helper', { id, index })) setStatusMsg('已移除全局助手。');
                  })}
                />
              )}

              {activePreset && (
                <>
                  <div className="muted">采样参数由 AGY 宿主托管。点击提示词名称可编辑正文。</div>

                  {renderRegexManager(
                    `预设正则脚本（${activePreset.name}）`,
                    { scope: 'preset', targetId: activePreset.id },
                    activePreset.regexRevision,
                    activePreset.regexScripts,
                  )}

                  {activePreset.helperScripts && activePreset.helperScripts.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div
                        className="section-header"
                        onClick={() => setShowPresetHelperList((v) => !v)}
                      >
                        <span>
                          {showPresetHelperList ? '▾' : '▸'} 预设助手脚本（Helper Scripts）
                        </span>
                        <span className="muted">
                          {activePreset.helperScripts.filter((s) => s.enabled).length}/{activePreset.helperScripts.length}
                        </span>
                      </div>
                      {showPresetHelperList && (
                        <div className="st-prompt-list">
                          {activePreset.helperScripts.map((s) => (
                            <div
                              key={s.index}
                              className={`st-prompt-row ${s.enabled ? '' : 'disabled'}`}
                            >
                              <div className="st-prompt-left">
                                <span className="st-star">⚙</span>
                                <span className="st-prompt-name" title={s.name}>
                                  {s.name}
                                </span>
                                <span className="badge">{Math.max(1, Math.round(s.charLength / 1024))} KB</span>
                              </div>
                              <div className="st-prompt-right">
                                <label className="st-switch">
                                  <input
                                    type="checkbox"
                                    checked={s.enabled}
                                    onChange={(e) =>
                                      callTool('story_app_toggle_preset_helper', {
                                        presetId: activePreset.id,
                                        index: s.index,
                                        enabled: e.target.checked,
                                      })
                                    }
                                  />
                                  <span className="st-slider" />
                                </label>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <input
                    className="input"
                    placeholder="搜索预设条目名称或 ID..."
                    value={presetSearch}
                    onChange={(e) => setPresetSearch(e.target.value)}
                  />
                  {groupedPresetSections.map((sec) => {
                    const collapsed = Boolean(collapsedSections[sec.id]);
                    const enabledInSec = sec.items.filter((i) => i.enabled).length;
                    return (
                      <div key={sec.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div
                          className="section-header"
                          onClick={() =>
                            setCollapsedSections((prev) => ({ ...prev, [sec.id]: !prev[sec.id] }))
                          }
                        >
                          <span>
                            {collapsed ? '▸' : '▾'} {sec.title}
                          </span>
                          <span className="muted">
                            {enabledInSec}/{sec.items.length}
                          </span>
                        </div>
                        {!collapsed && (
                          <div className="st-prompt-list">
                            {sec.items.map((item) => {
                              const estTokens =
                                item.charLength > 0 ? Math.max(1, Math.round(item.charLength / 2.5)) : 0;
                              const isEditingPrompt = editingPromptId === item.identifier;
                              return (
                                <div key={item.identifier}>
                                  <div className={`st-prompt-row ${item.enabled ? '' : 'disabled'}`}>
                                    <div
                                      className="st-prompt-left"
                                      style={{ cursor: item.marker ? 'default' : 'pointer' }}
                                      onClick={async () => {
                                        if (item.marker) return;
                                        if (isEditingPrompt) {
                                          setEditingPromptId(null);
                                          return;
                                        }
                                        const app = appRef.current;
                                        if (!app) return;
                                        const res = await callAppTool(app, 'story_app_get_preset_prompt', {
                                          presetId: activePreset.id,
                                          identifier: item.identifier,
                                        });
                                        const sc = res?.structuredContent as
                                          | { item?: { content: string; role: 'system' | 'user' | 'assistant' } }
                                          | undefined;
                                        if (sc?.item) {
                                          setEditingPromptId(item.identifier);
                                          setEditingPromptContent(sc.item.content);
                                          setEditingPromptRole(sc.item.role);
                                        }
                                      }}
                                    >
                                      <span className="st-star">{item.marker ? '▤' : '✳'}</span>
                                      <span className="st-prompt-name" title={item.identifier}>
                                        {item.name}
                                      </span>
                                      {item.marker ? <span className="badge">插槽</span> : null}
                                      {item.role !== 'system' ? <span className="badge">{item.role}</span> : null}
                                    </div>
                                    <div className="st-prompt-right">
                                      <label className="st-switch">
                                        <input
                                          type="checkbox"
                                          checked={item.enabled}
                                          onChange={(e) =>
                                            callTool('story_app_toggle_preset_prompt', {
                                              presetId: activePreset.id,
                                              identifier: item.identifier,
                                              enabled: e.target.checked,
                                            })
                                          }
                                        />
                                        <span className="st-slider" />
                                      </label>
                                      <span className="st-token-num">{estTokens > 0 ? estTokens : '-'}</span>
                                    </div>
                                  </div>
                                  {isEditingPrompt && (
                                    <div className="prompt-inline-editor">
                                      <div className="row">
                                        <span className="muted">角色（Role）</span>
                                        <select
                                          className="input"
                                          style={{ width: 120 }}
                                          value={editingPromptRole}
                                          onChange={(e) =>
                                            setEditingPromptRole(
                                              e.target.value as 'system' | 'user' | 'assistant',
                                            )
                                          }
                                        >
                                          <option value="system">system</option>
                                          <option value="user">user</option>
                                          <option value="assistant">assistant</option>
                                        </select>
                                      </div>
                                      <textarea
                                        className="textarea"
                                        style={{ minHeight: 120 }}
                                        value={editingPromptContent}
                                        onChange={(e) => setEditingPromptContent(e.target.value)}
                                      />
                                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                                        <button
                                          className="btn btn-xs"
                                          onClick={() => setEditingPromptId(null)}
                                        >
                                          取消
                                        </button>
                                        <button
                                          className="btn btn-xs btn-primary"
                                          onClick={async () => {
                                            const ok = await callTool('story_app_edit_preset_prompt', {
                                              presetId: activePreset.id,
                                              identifier: item.identifier,
                                              content: editingPromptContent,
                                              role: editingPromptRole,
                                            });
                                            if (ok) {
                                              setEditingPromptId(null);
                                              setStatusMsg(`已保存预设条目「${item.name}」`);
                                            }
                                          }}
                                        >
                                          保存条目
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          )}

          {tab === 'lorebooks' && (
            <div className="card-box">
              <div className="row">
                <strong>世界书（World Info）</strong>
                <label className="btn btn-primary">
                  + 导入 JSON
                  <input type="file" accept=".json" hidden onChange={handleLorebookUpload} />
                </label>
              </div>
              <div className="row">
                <span className="muted">AGY 冷却去重窗口（轮）</span>
                <input
                  type="number"
                  className="input"
                  style={{ width: 80 }}
                  min={0}
                  max={100}
                  value={data.config.cooldownTurns}
                  onChange={(e) =>
                    callTool('story_app_update_config', {
                      cooldownTurns: Math.max(0, Number(e.target.value) || 0),
                    })
                  }
                />
              </div>
              {activeCard && activeCard.hasEmbeddedLorebook && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <button
                    type="button"
                    className="section-header"
                    aria-expanded={showEmbeddedLore}
                    disabled={activeEmbeddedEdit?.locked}
                    onClick={() => {
                      setShowEmbeddedLore(value => !value);
                      setEditingEmbeddedLore(null);
                    }}
                  >
                    <span>
                      {showEmbeddedLore ? '▾' : '▸'} 角色卡自带世界书：{activeCard.embeddedLorebookName || activeCard.name}
                    </span>
                    <span className="muted">
                      {(activeCard.embeddedLorebookEntries ?? []).filter((e) => e.enabled).length}/{activeCard.embeddedLorebookCount}
                    </span>
                  </button>
                  {showEmbeddedLore && (
                    <div className="st-prompt-list">
                      {(activeCard.embeddedLorebookEntries ?? []).map(entry => {
                        const entryKey = entry.entryKey ?? entry.uid;
                        const entryName = entry.comment || `词条 #${entry.uid}`;
                        const selected = activeEmbeddedEdit?.entryKey === entryKey;
                        const target = { embeddedCardId: activeCard.id, entryKey };
                        return (
                          <div key={entryKey}>
                            <div className={`st-prompt-row${entry.enabled ? '' : ' disabled'}`}>
                              <button
                                type="button"
                                className="st-prompt-left worldbook-disclosure"
                                aria-label={`${selected ? '收起' : '编辑'} ${entryName}`}
                                aria-expanded={selected}
                                aria-controls={selected ? embeddedEditorId : undefined}
                                disabled={activeEmbeddedEdit?.locked}
                                onClick={() => setEditingEmbeddedLore(current => {
                                  if (current?.cardId === activeCard.id && current.locked) return current;
                                  return selected ? null : { cardId: activeCard.id, entryKey, locked: false };
                                })}
                              >
                                <span className="st-star" aria-hidden="true">{entry.constant ? '📌' : '🔑'}</span>
                                <span className="worldbook-disclosure-text">
                                  <span className="st-prompt-name" title={entryName}>{entryName}</span>
                                  <span className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {entry.constant ? '常驻词条（开局自动注入）' : `关键词：${entry.keys.slice(0, 4).join('、') || '无'}`}
                                  </span>
                                </span>
                                <span className="muted" aria-hidden="true" style={{ marginInlineStart: 'auto', flexShrink: 0 }}>{selected ? '收起' : '编辑'}</span>
                              </button>
                              <div className="st-prompt-right">
                                <label className="st-switch">
                                  <input
                                    type="checkbox"
                                    aria-label={`启用词条 ${entryName}`}
                                    checked={entry.enabled}
                                    disabled={selected}
                                    onChange={event => callTool('story_app_toggle_card_lore_entry', {
                                      cardId: activeCard.id, uid: entry.uid, entryKey, enabled: event.currentTarget.checked,
                                    })}
                                  />
                                  <span className="st-slider" />
                                </label>
                              </div>
                            </div>
                            {selected && (
                              <EmbeddedWorldbookEntryEditor
                                key={`${activeCard.id}:${entryKey}`}
                                id={embeddedEditorId}
                                entryKey={entryKey}
                                load={() => loadEditableWorldbook(target)}
                                save={(document, revision) => saveEmbeddedWorldbookEntry(activeCard, entryKey, document, revision)}
                                onClose={() => setEditingEmbeddedLore(null)}
                                onDraftStateChange={locked => setEditingEmbeddedLore(current => current?.cardId === activeCard.id &&
                                  current.entryKey === entryKey && current.locked !== locked ? { ...current, locked } : current)}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {data.lorebooks.length === 0 && !activeCard?.hasEmbeddedLorebook && (
                <div className="muted">暂未导入外部世界书（角色卡内嵌的 character_book 会自动生效）。</div>
              )}
              {data.lorebooks.map((book) => {
                const active = data.config.activeLorebookIds.includes(book.id);
                return (
                  <ExternalWorldbookEditor
                    key={book.id}
                    bookName={book.name}
                    summary={`共 ${book.entryCount} 条 · 常驻 ${book.constantCount} 条 · 深度 ${book.scanDepth}`}
                    active={active}
                    open={openExternalBookId === book.id}
                    onToggle={() => setOpenExternalBookId(id => id === book.id ? null : book.id)}
                    load={() => loadEditableWorldbook({ bookId: book.id })}
                    save={(document, revision) => saveExternalWorldbook(book, document, revision)}
                  >
                    <label className="st-switch">
                      <input
                        type="checkbox"
                        aria-label={`启用世界书 ${book.name}`}
                        checked={active}
                        onChange={(e) => {
                          const next = e.target.checked
                            ? [...data.config.activeLorebookIds, book.id]
                            : data.config.activeLorebookIds.filter((x) => x !== book.id);
                          callTool('story_app_update_config', { activeLorebookIds: next });
                        }}
                      />
                      <span className="st-slider" />
                    </label>
                    <button
                      className="btn btn-danger"
                      onClick={() => callTool('story_app_delete_asset', { kind: 'lorebook', id: book.id })}
                    >
                      删
                    </button>
                  </ExternalWorldbookEditor>
                );
              })}
            </div>
          )}

          {tab === 'memory' && (() => {
            const memCfg = resolveMemoryPluginConfig(data.config.memoryPlugin);
            const turns = data.storyTurns ?? [];
            const split = splitTurnsByRecentFloors(turns, memCfg.recentFullFloors);
            const summarizedIds = new Set(split.summarizedTurns.map((t) => t.turnId));
            const summarizedWithText = turns.filter((t) => Boolean(t.memorySummary?.trim())).length;
            const tableDbEnabled = Boolean(data.tableDbStatus?.config.enabled);
            const plotActive = Boolean(data.tableDbStatus?.plotPlannerEffectivelyActive);

            const patchMemory = (patch: Partial<MemoryPluginConfig>, msg?: string) =>
              callTool('story_app_update_config', { memoryPlugin: patch }).then(() => {
                if (msg) setStatusMsg(msg);
              });

            const updateTableDbConfig = async (payload: Record<string, unknown>, msg?: string) => {
              const app = appRef.current;
              if (!app) return;
              const res = await callAppTool(app, 'story_app_update_table_db_config', payload);
              const sc = res?.structuredContent as
                | { tableDbStatus?: TableDatabaseStatusSummary; analyzerStatus?: AnalyzerStatusSummary }
                | undefined;
              if (sc?.tableDbStatus || sc?.analyzerStatus) {
                setData((prev) =>
                  prev
                    ? {
                        ...prev,
                        ...(sc.tableDbStatus ? { tableDbStatus: sc.tableDbStatus } : {}),
                        ...(sc.analyzerStatus ? { analyzerStatus: sc.analyzerStatus } : {}),
                        ...(payload.enableDirectorMode ? { config: { ...prev.config, directorMode: true } } : {}),
                      }
                    : prev,
                );
              }
              setStatusMsg(msg || (res?.isError ? '配置保存失败' : '记忆库/规划配置已保存'));
            };

            return (
              <>
                <div className="card-box" style={{ padding: '8px 10px' }}>
                  <div className="row-actions" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <button
                      className={`btn btn-xs ${memorySubTab === 'window' ? 'btn-primary' : ''}`}
                      onClick={() => setMemorySubTab('window')}
                    >
                      🪟 滑动窗口与摘要{memCfg.enabled ? ' ●' : ''}
                    </button>
                    <button
                      className={`btn btn-xs ${memorySubTab === 'table_db' ? 'btn-primary' : ''}`}
                      onClick={() => {
                        setMemorySubTab('table_db');
                        const app = appRef.current;
                        if (app) {
                          void callAppTool(app, 'story_app_get_table_db_status', {}).then((res) => {
                            const sc = res?.structuredContent as { tableDbStatus?: TableDatabaseStatusSummary } | undefined;
                            if (sc?.tableDbStatus) {
                              setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                            }
                          });
                        }
                      }}
                    >
                      🗄️ 结构化数据库{tableDbEnabled ? ' ●' : ''}
                    </button>
                    <button
                      className={`btn btn-xs ${memorySubTab === 'plot_planner' ? 'btn-primary' : ''}`}
                      onClick={() => {
                        setMemorySubTab('plot_planner');
                        const app = appRef.current;
                        if (app && !data.tableDbStatus) {
                          void callAppTool(app, 'story_app_get_table_db_status', {}).then((res) => {
                            const sc = res?.structuredContent as { tableDbStatus?: TableDatabaseStatusSummary } | undefined;
                            if (sc?.tableDbStatus) {
                              setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                            }
                          });
                        }
                      }}
                    >
                      🎬 前置剧情规划 (QRF){plotActive ? ' ●' : ''}
                    </button>
                  </div>
                </div>

                {memorySubTab !== 'window' ? (
                  <TableDatabaseSettings
                    mode={memorySubTab}
                    status={data.tableDbStatus}
                    onSaveConfig={(payload) => updateTableDbConfig(payload)}
                    onRunFill={async (targetSheetKeys) => {
                      if (pendingSend) {
                        setStatusMsg('当前正在落笔生成正文，请等本轮完成后再手动触发填表');
                        return;
                      }
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(
                        app,
                        'story_app_run_table_db',
                        { ...(targetSheetKeys ? { targetSheetKeys } : {}) },
                        { timeout: 185_000 },
                      );
                      const sc = res?.structuredContent as
                        | {
                            result?: {
                              ok?: boolean;
                              mode?: string;
                              summary?: string;
                              triggerPlaceholder?: string;
                            };
                            tableDbStatus?: TableDatabaseStatusSummary;
                          }
                        | undefined;
                      if (sc?.tableDbStatus) {
                        setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                      }
                      if (sc?.result?.ok && sc.result.mode === 'subagent' && sc.result.triggerPlaceholder) {
                        try {
                          await app.sendMessage({
                            role: 'user',
                            content: [{ type: 'text', text: sc.result.triggerPlaceholder }],
                          });
                        } catch {
                          // fallback: user can trigger manually
                        }
                      }
                      setStatusMsg(sc?.result?.summary || '填表任务已触发');
                    }}
                    onMutateRow={async (payload) => {
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_mutate_table_db_row', payload);
                      const sc = res?.structuredContent as
                        | { result?: { message?: string }; tableDbStatus?: TableDatabaseStatusSummary }
                        | undefined;
                      if (sc?.tableDbStatus) {
                        setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                      }
                      setStatusMsg(sc?.result?.message || '表格已更新');
                    }}
                    onImportTemplate={async (payload) => {
                      const app = appRef.current;
                      if (!app) return false;
                      const res = await callAppTool(app, 'story_app_import_table_db_template', payload);
                      const sc = res?.structuredContent as
                        | { result?: { ok?: boolean; templateName?: string; error?: string }; tableDbStatus?: TableDatabaseStatusSummary }
                        | undefined;
                      if (sc?.tableDbStatus) {
                        setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                      }
                      const ok = Boolean(!res?.isError && sc?.result?.ok);
                      setStatusMsg(
                        ok
                          ? `模板已应用：${sc?.result?.templateName}`
                          : (sc?.result?.error || '模板导入失败'),
                      );
                      return ok;
                    }}
                    onExportTemplate={async (includeDataRows) => {
                      const app = appRef.current;
                      if (!app) return null;
                      const res = await callAppTool(app, 'story_app_export_table_db_template', { includeDataRows });
                      const sc = res?.structuredContent as { json?: string } | undefined;
                      setStatusMsg('已导出 shujuku 兼容模板 JSON');
                      return sc?.json ?? null;
                    }}
                    onRefresh={async () => {
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_get_table_db_status', {});
                      const sc = res?.structuredContent as { tableDbStatus?: TableDatabaseStatusSummary } | undefined;
                      if (sc?.tableDbStatus) {
                        setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                      }
                    }}
                  />
                ) : (
              <>
                <div className="card-box">
                  <div className="row" style={{ alignItems: 'center' }}>
                    <div>
                      <strong>🧠 滑动窗口与长期记忆</strong>
                      <div className="muted" style={{ marginTop: 2 }}>
                        发送上下文时仅最新 {memCfg.recentFullFloors} 楼喂完整正文，更早楼层按下方选定的长期记忆策略供给。
                      </div>
                    </div>
                    <button
                      className={`btn ${memCfg.enabled ? 'btn-primary' : ''}`}
                      onClick={() =>
                        patchMemory(
                          { enabled: !memCfg.enabled },
                          !memCfg.enabled ? '滑动窗口记忆已开启' : '滑动窗口记忆已关闭（恢复全量历史）',
                        )
                      }
                    >
                      {memCfg.enabled ? '● 窗口开关：已开启' : '○ 窗口开关：已关闭'}
                    </button>
                  </div>

                  <div className="row" style={{ marginTop: 8, gap: 6, alignItems: 'center' }}>
                    <span className="muted" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>窗口外长期记忆</span>
                    <select
                      className="input"
                      value={memCfg.longTermMode ?? 'light_summary'}
                      onChange={(e) => {
                        const nextMode = e.currentTarget.value as 'light_summary' | 'table_db_takeover' | 'hybrid_both';
                        void patchMemory({ longTermMode: nextMode }, '长期记忆策略已切换');
                      }}
                    >
                      <option value="light_summary">轻量小总结（主模型每轮附带 &lt;memory_summary&gt;）</option>
                      <option value="table_db_takeover">结构化数据库接管（推荐：已入库旧楼不再重复塞小总结）</option>
                      <option value="hybrid_both">双开并存（小总结 + 结构化数据库叠加）</option>
                    </select>
                  </div>

                  {memCfg.longTermMode === 'table_db_takeover' && !tableDbEnabled && (
                    <div
                      className="muted"
                      style={{
                        marginTop: 6,
                        padding: '5px 8px',
                        borderRadius: 6,
                        background: 'rgba(184, 134, 11, 0.14)',
                        fontSize: 12,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <span>⚠ 结构化数据库当前未开启，已自动降级为轻量小总结防失忆。</span>
                      <button
                        className="btn btn-xs btn-primary"
                        onClick={() => void updateTableDbConfig({ tableDatabase: { enabled: true } }, '已联动开启结构化数据库')}
                      >
                        一键开启结构化数据库
                      </button>
                    </div>
                  )}

                  <div className="mem-stats-bar">
                    <span>
                      当前存档：<strong>{split.totalFloors}</strong> 楼（{turns.length} 轮）
                    </span>
                    <span>
                      全量正文窗口：<strong>{memCfg.enabled ? split.fullFloorCount : split.totalFloors}</strong> 楼
                    </span>
                    <span>
                      摘要压缩：<strong>{memCfg.enabled ? split.summarizedFloorCount : 0}</strong> 楼
                    </span>
                    <span>
                      已有小总结：<strong>{summarizedWithText}/{turns.length}</strong> 轮
                    </span>
                  </div>
                </div>

                <div className="card-box">
                  <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
                    <div>
                      <strong>完整正文保留楼层数</strong>
                      <div className="muted">
                        玩家输入与 AI 正文各算 1 楼（例如 10 楼 = 最近 5 轮完整对话）
                      </div>
                    </div>
                    <div className="row-actions" style={{ alignItems: 'center', gap: 6 }}>
                      <input
                        type="number"
                        min={1}
                        max={200}
                        className="input"
                        style={{ width: 72, textAlign: 'center', padding: '4px 6px' }}
                        value={recentFloorsDraft}
                        onChange={(e) => setRecentFloorsDraft(e.target.value)}
                        onBlur={() => {
                          const v = parseInt(recentFloorsDraft, 10);
                          if (Number.isFinite(v)) {
                            const clamped = Math.max(1, Math.min(200, v));
                            setRecentFloorsDraft(String(clamped));
                            if (clamped !== memCfg.recentFullFloors) {
                              patchMemory({ recentFullFloors: clamped }, `完整正文窗口已设为最新 ${clamped} 楼`);
                            }
                          } else {
                            setRecentFloorsDraft(String(memCfg.recentFullFloors));
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        }}
                      />
                      <span className="muted">楼</span>
                    </div>
                  </div>
                  <div className="row-actions" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
                    {[6, 7, 8, 10, 12, 16, 20].map((n) => (
                      <button
                        key={n}
                        className={`btn btn-xs ${memCfg.recentFullFloors === n ? 'btn-primary' : ''}`}
                        onClick={() => patchMemory({ recentFullFloors: n }, `完整正文窗口已设为最新 ${n} 楼`)}
                      >
                        {n} 楼
                      </button>
                    ))}
                  </div>

                  <div className="row" style={{ alignItems: 'center', marginBottom: 8, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                    <div>
                      <strong>小总结目标字数</strong>
                      <div className="muted">提示词中建议模型每轮总结的字数（默认 200 字）</div>
                    </div>
                    <div className="row-actions" style={{ alignItems: 'center', gap: 6 }}>
                      {[120, 200, 300].map((len) => (
                        <button
                          key={len}
                          className={`btn btn-xs ${memCfg.summaryLengthHint === len ? 'btn-primary' : ''}`}
                          onClick={() => patchMemory({ summaryLengthHint: len })}
                        >
                          {len}字
                        </button>
                      ))}
                      <input
                        type="number"
                        min={50}
                        max={800}
                        step={20}
                        className="input"
                        style={{ width: 68, textAlign: 'center', padding: '4px 6px' }}
                        value={summaryLengthDraft}
                        onChange={(e) => setSummaryLengthDraft(e.target.value)}
                        onBlur={() => {
                          const v = parseInt(summaryLengthDraft, 10);
                          if (Number.isFinite(v)) {
                            const clamped = Math.max(50, Math.min(800, v));
                            setSummaryLengthDraft(String(clamped));
                            if (clamped !== memCfg.summaryLengthHint) {
                              patchMemory({ summaryLengthHint: clamped });
                            }
                          } else {
                            setSummaryLengthDraft(String(memCfg.summaryLengthHint));
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        }}
                      />
                    </div>
                  </div>

                  <div className="row" style={{ alignItems: 'center', paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                    <div>
                      <strong>正文阅读器内显示方式</strong>
                      <div className="muted">控制每楼末尾 <code>&lt;memory_summary&gt;</code> 在正文区的展示</div>
                    </div>
                    <div className="row-actions" style={{ gap: 6 }}>
                      <button
                        className={`btn btn-xs ${memCfg.summaryDisplayMode !== 'hide' ? 'btn-primary' : ''}`}
                        onClick={() => patchMemory({ summaryDisplayMode: 'fold' })}
                      >
                        折叠小条
                      </button>
                      <button
                        className={`btn btn-xs ${memCfg.summaryDisplayMode === 'hide' ? 'btn-primary' : ''}`}
                        onClick={() => patchMemory({ summaryDisplayMode: 'hide' })}
                      >
                        正文内隐藏
                      </button>
                    </div>
                  </div>

                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                    <div className="row" style={{ alignItems: 'center', marginBottom: 4 }}>
                      <strong>自定义摘要提示词（可选）</strong>
                      <button
                        className="btn btn-xs btn-primary"
                        onClick={() =>
                          patchMemory({ customPrompt: memoryPromptDraft }, '记忆摘要提示词已保存')
                        }
                      >
                        保存提示词
                      </button>
                    </div>
                    <div className="muted" style={{ marginBottom: 6 }}>
                      留空将使用内置标准中文约束（支持 <code>{'{{length}}'}</code> 占位符引用目标字数）。
                    </div>
                    <textarea
                      className="textarea"
                      style={{ minHeight: 68 }}
                      placeholder="留空则使用内置标准约束：要求模型在每轮末尾输出约 {{length}} 字的 <memory_summary>...</memory_summary> 客观剧情小总结。"
                      value={memoryPromptDraft}
                      onChange={(e) => setMemoryPromptDraft(e.target.value)}
                    />
                  </div>
                </div>

                <div className="card-box">
                  <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
                    <strong>📜 逐楼记忆时间线（{turns.length} 轮）</strong>
                    <span className="muted">可手动修改或为历史旧楼补写小总结</span>
                  </div>
                  {turns.length === 0 ? (
                    <div className="muted">当前存档还没有楼层记录，开始演绎后每轮摘要会自动汇总在这里。</div>
                  ) : (
                    <div className="mem-timeline">
                      {turns.map((t) => {
                        const isCompressed = memCfg.enabled && summarizedIds.has(t.turnId);
                        const isEditingMem = editingSummaryTurnId === t.turnId;
                        return (
                          <div key={t.turnId} className="mem-turn-item">
                            <div className="row" style={{ alignItems: 'center', marginBottom: 4 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <strong>#{t.index}</strong>
                                <span className={`mem-badge ${isCompressed ? 'compressed' : 'full'}`}>
                                  {isCompressed ? '已摘要压缩' : '全量正文窗口'}
                                </span>
                                {!t.memorySummary?.trim() && (
                                  <span className="mem-badge missing">待补写（自动摘录降级）</span>
                                )}
                              </div>
                              <div className="row-actions" style={{ gap: 4 }}>
                                {isEditingMem ? (
                                  <>
                                    <button
                                      className="btn btn-xs btn-primary"
                                      onClick={async () => {
                                        const ok = await callTool('story_app_edit_turn_summary', {
                                          turnId: t.turnId,
                                          memorySummary: editingSummaryDraft,
                                        });
                                        if (ok) {
                                          setEditingSummaryTurnId(null);
                                          setStatusMsg(`已保存第 #${t.index} 楼记忆摘要`);
                                        }
                                      }}
                                    >
                                      保存
                                    </button>
                                    <button
                                      className="btn btn-xs"
                                      onClick={() => setEditingSummaryTurnId(null)}
                                    >
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    className="btn btn-xs"
                                    onClick={() => {
                                      setEditingSummaryTurnId(t.turnId);
                                      setEditingSummaryDraft(t.memorySummary ?? '');
                                    }}
                                  >
                                    {t.memorySummary?.trim() ? '编辑' : '补写'}
                                  </button>
                                )}
                              </div>
                            </div>
                            {isEditingMem ? (
                              <textarea
                                className="textarea"
                                style={{ minHeight: 72 }}
                                placeholder="输入本楼约 200 字客观剧情小总结..."
                                value={editingSummaryDraft}
                                onChange={(e) => setEditingSummaryDraft(e.target.value)}
                              />
                            ) : (
                              <div className="mem-turn-text">
                                {t.memorySummary?.trim() || (
                                  <span className="muted">
                                    暂无独立摘要；超出全量窗口时将自动截取本楼精简要点喂给模型。
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
                )}
              </>
            );
          })()}

          {tab === 'state' && (
            <>
              {needsFrontend && (
                frontend ? (
                  <TavernFrontendHost
                    onApiProxy={handleApiProxy}
                    onExportFile={handleExportFile}
                    chatSlot={data.activeChatSlot}
                    activeGreetingIndex={greetingIndex}
                    frontend={frontend}
                    helperRuntimeReady={runtimeReady}
                    onRestartHelperRuntime={() => {
                      setRuntimeRevision((r) => r + 1);
                      setStatusMsg('已重启后台脚本运行环境');
                    }}
                    statData={data.statData ?? {}}
                    scopedVariables={activeScopedVars}
                    userName={data.config.userName || 'User'}
                    storyTurns={turnsWithCachedStat}
                    regexScripts={data.activeDisplayRegexScripts ?? []}
                    onSendSlashOrMessage={(txt) => sendTextToChat(txt)}
                    onUpdateStatData={handleSilentStatUpdate}
                    onGetWorldbook={handleGetWorldbook}
                    onReplaceWorldbook={handleReplaceWorldbook}
                    onMutateMessages={handleMutateMessages}
                    onScriptError={handleScriptError}
                  />
                ) : (
                  <div className="card-box">
                    <div className="row">
                      <div>
                        <strong>正在加载前端资源与助手脚本</strong>
                        <div className="muted">如果长时间没有响应，可重新加载。</div>
                      </div>
                      <button className="btn btn-primary" onClick={() => setFrontendRetry(n => n + 1)}>
                        重新加载
                      </button>
                    </div>
                  </div>
                )
              )}

              {scriptErrors.length > 0 && (
                <div className="card-box">
                  <details>
                    <summary className="row" style={{ cursor: 'pointer' }}>
                      <strong>⚠️ 助手脚本运行异常 ({scriptErrors.length})</strong>
                      <button
                        className="btn btn-xs"
                        onClick={(e) => {
                          e.preventDefault();
                          setScriptErrors([]);
                        }}
                      >
                        清空
                      </button>
                    </summary>
                    <div className="muted" style={{ marginTop: 6, fontSize: 12, lineHeight: 1.5 }}>
                      {scriptErrors.map((err, idx) => (
                        <div key={idx} style={{ marginBottom: 4, wordBreak: 'break-word' }}>
                          <code>[{err.at}] {err.scriptName}</code>：{err.message}
                        </div>
                      ))}
                    </div>
                  </details>
                </div>
              )}

              <div className="card-box">
                <div className="row">
                  <strong>MVU 变量树（stat_data）</strong>
                  {mvuSchemaCount > 0 && (
                    <span className="badge">MVU Zod Schema 已就绪 ({mvuSchemaCount})</span>
                  )}
                </div>
                <MvuTreeView data={data.statData ?? {}} />
              </div>

              <div className="card-box">
                <strong>基础状态栏</strong>
                <div className="muted">时辰：{data.sessionState.timeOfDay || '未记录'} · 地点：{data.sessionState.location || '未记录'}</div>
                <div className="muted">情绪：{data.sessionState.mood || '未记录'} · 好感：{data.sessionState.affection}</div>
                <div className="muted">衣着：{data.sessionState.outfit || '未记录'}</div>
                {data.sessionState.inventory.length > 0 && (
                  <div className="muted">背包：{data.sessionState.inventory.join('、')}</div>
                )}
                {data.sessionState.summary && (
                  <div className="muted">摘要：{data.sessionState.summary}</div>
                )}
              </div>

              <label className="card-box proxy-setting">
                <input type="checkbox" checked={Boolean(data.config.allowHostDomHelperMount)}
                  onChange={e => void callTool('story_app_update_config', { allowHostDomHelperMount: e.currentTarget.checked })} />
                允许助手脚本在正文下方挂载交互面板（全局生效，仅在信任已启用的脚本时开启）
              </label>

              <label className="card-box proxy-setting">
                <input type="checkbox" checked={pendingProxySetting ?? Boolean(data.config.allowExternalApiProxy)}
                  disabled={pendingProxySetting !== null}
                  onChange={async e => {
                    const enabled = e.currentTarget.checked;
                    setPendingProxySetting(enabled);
                    try { await callTool('story_app_update_config', { allowExternalApiProxy: enabled }); }
                    finally { setPendingProxySetting(null); }
                  }} />
                允许卡片脚本转发自定义外部模型 API（仅使用你在卡片中自填的第三方接口，不消耗 AGY 额度）
              </label>

              <PeriodicAnalyzerSettings
                status={data.analyzerStatus}
                onSaveConfig={async (payload) => {
                  const app = appRef.current;
                  if (!app) return;
                  const res = await callAppTool(app, 'story_app_update_analyzer_config', payload);
                  const sc = res?.structuredContent as
                    | { analyzerStatus?: AnalyzerStatusSummary; tableDbStatus?: TableDatabaseStatusSummary }
                    | undefined;
                  if (sc?.analyzerStatus || sc?.tableDbStatus) {
                    setData((prev) =>
                      prev
                        ? {
                            ...prev,
                            ...(sc.analyzerStatus ? { analyzerStatus: sc.analyzerStatus } : {}),
                            ...(sc.tableDbStatus ? { tableDbStatus: sc.tableDbStatus } : {}),
                          }
                        : prev,
                    );
                  }
                  setStatusMsg(res?.isError ? '周期分析配置保存失败' : '周期分析配置已保存');
                }}
                onRunTasks={async (params) => {
                  if (pendingSend) {
                    setStatusMsg('当前正在落笔生成正文，请等本轮完成后再手动触发后台分析');
                    return;
                  }
                  const app = appRef.current;
                  if (!app) return;
                  const res = await callAppTool(
                    app,
                    'story_app_run_analyzer',
                    params as Record<string, unknown>,
                    { timeout: 185_000 },
                  );
                  const sc = res?.structuredContent as
                    | {
                        result?: {
                          ok?: boolean;
                          mode?: string;
                          summary?: string;
                          triggerPlaceholder?: string;
                        };
                        analyzerStatus?: AnalyzerStatusSummary;
                      }
                    | undefined;
                  if (sc?.analyzerStatus) {
                    setData((prev) => (prev ? { ...prev, analyzerStatus: sc.analyzerStatus } : prev));
                  }
                  if (sc?.result?.ok && sc.result.mode === 'subagent' && sc.result.triggerPlaceholder) {
                    try {
                      await app.sendMessage({
                        role: 'user',
                        content: [{ type: 'text', text: sc.result.triggerPlaceholder }],
                      });
                      setStatusMsg(sc.result.summary || '已触发子智能体后台档案分析');
                    } catch {
                      setStatusMsg(
                        `${sc.result.summary || '已排队子智能体任务'}（请在主对话发送：${sc.result.triggerPlaceholder}）`,
                      );
                    }
                  } else {
                    setStatusMsg(sc?.result?.summary || (res?.isError ? '分析执行失败' : '分析执行完成'));
                  }
                }}
                onRollback={async () => {
                  const app = appRef.current;
                  if (!app) return;
                  const res = await callAppTool(app, 'story_app_rollback_analyzer', {});
                  const sc = res?.structuredContent as
                    | { analyzerStatus?: AnalyzerStatusSummary }
                    | undefined;
                  if (sc?.analyzerStatus) {
                    setData((prev) => (prev ? { ...prev, analyzerStatus: sc.analyzerStatus } : prev));
                  }
                  setStatusMsg(res?.isError ? '回滚失败：无可用快照' : '已回滚上一版动态档案快照');
                }}
                onFetchModels={async (params) => {
                  const app = appRef.current;
                  if (!app) return [];
                  const res = await callAppTool(
                    app,
                    'story_app_fetch_analyzer_models',
                    params as Record<string, unknown>,
                    { timeout: 35_000 },
                  );
                  const sc = res?.structuredContent as
                    | { ok?: boolean; models?: string[]; error?: string }
                    | undefined;
                  setStatusMsg(
                    sc?.ok
                      ? `已拉取 ${sc.models?.length ?? 0} 个可用模型`
                      : `拉取模型失败：${sc?.error || '请检查地址与密钥'}`,
                  );
                  return sc?.models ?? [];
                }}
                onUpdateEntry={async (params) => {
                  const app = appRef.current;
                  if (!app) return;
                  const res = await callAppTool(
                    app,
                    'story_app_update_analyzer_entry',
                    params as Record<string, unknown>,
                  );
                  const sc = res?.structuredContent as
                    | { analyzerStatus?: AnalyzerStatusSummary }
                    | undefined;
                  if (sc?.analyzerStatus) {
                    setData((prev) => (prev ? { ...prev, analyzerStatus: sc.analyzerStatus } : prev));
                  }
                  setStatusMsg(params.deleteEntry ? '已删除动态档案条目' : '动态档案条目已更新');
                }}
                onRefresh={async () => {
                  const app = appRef.current;
                  if (!app) return;
                  const res = await callAppTool(app, 'story_app_get_analyzer_status', {});
                  const sc = res?.structuredContent as
                    | { analyzerStatus?: AnalyzerStatusSummary }
                    | undefined;
                  if (sc?.analyzerStatus) {
                    setData((prev) => (prev ? { ...prev, analyzerStatus: sc.analyzerStatus } : prev));
                  }
                }}
                onEnableTableDb={async () => {
                  const app = appRef.current;
                  if (!app) return;
                  const res = await callAppTool(app, 'story_app_update_table_db_config', {
                    tableDatabase: { enabled: true },
                  });
                  const sc = res?.structuredContent as
                    | { tableDbStatus?: TableDatabaseStatusSummary; analyzerStatus?: AnalyzerStatusSummary }
                    | undefined;
                  if (sc?.tableDbStatus || sc?.analyzerStatus) {
                    setData((prev) =>
                      prev
                        ? {
                            ...prev,
                            ...(sc.tableDbStatus ? { tableDbStatus: sc.tableDbStatus } : {}),
                            ...(sc.analyzerStatus ? { analyzerStatus: sc.analyzerStatus } : {}),
                          }
                        : prev,
                    );
                  }
                  setStatusMsg('已一键开启结构化记忆数据库');
                }}
              />

              <SensitiveFilterSettings
                config={data.config.sensitiveWordFilter}
                onSave={async (patch, toast) => {
                  const ok = await callTool('story_app_update_config', {
                    sensitiveWordFilter: patch,
                  });
                  if (ok && toast) {
                    setStatusMsg(toast);
                  }
                }}
                onPreview={async (text, draftConfig) => {
                  const app = appRef.current;
                  if (!app) return null;
                  const res = await callAppTool(app, 'story_app_preview_sensitive_filter', {
                    text,
                    config: draftConfig,
                  });
                  const sc = res?.structuredContent as SensitiveFilterPreviewResult | undefined;
                  return sc ?? null;
                }}
              />

              <PromptPaddingSettings
                config={data.config.promptPadding}
                onSave={async (patch, toast) => {
                  const ok = await callTool('story_app_update_config', {
                    promptPadding: patch,
                  });
                  if (ok && toast) {
                    setStatusMsg(toast);
                  }
                }}
                onPreview={async (draftConfig) => {
                  const app = appRef.current;
                  if (!app) return null;
                  const res = await callAppTool(app, 'story_app_preview_prompt_padding', {
                    config: draftConfig,
                  });
                  const sc = res?.structuredContent as PromptPaddingPreviewResult | undefined;
                  return sc ?? null;
                }}
              />

              <ImBridgeSettings
                config={data.config.imBridge}
                status={data.imBridgeStatus}
                onSave={async (payload) => {
                  const ok = await callTool('story_app_update_im_bridge', payload as Record<string, unknown>);
                  if (ok) {
                    setStatusMsg('外部 IM 双向通道配置已保存');
                  }
                }}
                onTestSend={async () => {
                  const app = appRef.current;
                  if (!app) return;
                  const res = await callAppTool(app, 'story_app_im_test_send', {});
                  const sc = res?.structuredContent as
                    | { ok?: boolean; detail?: string; imBridgeStatus?: ImBridgeStatusSummary }
                    | undefined;
                  if (sc?.imBridgeStatus) {
                    setData((prev) => (prev ? { ...prev, imBridgeStatus: sc.imBridgeStatus } : prev));
                  }
                  setStatusMsg(sc?.detail ? `IM 测试：${sc.detail}` : res?.isError ? 'IM 测试发送失败' : 'IM 测试发送成功');
                }}
              />

              <div className="card-box">
                <div className="row">
                  <strong>外观与页面尺寸</strong>
                  <button
                    className="btn btn-xs"
                    onClick={() => {
                      setDraftUiScale(null);
                      setDraftFontSize(null);
                      setDraftLineHeight(null);
                      callTool('story_app_update_config', {
                        uiScale: 100,
                        proseFontSize: 14,
                        proseLineHeight: 1.7,
                        maxReadingWidth: 0,
                      });
                    }}
                  >
                    恢复默认
                  </button>
                </div>
                <div className="row">
                  <span className="muted">页面整体缩放：{uiScale}%</span>
                  <input
                    type="range"
                    min={80}
                    max={130}
                    step={5}
                    value={uiScale}
                    onChange={(e) => setDraftUiScale(Number(e.target.value))}
                    onPointerUp={() => {
                      if (draftUiScale !== null) {
                        const val = draftUiScale;
                        setDraftUiScale(null);
                        callTool('story_app_update_config', { uiScale: val });
                      }
                    }}
                    onKeyUp={() => {
                      if (draftUiScale !== null) {
                        const val = draftUiScale;
                        setDraftUiScale(null);
                        callTool('story_app_update_config', { uiScale: val });
                      }
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">正文字号：{proseFontSize}px</span>
                  <input
                    type="range"
                    min={12}
                    max={22}
                    step={1}
                    value={proseFontSize}
                    onChange={(e) => setDraftFontSize(Number(e.target.value))}
                    onPointerUp={() => {
                      if (draftFontSize !== null) {
                        const val = draftFontSize;
                        setDraftFontSize(null);
                        callTool('story_app_update_config', { proseFontSize: val });
                      }
                    }}
                    onKeyUp={() => {
                      if (draftFontSize !== null) {
                        const val = draftFontSize;
                        setDraftFontSize(null);
                        callTool('story_app_update_config', { proseFontSize: val });
                      }
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">正文行距：{proseLineHeight.toFixed(1)}</span>
                  <input
                    type="range"
                    min={1.4}
                    max={2.2}
                    step={0.1}
                    value={proseLineHeight}
                    onChange={(e) => setDraftLineHeight(Number(Number(e.target.value).toFixed(1)))}
                    onPointerUp={() => {
                      if (draftLineHeight !== null) {
                        const val = draftLineHeight;
                        setDraftLineHeight(null);
                        callTool('story_app_update_config', { proseLineHeight: val });
                      }
                    }}
                    onKeyUp={() => {
                      if (draftLineHeight !== null) {
                        const val = draftLineHeight;
                        setDraftLineHeight(null);
                        callTool('story_app_update_config', { proseLineHeight: val });
                      }
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">阅读版心宽度</span>
                  <select
                    className="input"
                    style={{ width: 150 }}
                    value={maxReadingWidth}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        maxReadingWidth: Number(e.target.value),
                      })
                    }
                  >
                    <option value={0}>自适应全宽</option>
                    <option value={720}>书卷窄版 (720px)</option>
                    <option value={860}>书卷标准 (860px)</option>
                    <option value={1000}>书卷宽版 (1000px)</option>
                  </select>
                </div>
              </div>

              <div className="card-box">
                <div className="row">
                  <strong>作者注释（Author&apos;s Note）</strong>
                  <label className="st-switch">
                    <input
                      type="checkbox"
                      checked={Boolean(data.config.authorsNoteEnabled)}
                      onChange={(e) =>
                        callTool('story_app_update_config', {
                          authorsNoteEnabled: e.target.checked,
                        })
                      }
                    />
                    <span className="st-slider" />
                  </label>
                </div>
                <div className="muted">
                  不改角色卡或预设原文，随时注入短期导演提醒/文风微调（自动置于历史楼层末尾，支持宏与 EJS）。
                </div>
                <textarea
                  className="textarea"
                  placeholder="例如：接下来几轮保持舒缓温馨的日常互动节奏，重点刻画细节与眼神交流..."
                  value={authorsNoteDraft}
                  onChange={(e) => setAuthorsNoteDraft(e.target.value)}
                  onBlur={() =>
                    callTool('story_app_update_config', { authorsNote: authorsNoteDraft })
                  }
                />
              </div>

              <div className="card-box">
                <strong>剧情渲染与世界书设置</strong>
                <div className="row">
                  <span className="muted">启用预设/角色卡正则美化（持久化）</span>
                  <label className="st-switch">
                    <input
                      type="checkbox"
                      checked={enableRegexBeautify}
                      onChange={(e) =>
                        callTool('story_app_update_config', {
                          enableRegexBeautify: e.target.checked,
                        })
                      }
                    />
                    <span className="st-slider" />
                  </label>
                </div>
                <div className="row">
                  <div>
                    <div>漏网未知标签兜底</div>
                    <div className="muted">
                      作者正则始终最先执行；仅当某自定义标签未被任何正则匹配时，按此策略兜底。
                    </div>
                  </div>
                  <select
                    className="input"
                    style={{ width: 130, flexShrink: 0 }}
                    value={unknownTagMode}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        unknownTagMode: e.target.value as 'fold' | 'keep' | 'hide',
                      })
                    }
                  >
                    <option value="fold">自动折叠（推荐）</option>
                    <option value="keep">原样保留</option>
                    <option value="hide">静默隐藏</option>
                  </select>
                </div>
                <div className="row">
                  <span className="muted">默认渲染最近楼层数（点击顶部按此步长加载更早楼层）</span>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 72 }}
                    min={2}
                    max={200}
                    step={1}
                    value={visibleFloorLimitDraft}
                    onChange={(e) => setVisibleFloorLimitDraft(e.target.value)}
                    onBlur={() => {
                      const v = parseInt(visibleFloorLimitDraft, 10);
                      if (Number.isFinite(v)) {
                        const clamped = Math.max(2, Math.min(200, v));
                        setVisibleFloorLimitDraft(String(clamped));
                        if (clamped !== visibleFloorLimit) {
                          callTool('story_app_update_config', { visibleFloorLimit: clamped });
                        }
                      } else {
                        setVisibleFloorLimitDraft(String(visibleFloorLimit));
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">世界书触发冷却回合（0 = 每次命中均触发）</span>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 72 }}
                    min={0}
                    max={50}
                    value={data.config.cooldownTurns}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        cooldownTurns: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                  />
                </div>
              </div>

              {activeCard && (data.chatSlots?.length ?? 0) > 0 && (
                <div className="card-box">
                  <div className="row">
                    <strong>多周目存档管理（{activeCard.name}）</strong>
                    <button
                      className="btn btn-xs btn-primary"
                      disabled={Boolean(pendingSend)}
                      onClick={async () => {
                        await callTool('story_app_new_chat_slot', {});
                        setStatusMsg('已开启新周目（旧周目记录完好保留）');
                      }}
                    >
                      + 开启新周目
                    </button>
                  </div>
                  {(data.chatSlots ?? []).map((slot) => {
                    const isCurrent = (data.activeChatSlot || 'default') === slot.slotId;
                    return (
                      <div key={slot.slotId} className="row">
                        <span className={isCurrent ? '' : 'muted'}>
                          {isCurrent ? '● ' : ''}
                          {slot.label}
                        </span>
                        <div style={{ display: 'flex', gap: 4 }}>
                          {!isCurrent && (
                            <button
                              className="btn btn-xs"
                              disabled={Boolean(pendingSend)}
                              onClick={() =>
                                callTool('story_app_switch_chat_slot', { slotId: slot.slotId })
                              }
                            >
                              切换
                            </button>
                          )}
                          {slot.slotId !== 'default' && (
                            <button
                              className="btn btn-xs btn-danger"
                              onClick={() =>
                                callTool('story_app_delete_chat_slot', { slotId: slot.slotId })
                              }
                            >
                              删档
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="card-box">
                <strong>运行架构（单窗口导演模式）</strong>
                <div className="row">
                  <div>
                    <div>单窗口导演模式（已启用 · 推荐默认 Agent + <code>/rp</code>）</div>
                    <div className="muted">
                      主窗口零注入、不刷屏左侧列表；每轮自动派发全新子智能体全量重拼上下文落笔，写完立即销毁。
                    </div>
                  </div>
                  <span className="mem-badge full" style={{ flexShrink: 0 }}>
                    {data.config.directorSubagentType === 'self'
                      ? '内置 self'
                      : data.config.directorSubagentType === 'story-writer-enhanced'
                        ? '加强版子智能体'
                        : 'story-writer'}
                  </span>
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  <div>
                    <div>写作子智能体类型</div>
                    <div className="muted">
                      默认使用插件纯净子智能体 <code>story-writer</code>（无破甲词、无编程助手系统提示干扰）；可选切换为加强版子智能体（同步联动写作与后台分析子体）或内置 <code>self</code>。
                    </div>
                  </div>
                  <select
                    className="input"
                    style={{ width: 'auto', minWidth: 210, flexShrink: 0 }}
                    value={data.config.directorSubagentType ?? 'story-writer'}
                    disabled={Boolean(pendingSend) || enhancedConfirmBusy || subagentSwitching}
                    onChange={(e) => {
                      void handleSelectDirectorSubagent(e.target.value);
                    }}
                  >
                    <option value="story-writer">插件 story-writer（默认 · 纯净隔离）</option>
                    <option value="story-writer-enhanced">插件 加强版子智能体（内置破甲词）</option>
                    <option value="self">内置 self（可选备选）</option>
                  </select>
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  <div>
                    <div>子智能体落盘方式</div>
                    <div className="muted">
                      默认使用「纯文本直出 + Stop 钩子自动落盘」：子智能体全程零工具调用，直接流式输出纯文本正文，由本地 Stop 钩子自动落盘至侧边栏再返回极简 1 行回执；也可随时切回经典 <code>story_commit_turn</code> 工具提交。
                    </div>
                  </div>
                  <select
                    className="input"
                    style={{ width: 'auto', minWidth: 210, flexShrink: 0 }}
                    value={data.config.writerCommitMode ?? 'plain_text_stop_hook'}
                    disabled={Boolean(pendingSend)}
                    onChange={async (e) => {
                      const nextMode =
                        e.target.value === 'mcp_tool'
                          ? 'mcp_tool'
                          : 'plain_text_stop_hook';
                      const ok = await callTool('story_app_update_config', {
                        writerCommitMode: nextMode,
                      });
                      setStatusMsg(
                        ok
                          ? nextMode === 'plain_text_stop_hook'
                            ? '已切换为「纯文本直出 + Stop 钩子自动落盘」（默认 · 零工具调用）'
                            : '已切换为「MCP 工具提交（story_commit_turn）」'
                          : '切换子智能体落盘方式失败',
                      );
                    }}
                  >
                    <option value="plain_text_stop_hook">纯文本直出 + Stop 钩子自动落盘（默认 · 零工具调用）</option>
                    <option value="mcp_tool">MCP 工具提交（经典 · story_commit_turn）</option>
                  </select>
                </div>
              </div>
            </>
          )}

          <div className="status-banner">{statusMsg}</div>
        </div>
      )}
    </div>
  );
}

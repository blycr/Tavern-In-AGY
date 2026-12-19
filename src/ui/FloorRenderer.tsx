import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { RegexScript } from '../core/types';
import { replyToApiProxy, type SandboxApiProxy } from './sandbox-api-proxy';
import type { SandboxExportHandler } from './export-bridge';
import {
  applyRegexScripts,
  closeDanglingCotTags,
  foldUnknownCustomTags,
  splitFloorSegments,
} from '../core/regex-engine';
import { extractMemorySummary, stripMemorySummaryTags } from '../core/memory-engine';
import {
  buildProseBeautifierSrcDoc,
  buildSandboxedSrcDoc,
  normalizeSandboxMessageOps,
  parseSlashCommandAction,
  type SandboxMessageMutator,
  type SandboxScopedVariables,
  proseTextToStMesHtml,
  type SandboxWorldbookEntry,
  type SandboxWorldbookSnapshot,
  type SandboxShimOptions,
  type SandboxStatUpdate,
} from './sandbox-shim';

interface FloorRendererProps {
  cardContext?: Pick<SandboxShimOptions, 'cardId' | 'chatSlot' | 'charData' | 'customExtensions'>;
  onApiProxy?: SandboxApiProxy;
  onExportFile?: SandboxExportHandler;
  narrative: string;
  displayNarrative?: string;
  messageId: number;
  depth: number;
  regexScripts: RegexScript[];
  enableRegex: boolean;
  proseBeautifierScripts?: Array<{ name: string; content: string }>;
  /** Limits active sandbox iframes to recent floors (default true) so expanding 50+ floors stays lightweight */
  allowSandboxIframe?: boolean;
  onActivateWidgets?: () => void;
  widgetsReady?: boolean;
  unknownTagMode?: 'fold' | 'keep' | 'hide';
  memorySummary?: string;
  memorySummaryDisplayMode?: 'fold' | 'hide';
  charName: string;
  userName: string;
  statData: Record<string, unknown>;
  scopedVariables?: SandboxScopedVariables;
  storyTurns?: Array<{ index: number; userMessage?: string; narrative: string; statData?: Record<string, unknown> }>;
  greetings?: string[];
  activeGreetingIndex?: number;
  worldbooks?: SandboxWorldbookSnapshot[];
  worldbookNames?: string[];
  charWorldbookName?: string | null;
  onSendMessage: (text: string) => void;
  onSetInput?: (text: string) => void;
  onUpdateStatData?: SandboxStatUpdate;
  onGetWorldbook?: (bookName: string) => Promise<{ found: boolean; entries: SandboxWorldbookEntry[] }>;
  onReplaceWorldbook?: (bookName: string, entries: SandboxWorldbookEntry[], allowEmpty?: boolean) => void;
  onSelectGreeting?: (index: number) => void;
  onMutateMessages?: SandboxMessageMutator;
}

function renderProseText(text: string, keyPrefix: string) {
  const paragraphs = text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  return (
    <div key={keyPrefix} className="story-prose">
      {paragraphs.map((p, i) => {
        const isDialogue =
          (p.startsWith('「') && p.endsWith('」')) ||
          (p.startsWith('『') && p.endsWith('』')) ||
          (p.startsWith('“') && p.endsWith('”')) ||
          p.startsWith('>');
        if (isDialogue) {
          return (
            <blockquote key={i} className="story-quote">
              {p.replace(/^>\s*/, '')}
            </blockquote>
          );
        }
        return <p key={i}>{p}</p>;
      })}
    </div>
  );
}

/**
 * Sandboxed inline iframe for HTML+CSS+JS regex widgets
 * (e.g. preset option cards, styled CoT panels, MVU status bars).
 * Strictly isolates CSS & JS per floor, auto-resizes height, bridges `triggerSlash` to side-pane direct chat,
 * and syncs `replaceVariables` / `insertOrAssignVariables` back to MVU state.
 */
function InlineRegexWidget({
  cardContext,
  onApiProxy,
  onExportFile,
  html,
  title,
  messageId,
  rawNarrative,
  charName,
  userName,
  statData,
  scopedVariables,
  storyTurns,
  greetings,
  activeGreetingIndex,
  worldbooks,
  worldbookNames,
  charWorldbookName,
  regexScripts,
  onSendMessage,
  onSetInput,
  onUpdateStatData,
  onGetWorldbook,
  onReplaceWorldbook,
  onSelectGreeting,
  onMutateMessages,
}: {
  cardContext?: FloorRendererProps['cardContext'];
  onApiProxy?: SandboxApiProxy;
  onExportFile?: SandboxExportHandler;
  html: string;
  title?: string;
  messageId: number;
  rawNarrative: string;
  charName: string;
  userName: string;
  statData: Record<string, unknown>;
  scopedVariables?: SandboxScopedVariables;
  storyTurns?: Array<{ index: number; userMessage?: string; narrative: string; statData?: Record<string, unknown> }>;
  greetings?: string[];
  activeGreetingIndex?: number;
  worldbooks?: SandboxWorldbookSnapshot[];
  worldbookNames?: string[];
  charWorldbookName?: string | null;
  regexScripts?: RegexScript[];
  onSendMessage: (text: string) => void;
  onSetInput?: (text: string) => void;
  onUpdateStatData?: SandboxStatUpdate;
  onGetWorldbook?: (bookName: string) => Promise<{ found: boolean; entries: SandboxWorldbookEntry[] }>;
  onReplaceWorldbook?: (bookName: string, entries: SandboxWorldbookEntry[], allowEmpty?: boolean) => void;
  onSelectGreeting?: (index: number) => void;
  onMutateMessages?: SandboxMessageMutator;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState<number>(120);
  const widgetId = useMemo(() => `w-${Math.random().toString(36).slice(2, 9)}`, []);

  useEffect(() => {
    const onMessage = (evt: MessageEvent) => {
      if (evt.source !== iframeRef.current?.contentWindow) return;
      const msg = evt.data;
      if (!msg || typeof msg !== 'object' || msg.widgetId !== widgetId) return;
      if (msg.type === 'tavern:apiProxy') {
        void replyToApiProxy(evt.source as Window, msg, onApiProxy);
      } else if (msg.type === 'tavern:exportFile' && typeof msg.filename === 'string' && typeof msg.content === 'string') {
        void onExportFile?.({
          filename: msg.filename,
          content: msg.content,
          encoding: msg.encoding === 'base64' ? 'base64' : 'utf8',
          mimeType: typeof msg.mimeType === 'string' ? msg.mimeType : undefined,
        });
      } else if (msg.type === 'tavern:resize' && typeof msg.height === 'number') {
        setHeight(Math.max(40, Math.min(12000, Math.ceil(msg.height) + 8)));
      } else if (msg.type === 'tavern:selectGreeting' && typeof msg.index === 'number') {
        onSelectGreeting?.(msg.index);
      } else if (msg.type === 'tavern:slash' && typeof msg.cmd === 'string') {
        const parsed = parseSlashCommandAction(msg.cmd);
        if (parsed?.action === 'selectGreeting' && typeof parsed.index === 'number') {
          onSelectGreeting?.(parsed.index);
        } else if (parsed?.action === 'setInput') {
          onSetInput?.(parsed.text);
        } else if (parsed?.action === 'send') {
          onSendMessage(parsed.text);
        } else {
          console.warn('[FloorRenderer] Unsupported slash command:', msg.cmd);
        }
      } else if (msg.type === 'tavern:updateStat' && msg.statData && typeof msg.statData === 'object') {
        onUpdateStatData?.(msg.statData as Record<string, unknown>, msg.scope);
      } else if (msg.type === 'tavern:worldbookGet' && typeof msg.requestId === 'string' && typeof msg.bookName === 'string') {
        const reqId = msg.requestId;
        const bName = msg.bookName;
        if (onGetWorldbook) {
          onGetWorldbook(bName).then((res) => {
            try {
              iframeRef.current?.contentWindow?.postMessage(
                { type: 'tavern:worldbookResponse', requestId: reqId, bookName: bName, found: res.found, entries: res.entries },
                '*',
              );
            } catch {
              // ignore
            }
          });
        } else {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { type: 'tavern:worldbookResponse', requestId: reqId, bookName: bName, found: false, entries: [] },
              '*',
            );
          } catch {
            // ignore
          }
        }
      } else if (msg.type === 'tavern:worldbookReplace' && typeof msg.bookName === 'string' && Array.isArray(msg.entries)) {
        onReplaceWorldbook?.(msg.bookName, msg.entries as SandboxWorldbookEntry[], Boolean(msg.allowEmpty));
      } else if (msg.type === 'tavern:mutateMessages' && typeof msg.requestId === 'string') {
        const requestId = msg.requestId;
        const ops = normalizeSandboxMessageOps(msg.ops);
        const reply = (results: Array<{ ok: boolean; reason?: string }>) => {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { type: 'tavern:mutateMessagesResult', requestId, results },
              '*',
            );
          } catch {
            // ignore
          }
        };
        if (!onMutateMessages) {
          reply(ops.map(() => ({ ok: false, reason: '宿主暂不支持楼层写回' })));
        } else if (ops.length === 0) {
          reply([]);
        } else {
          void onMutateMessages(ops).then(reply, (error) => {
            reply(ops.map(() => ({ ok: false, reason: String(error) })));
          });
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [widgetId, onSendMessage, onSetInput, onUpdateStatData, onGetWorldbook, onReplaceWorldbook, onSelectGreeting, onMutateMessages, onApiProxy, onExportFile]);

  // Push live stat updates into the mounted iframe without rebuilding srcDoc
  useEffect(() => {
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'tavern:statSync', statData },
        '*',
      );
    } catch {
      // ignore if iframe not yet ready
    }
  }, [statData]);

  useEffect(() => {
    if (!worldbooks) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'tavern:worldbookSync', worldbooks },
        '*',
      );
    } catch {
      // ignore
    }
  }, [worldbooks]);

  const srcDoc = useMemo(
    () =>
      buildSandboxedSrcDoc(html, {
        ...cardContext,
        widgetId,
        charName,
        userName,
        statData,
        scopedVariables,
        currentMessageId: messageId,
        currentNarrative: rawNarrative,
        greetings,
        activeGreetingIndex,
        storyTurns,
        worldbooks,
        worldbookNames,
        charWorldbookName,
        regexScripts,
      }),
    // Intentionally keep statData out of srcDoc deps so live updates flow via postMessage without flickering
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [html, widgetId, charName, userName, messageId, rawNarrative, greetings?.length, activeGreetingIndex, cardContext],
  );

  return (
    <div className="inline-widget-wrap">
      {title && <div className="inline-widget-label">{title}</div>}
      <iframe
        ref={iframeRef}
        title={title || 'Preset / Card Widget'}
        className="inline-widget-frame"
        sandbox="allow-scripts allow-same-origin allow-downloads"
        srcDoc={srcDoc}
        style={{ height }}
      />
    </div>
  );
}

/**
 * Isolated `sandbox="allow-scripts"` iframe for SillyTavern `#chat .mes .mes_text` prose beautifier scripts.
 * Omitting `allow-same-origin` ensures scripts cannot access outer React `window.parent.document`
 * and cleanly fall back to the local `#chat > .mes > .mes_block > .mes_text` stage.
 */
function SandboxedProseBlock({
  cardContext,
  onApiProxy,
  onExportFile,
  proseText,
  scripts,
  messageId,
  rawNarrative,
  charName,
  userName,
  statData,
  scopedVariables,
  storyTurns,
  greetings,
  activeGreetingIndex,
  regexScripts,
  onSendMessage,
  onSetInput,
  onUpdateStatData,
  onSelectGreeting,
}: {
  cardContext?: FloorRendererProps['cardContext'];
  onApiProxy?: SandboxApiProxy;
  onExportFile?: SandboxExportHandler;
  proseText: string;
  scripts: Array<{ name: string; content: string }>;
  messageId: number;
  rawNarrative: string;
  charName: string;
  userName: string;
  statData: Record<string, unknown>;
  scopedVariables?: SandboxScopedVariables;
  storyTurns?: Array<{ index: number; userMessage?: string; narrative: string; statData?: Record<string, unknown> }>;
  greetings?: string[];
  activeGreetingIndex?: number;
  regexScripts?: RegexScript[];
  onSendMessage: (text: string) => void;
  onSetInput?: (text: string) => void;
  onUpdateStatData?: SandboxStatUpdate;
  onSelectGreeting?: (index: number) => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState<number>(180);
  const widgetId = useMemo(() => `p-${Math.random().toString(36).slice(2, 9)}`, []);

  useEffect(() => {
    const onMessage = (evt: MessageEvent) => {
      if (evt.source !== iframeRef.current?.contentWindow) return;
      const msg = evt.data;
      if (!msg || typeof msg !== 'object' || msg.widgetId !== widgetId) return;
      if (msg.type === 'tavern:apiProxy') {
        void replyToApiProxy(evt.source as Window, msg, onApiProxy);
      } else if (msg.type === 'tavern:exportFile' && typeof msg.filename === 'string' && typeof msg.content === 'string') {
        void onExportFile?.({
          filename: msg.filename,
          content: msg.content,
          encoding: msg.encoding === 'base64' ? 'base64' : 'utf8',
          mimeType: typeof msg.mimeType === 'string' ? msg.mimeType : undefined,
        });
      } else if (msg.type === 'tavern:resize' && typeof msg.height === 'number') {
        setHeight(Math.max(60, Math.min(12000, Math.ceil(msg.height) + 12)));
      } else if (msg.type === 'tavern:selectGreeting' && typeof msg.index === 'number') {
        onSelectGreeting?.(msg.index);
      } else if (msg.type === 'tavern:slash' && typeof msg.cmd === 'string') {
        const parsed = parseSlashCommandAction(msg.cmd);
        if (parsed?.action === 'selectGreeting' && typeof parsed.index === 'number') {
          onSelectGreeting?.(parsed.index);
        } else if (parsed?.action === 'setInput') {
          onSetInput?.(parsed.text);
        } else if (parsed?.action === 'send') {
          onSendMessage(parsed.text);
        } else {
          console.warn('[FloorRenderer] Unsupported slash command:', msg.cmd);
        }
      } else if (msg.type === 'tavern:updateStat' && msg.statData && typeof msg.statData === 'object') {
        onUpdateStatData?.(msg.statData as Record<string, unknown>, msg.scope);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [widgetId, onSendMessage, onSetInput, onUpdateStatData, onSelectGreeting, onApiProxy, onExportFile]);

  useEffect(() => {
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'tavern:statSync', statData },
        '*',
      );
    } catch {
      // ignore if iframe not yet ready
    }
  }, [statData]);

  const scriptsKey = useMemo(() => scripts.map((s) => `${s.name}:${s.content.length}`).join('|'), [scripts]);

  const srcDoc = useMemo(
    () =>
      buildProseBeautifierSrcDoc(proseText, scripts, {
        cardId: cardContext?.cardId,
        chatSlot: cardContext?.chatSlot,
        widgetId,
        charName,
        userName,
        statData,
        scopedVariables,
        currentMessageId: messageId,
        currentNarrative: rawNarrative,
        greetings,
        activeGreetingIndex,
        storyTurns,
        regexScripts,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [proseText, scriptsKey, widgetId, charName, userName, messageId, rawNarrative, greetings?.length, activeGreetingIndex, cardContext?.cardId, cardContext?.chatSlot],
  );

  return (
    <div className="inline-widget-wrap">
      <iframe
        ref={iframeRef}
        title="Prose Beautifier"
        className="inline-widget-frame"
        sandbox="allow-scripts allow-downloads"
        srcDoc={srcDoc}
        style={{ height }}
      />
    </div>
  );
}

export function FloorRenderer({
  cardContext,
  onApiProxy,
  onExportFile,
  narrative,
  displayNarrative,
  messageId,
  depth,
  regexScripts,
  enableRegex,
  proseBeautifierScripts,
  allowSandboxIframe = true,
  onActivateWidgets,
  widgetsReady = true,
  unknownTagMode = 'fold',
  memorySummary,
  memorySummaryDisplayMode = 'fold',
  charName,
  userName,
  statData,
  scopedVariables,
  storyTurns,
  greetings,
  activeGreetingIndex,
  worldbooks,
  worldbookNames,
  charWorldbookName,
  onSendMessage,
  onSetInput,
  onUpdateStatData,
  onGetWorldbook,
  onReplaceWorldbook,
  onSelectGreeting,
  onMutateMessages,
}: FloorRendererProps) {
  const { cleanNarrative, resolvedSummary } = useMemo(() => {
    const healed = closeDanglingCotTags(narrative);
    const extracted = extractMemorySummary(healed);
    const displayText = enableRegex && displayNarrative !== undefined && displayNarrative !== narrative
      ? closeDanglingCotTags(displayNarrative)
      : healed;
    const cleaned = stripMemorySummaryTags(displayText);
    return {
      cleanNarrative: cleaned,
      resolvedSummary: (memorySummary && memorySummary.trim()) || extracted.summary || '',
    };
  }, [narrative, displayNarrative, enableRegex, memorySummary]);

  const { segments, readsVariables } = useMemo(() => {
    if (!enableRegex) {
      return { segments: [{ kind: 'text' as const, content: cleanNarrative }], readsVariables: false };
    }
    let readsVariables = false;

    // 1. Run display regexes in the supplied Global → Preset → Card order before generic tag handling.
    const afterRegex =
      regexScripts.length > 0
        ? applyRegexScripts(cleanNarrative, regexScripts, {
            placement: 2,
            target: 'display',
            depth,
            supplyMissingStatusPlaceholder: messageId > 0,
            macroCtx: {
              char: charName,
              user: userName,
              vars: {},
              get statData() {
                readsVariables = true;
                return statData;
              },
            },
          })
        : cleanNarrative;

    // 2. Generic post-regex fallback: unwrap prose containers (<content>/<narrative>),
    //    clean unconsumed empty placeholders (<StatusPlaceHolderImpl/>), and handle ANY
    //    unseen custom XML tag not matched by regexes according to unknownTagMode.
    const afterGenericFallback = foldUnknownCustomTags(afterRegex, unknownTagMode, displayNarrative !== undefined);
    if (unknownTagMode !== 'keep' && /<[A-Z][\w:-]*\s*\/>/.test(afterRegex) && !/<[A-Z][\w:-]*\s*\/>/.test(afterGenericFallback)) {
      const stripped = afterRegex.match(/<[A-Z][\w:-]*\s*\/>/g);
      if (stripped && stripped.length > 0) {
        console.debug('[FloorRenderer] Unconsumed custom placeholder stripped:', stripped.join(', '));
      }
    }

    // 3. Deterministic 3-way split (text / static html / CSS+JS sandboxed widget)
    return { segments: splitFloorSegments(afterGenericFallback), readsVariables };
  }, [cleanNarrative, displayNarrative, messageId, depth, regexScripts, enableRegex, unknownTagMode, charName, userName, statData]);

  useEffect(() => {
    if (allowSandboxIframe && !widgetsReady && (readsVariables || segments.some(seg =>
      seg.kind === 'widget' || (seg.kind === 'text' && enableRegex && proseBeautifierScripts?.length)))) {
      onActivateWidgets?.();
    }
  }, [allowSandboxIframe, widgetsReady, readsVariables, segments, enableRegex, proseBeautifierScripts, onActivateWidgets]);

  return (
    <div className="floor-segments">
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') {
          if (allowSandboxIframe && widgetsReady && enableRegex && proseBeautifierScripts && proseBeautifierScripts.length > 0) {
            return (
              <SandboxedProseBlock
                cardContext={cardContext}
                onApiProxy={onApiProxy}
                onExportFile={onExportFile}
                key={`prose-${idx}`}
                proseText={seg.content}
                scripts={proseBeautifierScripts}
                messageId={messageId}
                rawNarrative={cleanNarrative}
                charName={charName}
                userName={userName}
                statData={statData}
                scopedVariables={scopedVariables}
                storyTurns={storyTurns}
                greetings={greetings}
                activeGreetingIndex={activeGreetingIndex}
                regexScripts={regexScripts}
                onSendMessage={onSendMessage}
                onSetInput={onSetInput}
                onUpdateStatData={onUpdateStatData}
                onSelectGreeting={onSelectGreeting}
              />
            );
          }
          if (!enableRegex) return renderProseText(seg.content, `txt-${idx}`);
          return <div key={`txt-${idx}`} className="story-prose" dangerouslySetInnerHTML={{ __html: proseTextToStMesHtml(seg.content, true) }} />;
        }
        if (seg.kind === 'html') {
          return (
            <div
              key={`html-${idx}`}
              className="story-html-block"
              dangerouslySetInnerHTML={{ __html: seg.html }}
            />
          );
        }
        if (!allowSandboxIframe) {
          return onActivateWidgets && (
            <button key={`wid-skip-${idx}`} className="btn btn-xs" onClick={onActivateWidgets}>展开本楼组件</button>
          );
        }
        if (!widgetsReady) return null;
        return (
          <InlineRegexWidget
            cardContext={cardContext}
            onApiProxy={onApiProxy}
            onExportFile={onExportFile}
            key={`wid-${idx}`}
            html={seg.html}
            title={seg.title}
            messageId={messageId}
            rawNarrative={cleanNarrative}
            charName={charName}
            userName={userName}
            statData={statData}
            scopedVariables={scopedVariables}
            storyTurns={storyTurns}
            greetings={greetings}
            activeGreetingIndex={activeGreetingIndex}
            worldbooks={worldbooks}
            worldbookNames={worldbookNames}
            charWorldbookName={charWorldbookName}
            regexScripts={regexScripts}
            onSendMessage={onSendMessage}
            onSetInput={onSetInput}
            onUpdateStatData={onUpdateStatData}
            onGetWorldbook={onGetWorldbook}
            onReplaceWorldbook={onReplaceWorldbook}
            onSelectGreeting={onSelectGreeting}
            onMutateMessages={onMutateMessages}
          />
        );
      })}
      {!allowSandboxIframe && !widgetsReady && readsVariables && !segments.some(seg => seg.kind === 'widget') && (
        <button className="btn btn-xs" onClick={onActivateWidgets}>读取本楼变量</button>
      )}
      {resolvedSummary && memorySummaryDisplayMode !== 'hide' && (
        <details className="memory-summary-fold">
          <summary>记忆摘要 · {resolvedSummary.length} 字</summary>
          <div className="memory-summary-body">{resolvedSummary}</div>
        </details>
      )}
    </div>
  );
}

import crypto from 'node:crypto';
import type {
  CharacterCard,
  LiveCharacterState,
  Lorebook,
  Preset,
  ScriptInjectedPrompt,
  SessionRuntime,
  TavernConfig,
} from './types.js';
import { evaluateMacros, type MacroContext } from './macro-engine.js';
import {
  compareInChatDepthBlocks,
  compilePreset,
  type PositionedPromptBlock,
} from './preset-parser.js';
import { scanLorebooks } from './lorebook-engine.js';
import {
  applyMvuUpdates,
  extractInitVarFromLorebooks,
  extractInitVarFromText,
  mergeInitVarDefaults,
} from './mvu-engine.js';
import { renderEjsTemplate } from './ejs-engine.js';
import { buildMemoryPromptInstruction } from './memory-engine.js';
import { buildBopomofoFilterHint, filterSensitiveWordsToBopomofo } from './bopomofo-filter.js';
import { buildPromptPaddingBlock } from './prompt-padding.js';
import { resolveStoryKey } from './story-log.js';
import { buildUiTemplatePromptContract } from './ui-template-engine.js';

export function hashText(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
}

/**
 * Splits a large systemMessage into multiple UTF-8 byte-bounded chunks so that
 * Antigravity's per-step hook message cap (~24 KB) never truncates trailing
 * history turns, postHistoryText, or delivery instructions.
 * Benchmarked up to 25 x 20 KB (~500 KB / ~187k tokens) in a single hook stdout with 0 truncation.
 */
export function splitIntoInjectChunks(text: string, maxBytes = 20480): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) {
    return [trimmed];
  }

  const chunks: string[] = [];
  // First split by major section separators or paragraphs
  const paragraphs = trimmed.split(/(\n\n---\n\n|\n\n)/);
  let current = '';

  const pushCurrent = () => {
    const clean = current.trim();
    if (clean) chunks.push(clean);
    current = '';
  };

  const appendOversizedPiece = (piece: string) => {
    const lines = piece.split('\n');
    for (const line of lines) {
      const candidate = current ? `${current}\n${line}` : line;
      if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
        current = candidate;
        continue;
      }
      if (current) pushCurrent();
      if (Buffer.byteLength(line, 'utf8') <= maxBytes) {
        current = line;
        continue;
      }
      // Hard fallback: split very long single line safely along UTF-16 code points
      let buf = '';
      for (const ch of line) {
        if (Buffer.byteLength(buf + ch, 'utf8') > maxBytes) {
          if (buf.trim()) chunks.push(buf.trim());
          buf = ch;
        } else {
          buf += ch;
        }
      }
      current = buf;
    }
  };

  for (const part of paragraphs) {
    if (!part) continue;
    const candidate = current + part;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      current = candidate;
    } else {
      if (current.trim()) pushCurrent();
      if (Buffer.byteLength(part, 'utf8') <= maxBytes) {
        current = part.trimStart();
      } else {
        appendOversizedPiece(part.trim());
      }
    }
  }
  pushCurrent();
  return chunks;
}

export function formatCompactState(state: LiveCharacterState, charName: string): string {
  const lines: string[] = [`[Live RP State · ${charName}]`];
  if (state.timeOfDay) lines.push(`- Time: ${state.timeOfDay}`);
  if (state.location) lines.push(`- Location: ${state.location}`);
  if (state.mood) lines.push(`- Mood: ${state.mood}`);
  if (state.outfit) lines.push(`- Outfit: ${state.outfit}`);
  if (state.affection !== 0) lines.push(`- Affection: ${state.affection}`);
  if (state.inventory.length > 0) lines.push(`- Inventory: ${state.inventory.join(', ')}`);
  if (state.activeGoals.length > 0) lines.push(`- Active Goals: ${state.activeGoals.join('; ')}`);
  for (const [k, v] of Object.entries(state.customFields)) {
    if (v) lines.push(`- ${k}: ${v}`);
  }
  if (state.summary) lines.push(`- Recent Summary: ${state.summary}`);
  return lines.length > 1 ? lines.join('\n') : '';
}

export interface SessionStartBundle {
  systemMessage: string;
  variables: Record<string, string>;
  statData: Record<string, unknown>;
  stats: {
    staticChars: number;
    constantLorebookCount: number;
    initializedMvu: boolean;
  };
  /**
   * Lorebook entry keys (`${bookId}:${uid}`) that this bundle actually injected.
   * Callers must record these into `session.injectedLorebookTurns` so the immediately following
   * PreInvocation scan honors the cooldown instead of injecting the same entries a second time.
   */
  triggeredLorebookKeys: string[];
}

export function assembleSessionStart(params: {
  config: TavernConfig;
  card: CharacterCard;
  preset: Preset | null;
  lorebooks: Lorebook[];
  session: SessionRuntime;
  resumedStoryBlock?: string;
  recentTurnTexts?: string[];
  /** Current turn user input (Director Mode); placed strictly BEFORE Depth=0 blocks and Post-History Instructions */
  currentUserInput?: string;
  /** Dynamic prompt blocks injected by helper scripts (`injectPrompts`) before generation */
  scriptInjectedPrompts?: ScriptInjectedPrompt[];
  /** Optional QRF pre-generation plot plan guidance for this turn */
  plotPlanText?: string;
  /** Whether TableDB is currently enabled (suppresses redundant <memory_summary> contract in takeover mode) */
  tableDbEnabled?: boolean;
}): SessionStartBundle {
  const {
    config,
    card,
    preset,
    lorebooks,
    session,
    resumedStoryBlock,
    recentTurnTexts,
    currentUserInput,
    scriptInjectedPrompts,
    plotPlanText,
    tableDbEnabled,
  } = params;
  const allBooks = card.embeddedLorebook ? [card.embeddedLorebook, ...lorebooks] : lorebooks;
  const userName = config.userName || 'User';

  // Resolve active opening greeting (0 = firstMessage, 1..N = alternateGreetings)
  const activeSlot = config.activeChatSlots?.[card.id] || 'default';
  const storyKey = resolveStoryKey(card.id, activeSlot);
  const allGreetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
  const rawGreetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
  const greetingIdx = Math.max(0, Math.min(Math.max(0, allGreetings.length - 1), rawGreetingIdx));
  const selectedGreeting = allGreetings[greetingIdx] || card.firstMessage;

  // Initialize MVU stat_data from lorebook [initvar] + selected opening <initvar> / <update> when empty
  let statData: Record<string, unknown> = { ...(session.statData ?? {}) };
  let initializedMvu = false;
  if (Object.keys(statData).length === 0) {
    const initFromBooks = extractInitVarFromLorebooks(allBooks, userName, card.name);
    const initFromGreeting = selectedGreeting
      ? extractInitVarFromText(selectedGreeting, userName, card.name)
      : null;
    const baseInit =
      initFromBooks && initFromGreeting
        ? mergeInitVarDefaults(initFromBooks, initFromGreeting)
        : (initFromBooks ?? initFromGreeting);
    if (baseInit) {
      statData =
        selectedGreeting && /<update(?:variable)?>/i.test(selectedGreeting)
          ? applyMvuUpdates(baseInit, selectedGreeting, { userName, charName: card.name }).statData
          : baseInit;
      initializedMvu = true;
    }
  }

  const trimmedCurrentUserInput = currentUserInput?.trim() ?? '';
  const ctx: MacroContext = {
    char: card.name,
    user: userName,
    persona: config.userPersona,
    scenario: card.scenario,
    vars: { ...session.variables },
    statData,
    lastUserMessage: trimmedCurrentUserInput || undefined,
    lastMessage: trimmedCurrentUserInput || undefined,
  };

  const ejsRender = (raw: string): string =>
    renderEjsTemplate(raw, {
      statData,
      vars: ctx.vars,
      card,
      lorebooks: allBooks,
      userName,
    });

  const renderText = (raw: string): string => evaluateMacros(ejsRender(raw), ctx);

  const scan = scanLorebooks(allBooks, {
    recentMessages: recentTurnTexts ?? [],
    currentTurn: Math.max(1, session.turnCount + 1),
    cooldownTurns: config.cooldownTurns,
    injectedLorebookTurns: {},
  });

  // Merge constant + dynamically triggered lorebook entries and route every entry
  // to its exact SillyTavern / RP-Hub slot, sorted by insertion_order ascending.
  const allActiveLore = [...scan.constantBefore, ...scan.constantAfter, ...scan.triggered];
  const systemTopLore = allActiveLore
    .filter((x) => x.entry.position === 'system_top')
    .sort((a, b) => a.entry.order - b.entry.order);
  const beforeCharLore = allActiveLore
    .filter((x) => x.entry.position === 'before_char')
    .sort((a, b) => a.entry.order - b.entry.order);
  const afterCharLore = allActiveLore
    .filter((x) => x.entry.position === 'after_char')
    .sort((a, b) => a.entry.order - b.entry.order);
  const globalNoteLore = allActiveLore
    .filter((x) => x.entry.position === 'global_note')
    .sort((a, b) => a.entry.order - b.entry.order);
  const userTopLore = allActiveLore
    .filter((x) => x.entry.position === 'user_top')
    .sort((a, b) => a.entry.order - b.entry.order);
  const assistantTopLore = allActiveLore
    .filter((x) => x.entry.position === 'assistant_top')
    .sort((a, b) => a.entry.order - b.entry.order);
  const systemBottomLore = allActiveLore
    .filter((x) => x.entry.position === 'system_bottom')
    .sort((a, b) => a.entry.order - b.entry.order);
  const inChatLore = allActiveLore.filter((x) => x.entry.position === 'in_chat');

  // Render EJS per lorebook entry first so one malformed entry never breaks sibling entries in the same slot
  const renderEntryEjs = (content: string): string => (content.includes('<%') ? ejsRender(content) : content);
  const rawSystemTop = systemTopLore.map((x) => renderEntryEjs(x.entry.content)).filter((s) => s.trim()).join('\n');
  const rawWiBefore = beforeCharLore.map((x) => renderEntryEjs(x.entry.content)).filter((s) => s.trim()).join('\n');
  const rawWiAfter = afterCharLore.map((x) => renderEntryEjs(x.entry.content)).filter((s) => s.trim()).join('\n');
  const rawGlobalNote = globalNoteLore.map((x) => renderEntryEjs(x.entry.content)).filter((s) => s.trim()).join('\n');
  const rawUserTop = userTopLore.map((x) => renderEntryEjs(x.entry.content)).filter((s) => s.trim()).join('\n');
  const rawAssistantTop = assistantTopLore.map((x) => renderEntryEjs(x.entry.content)).filter((s) => s.trim()).join('\n');
  const rawSystemBottom = systemBottomLore.map((x) => renderEntryEjs(x.entry.content)).filter((s) => s.trim()).join('\n');

  const rawSlots = {
    worldInfoBefore: rawWiBefore,
    personaDescription: config.userPersona,
    charDescription: card.description,
    charPersonality: card.personality,
    scenario: card.scenario,
    worldInfoAfter: rawWiAfter,
    dialogueExamples: card.messageExample,
  };

  const parts: string[] = [];
  if (rawSystemTop) {
    parts.push(renderText(rawSystemTop));
  }
  const allDepthBlocks: PositionedPromptBlock[] = [];
  let deferredTrailingPostHistory = '';
  let depthSeq = 0;

  if (preset) {
    // Pass raw slots so compilePreset evaluates EJS + macros exactly once in true prompt_order
    const compiled = compilePreset(preset, ctx, rawSlots, { ejsRender });
    if (compiled.staticText) {
      parts.push(compiled.staticText);
    }
    if (config.enablePostHistoryInjection) {
      for (const blk of compiled.depthBlocks) {
        allDepthBlocks.push({ ...blk, seq: depthSeq++ });
      }
      if (compiled.trailingPostBlocks.length > 0) {
        deferredTrailingPostHistory = compiled.trailingPostBlocks.join('\n\n');
      }
    }
    Object.assign(ctx.vars, compiled.variables);
  } else {
    const wiBefore = renderText(rawWiBefore);
    const wiAfter = renderText(rawWiAfter);
    const charDesc = renderText(card.description);
    const charPers = renderText(card.personality);
    const scen = renderText(card.scenario);
    const ex = renderText(card.messageExample);
    if (wiBefore) parts.push(`[World Info]\n${wiBefore}`);
    if (card.systemPrompt) parts.push(renderText(card.systemPrompt));
    if (charDesc) parts.push(`[Character: ${card.name}]\n${charDesc}`);
    if (charPers) parts.push(`[Personality]\n${charPers}`);
    if (scen) parts.push(`[Scenario]\n${scen}`);
    if (config.userPersona) parts.push(`[User Persona: ${ctx.user}]\n${renderText(config.userPersona)}`);
    if (wiAfter) parts.push(`[Additional World Info]\n${wiAfter}`);
    if (ex) parts.push(`[Dialogue Examples]\n${ex}`);
    if (config.enablePostHistoryInjection && card.postHistoryInstructions.trim()) {
      deferredTrailingPostHistory = renderText(card.postHistoryInstructions).trim();
    }
  }

  // Render each `in_chat` lorebook entry individually (EJS -> Macro) and merge into the unified depth pool
  for (const item of inChatLore) {
    const rendered = renderText(item.entry.content).trim();
    if (!rendered) continue;
    allDepthBlocks.push({
      text: rendered,
      depth: item.entry.depth ?? 0,
      role: item.entry.role ?? 'system',
      order: item.entry.order,
      seq: depthSeq++,
    });
  }

  // Merge runtime script-injected prompts (e.g. Tavern Helper `injectPrompts` from pre-generation scripts)
  for (const [idx, prompt] of (scriptInjectedPrompts ?? []).entries()) {
    if (!prompt || prompt.position === 'none') continue;
    const text = typeof prompt.content === 'string' ? prompt.content.trim() : '';
    if (!text) continue;
    if (prompt.position === 'before_char') {
      parts.unshift(text);
    } else if (prompt.position === 'after_char') {
      parts.push(text);
    } else {
      allDepthBlocks.push({
        text,
        depth: typeof prompt.depth === 'number' && Number.isFinite(prompt.depth) ? prompt.depth : 0,
        role: prompt.role === 'user' || prompt.role === 'assistant' ? prompt.role : 'system',
        order: 10000 + idx,
        seq: depthSeq++,
      });
    }
  }

  // Split unified In-Chat depth blocks around [Current Turn User Input] per official SillyTavern spec:
  // - Depth >= 1: injected BEFORE the latest user message (depth desc -> user/assistant/system -> order asc)
  // - Depth = 0:  injected AFTER the latest user message (user/assistant/system -> order asc)
  const preUserDepthBlocks = allDepthBlocks
    .filter((b) => b.depth >= 1)
    .sort(compareInChatDepthBlocks);
  const postUserDepthBlocks = allDepthBlocks
    .filter((b) => b.depth <= 0)
    .sort(compareInChatDepthBlocks);

  // 1. Opening Scene (#0) + Prior Story History (turns up to second-to-last message)
  if (selectedGreeting) {
    parts.push(
      `[Turn #0 · Opening Scene (${card.name}) — Already Shown to ${ctx.user}; Continue Directly From Here]\n${renderText(selectedGreeting)}`,
    );
  }

  if (resumedStoryBlock && resumedStoryBlock.trim()) {
    parts.push(resumedStoryBlock.trim());
  }

  // 2. Depth >= 1 In-Chat injections (World Info @D>=1 + Preset @D>=1), live state, and Author's Note
  if (preUserDepthBlocks.length > 0) {
    parts.push(preUserDepthBlocks.map((b) => b.text).join('\n'));
  }

  const compactState = formatCompactState(session.state, card.name);
  if (compactState) {
    parts.push(compactState);
  }

  // SillyTavern-style Author's Note (short-term steering without editing card/preset) + RP-Hub global_note lorebook slot
  if (rawGlobalNote) {
    parts.push(renderText(rawGlobalNote));
  }
  if (config.authorsNoteEnabled && config.authorsNote?.trim()) {
    parts.push(`[Author's Note]\n${renderText(config.authorsNote.trim())}`);
  }

  // Optional QRF pre-generation plot guidance (only present when Plot Planner ran for this turn)
  if (plotPlanText && plotPlanText.trim()) {
    parts.push(`[Director Plot Guidance]\n${plotPlanText.trim()}`);
  }

  // 3. RP-Hub `user_top` slot + [Current Turn User Input] — strictly BEFORE Depth=0 injections and Post-History Instructions
  if (rawUserTop) {
    parts.push(renderText(rawUserTop));
  }
  if (trimmedCurrentUserInput) {
    parts.push(`[Current Turn User Input]\n${trimmedCurrentUserInput}`);
  }

  // 4. Depth = 0 In-Chat injections (World Info @D0 + Preset @D0), sorted by Role (user -> assistant -> system) + order asc
  if (postUserDepthBlocks.length > 0) {
    parts.push(postUserDepthBlocks.map((b) => b.text).join('\n'));
  }

  // 4b. RP-Hub `assistant_top` slot (high-priority output protocol rules anchored right before reply)
  if (rawAssistantTop) {
    parts.push(renderText(rawAssistantTop));
  }

  // 5. Relative blocks below `chatHistory` (Post-History Instructions / JB / Assistant Prefill) — true tail anchor
  if (deferredTrailingPostHistory) {
    parts.push(deferredTrailingPostHistory);
  }

  if (rawSystemBottom) {
    parts.push(renderText(rawSystemBottom));
  }

  // Optional RP-Hub declarative UI template update contract (only when active card defines enabled templates)
  const uiTemplateContract = card.uiTemplates?.length
    ? buildUiTemplatePromptContract(card.uiTemplates, session.uiTemplateStatesByStoryKey?.[storyKey])
    : '';
  if (uiTemplateContract) {
    parts.push(uiTemplateContract);
  }

  // Optional Memory Plugin contract: instruct the model to append a concise ~200-char <memory_summary>
  const memoryContract = buildMemoryPromptInstruction(config.memoryPlugin, {
    tableDbEnabled: Boolean(tableDbEnabled),
  });
  session.memoryContractInjected = Boolean(memoryContract);
  if (memoryContract) {
    parts.push(memoryContract);
  }

  const usePlainTextStopDelivery =
    config.directorMode !== false &&
    Boolean(session.isWriterSubagent) &&
    (config.writerCommitMode ?? 'plain_text_stop_hook') === 'plain_text_stop_hook';
  const deliveryBlock = usePlainTextStopDelivery
    ? [
        '[Story Panel Delivery]',
        '1. 当前处于纯净互动小说创作模式，请严格以本会话注入的角色卡、风格预设、世界观词条与近期剧情为准直接落笔（忽略宿主默认的编程助手排版、文件链接、全局人设或“先呈报后执行”等工程规则，无需向用户请示确认）。',
        '2. 本轮已启用「纯文本直出 + Stop 钩子自动落盘」模式：全程严禁调用任何工具（不要调用 `story_commit_turn`、文件、终端或搜索等任何工具）。',
        '3. 构思时仅在内部思考块简短梳理要点，不要在思考块里预写正文；随后直接以正常纯文本完整输出本轮全部内容（包括预设要求的起始标签、正文、`<update>` / `<StatusPlaceHolderImpl/>`、选项与 `<memory_summary>`）。',
        '4. 纯文本输出结束后，本地 Stop 钩子会自动将正文落盘至侧边栏并提示你回复 1 行极简楼层回执；届时请不要重复正文、不要调用任何工具，仅按要求回复那 1 行即可。',
      ].join('\n')
    : [
        '[Story Panel Delivery]',
        '1. 当前处于纯净互动小说创作模式，请严格以本会话注入的角色卡、风格预设、世界观词条与近期剧情为准直接落笔（忽略宿主默认的编程助手排版、文件链接、全局人设或“先呈报后执行”等工程规则，无需向用户请示确认）。',
        '2. 除 `story_commit_turn`（及按需 `story_search_lorebook`）外不要调用任何文件、终端或搜索等开发工具；下方已给出完整调用参数，无需先 `read_file` 读取 `story_commit_turn.json` 等 schema 文件，直接调用即可。',
        '3. 本轮所有输出内容（包括预设要求的起始标签、思考块、正文、`<update>` / `<StatusPlaceHolderImpl/>`、选项与 `<memory_summary>`）均直接写入 `call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="story_commit_turn", Arguments={"narrative": "...", "userMessage": "...", "location": "...", "timeOfDay": "...", "mood": "...", "outfit": "...", "summary": "..."})` 的 `narrative` 参数内完整提交至侧边栏。构思时仅在内部思考块简短梳理要点，不在思考块里预写正文，正文直接在 `story_commit_turn.narrative` 里一次性落笔。',
        '4. 待 `story_commit_turn` 返回成功后，仅回复一行简短楼层索引（如：`✦ 第 #N 楼已落笔至侧边栏（地点 · 情绪）`）。',
      ].join('\n');

  const assembledContent = parts.filter((p) => p.trim().length > 0).join('\n\n---\n\n');
  const filteredContent = filterSensitiveWordsToBopomofo(
    assembledContent,
    config.sensitiveWordFilter,
  );
  const bopomofoHint =
    filteredContent.hitCount > 0 ? buildBopomofoFilterHint(config.sensitiveWordFilter) : '';
  const paddingBlock = buildPromptPaddingBlock(config.promptPadding).block;
  const systemMessage = [paddingBlock, filteredContent.text, bopomofoHint, deliveryBlock]
    .filter((p) => p.trim().length > 0)
    .join('\n\n---\n\n');

  return {
    systemMessage,
    variables: { ...ctx.vars },
    statData,
    stats: {
      staticChars: systemMessage.length,
      constantLorebookCount: scan.constantBefore.length + scan.constantAfter.length,
      initializedMvu,
    },
    triggeredLorebookKeys: scan.triggered.map((x) => x.entryKey),
  };
}

export interface PreInvocationBundle {
  systemMessage: string;
  triggeredLorebookKeys: string[];
  skippedByCooldown: string[];
  injectedPostHistory: boolean;
  injectedState: boolean;
  stateHash: string;
  variables: Record<string, string>;
}

export function assemblePreInvocation(params: {
  config: TavernConfig;
  card: CharacterCard;
  preset: Preset | null;
  lorebooks: Lorebook[];
  session: SessionRuntime;
  recentMessages: string[];
  scriptInjectedPrompts?: ScriptInjectedPrompt[];
  /** Whether TableDB is currently active (keeps memory contract suppressed in takeover mode) */
  tableDbEnabled?: boolean;
}): PreInvocationBundle {
  const {
    config,
    card,
    preset,
    lorebooks,
    session,
    recentMessages,
    scriptInjectedPrompts,
    tableDbEnabled,
  } = params;
  const allBooks = card.embeddedLorebook ? [card.embeddedLorebook, ...lorebooks] : lorebooks;
  const nextTurn = session.turnCount + 1;

  const statData = { ...(session.statData ?? {}) };
  const userName = config.userName || 'User';

  const lastUserMessage = recentMessages[recentMessages.length - 1] ?? '';
  const lastCharMessage = recentMessages.length >= 2 ? recentMessages[recentMessages.length - 2] ?? '' : '';

  const ctx: MacroContext = {
    char: card.name,
    user: userName,
    persona: config.userPersona,
    scenario: card.scenario,
    vars: { ...session.variables },
    statData,
    lastUserMessage,
    lastCharMessage,
    lastMessage: lastUserMessage || lastCharMessage,
    lastMessageId: nextTurn,
    original: card.postHistoryInstructions,
  };

  const ejsRender = (raw: string): string =>
    renderEjsTemplate(raw, {
      statData,
      vars: ctx.vars,
      card,
      lorebooks: allBooks,
      userName,
    });

  const renderText = (raw: string): string => evaluateMacros(ejsRender(raw), ctx);

  const parts: string[] = [];

  // L2: Dynamic World Info with cooldown deduplication
  const scan = scanLorebooks(allBooks, {
    recentMessages,
    currentTurn: nextTurn,
    cooldownTurns: config.cooldownTurns,
    injectedLorebookTurns: session.injectedLorebookTurns,
  });

  if (scan.triggered.length > 0) {
    const loreText = scan.triggered
      .map((item) => `[Lore: ${item.entry.comment}]\n${renderText(item.entry.content)}`)
      .join('\n\n');
    parts.push(`[Triggered World Info]\n${loreText}`);
  }

  // L3a: Optional periodic post-history refresh (0 = pinned once in SessionStart for max KV cache & zero redundancy)
  let injectedPostHistory = false;
  const shouldRefreshPostHistory =
    config.enablePostHistoryInjection &&
    config.postHistoryRefreshInterval > 0 &&
    nextTurn - session.lastPostHistoryTurn >= config.postHistoryRefreshInterval;

  if (shouldRefreshPostHistory) {
    if (preset) {
      const compiled = compilePreset(preset, ctx, {}, { ejsRender });
      Object.assign(ctx.vars, compiled.variables);
      if (compiled.postHistoryText.trim()) {
        parts.push(compiled.postHistoryText.trim());
        injectedPostHistory = true;
      }
    } else if (card.postHistoryInstructions.trim()) {
      parts.push(renderText(card.postHistoryInstructions).trim());
      injectedPostHistory = true;
    }
  }

  // L3b: Compact live state anchor (only if state changed)
  const compactState = formatCompactState(session.state, card.name);
  const stateHash = hashText(compactState);
  let injectedState = false;
  if (compactState && stateHash !== session.lastStateInjectedHash) {
    parts.push(compactState);
    injectedState = true;
  }

  // L3c: If memory plugin was toggled on mid-session (non-director mode), inject contract once
  const memContract = buildMemoryPromptInstruction(config.memoryPlugin, {
    tableDbEnabled: Boolean(tableDbEnabled),
  });
  if (memContract && !session.memoryContractInjected) {
    parts.push(memContract);
    session.memoryContractInjected = true;
  } else if (!memContract && session.memoryContractInjected) {
    session.memoryContractInjected = false;
  }

  // L3d: Runtime helper-script injected prompts (e.g. `injectPrompts` from pre-generation scripts)
  for (const prompt of scriptInjectedPrompts ?? []) {
    if (!prompt || prompt.position === 'none') continue;
    const text = typeof prompt.content === 'string' ? prompt.content.trim() : '';
    if (text) parts.push(text);
  }

  const rawPreMessage = parts.filter(Boolean).join('\n\n');
  const filteredPre = filterSensitiveWordsToBopomofo(rawPreMessage, config.sensitiveWordFilter);
  const preBopomofoHint =
    filteredPre.hitCount > 0 ? buildBopomofoFilterHint(config.sensitiveWordFilter) : '';

  return {
    systemMessage: [filteredPre.text, preBopomofoHint].filter(Boolean).join('\n\n'),
    triggeredLorebookKeys: scan.triggered.map((x) => x.entryKey),
    skippedByCooldown: scan.skippedByCooldown,
    injectedPostHistory,
    injectedState,
    stateHash,
    variables: { ...ctx.vars },
  };
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { RpHubUiTemplate } from '../core/types';
import { renderUiTemplateString } from '../core/ui-template-engine';
import { buildSandboxedSrcDoc, parseSlashCommandAction, type SandboxShimOptions } from './sandbox-shim';

interface UiTemplateFrameProps {
  template: RpHubUiTemplate;
  variables: Record<string, unknown>;
  cardContext?: Pick<SandboxShimOptions, 'cardId' | 'chatSlot' | 'charData' | 'customExtensions'>;
  charName: string;
  userName: string;
  onSendMessage: (text: string) => void;
  onSetInput?: (text: string) => void;
}

function UiTemplateFrame({
  template,
  variables,
  cardContext,
  charName,
  userName,
  onSendMessage,
  onSetInput,
}: UiTemplateFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState<number>(120);
  const widgetId = useMemo(() => `uit-${template.id}-${Math.random().toString(36).slice(2, 7)}`, [template.id]);

  useEffect(() => {
    const onMessage = (evt: MessageEvent) => {
      if (evt.source !== iframeRef.current?.contentWindow) return;
      const msg = evt.data;
      if (!msg || typeof msg !== 'object' || msg.widgetId !== widgetId) return;
      if (msg.type === 'tavern:resize' && typeof msg.height === 'number') {
        setHeight(Math.max(40, Math.min(12000, Math.ceil(msg.height) + 8)));
      } else if (msg.type === 'tavern:slash' && typeof msg.cmd === 'string') {
        const parsed = parseSlashCommandAction(msg.cmd);
        if (parsed?.action === 'setInput') {
          onSetInput?.(parsed.text);
        } else if (parsed?.action === 'send') {
          onSendMessage(parsed.text);
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [widgetId, onSendMessage, onSetInput]);

  const renderedHtml = useMemo(
    () => renderUiTemplateString(template.htmlTemplate, variables),
    [template.htmlTemplate, variables],
  );

  const srcDoc = useMemo(
    () =>
      buildSandboxedSrcDoc(renderedHtml, {
        ...cardContext,
        widgetId,
        charName,
        userName,
        statData: variables,
      }),
    [renderedHtml, widgetId, cardContext, charName, userName, variables],
  );

  return (
    <div className="inline-widget-wrap">
      <div className="inline-widget-label">{template.name}</div>
      <iframe
        ref={iframeRef}
        title={template.name}
        className="inline-widget-frame"
        sandbox="allow-scripts allow-same-origin allow-downloads"
        srcDoc={srcDoc}
        style={{ height }}
      />
    </div>
  );
}

interface UiTemplatesPanelProps {
  templates?: RpHubUiTemplate[];
  states?: Record<string, Record<string, unknown>>;
  placement: 'top' | 'bottom';
  cardContext?: Pick<SandboxShimOptions, 'cardId' | 'chatSlot' | 'charData' | 'customExtensions'>;
  charName: string;
  userName: string;
  onSendMessage: (text: string) => void;
  onSetInput?: (text: string) => void;
}

export function UiTemplatesPanel({
  templates,
  states,
  placement,
  cardContext,
  charName,
  userName,
  onSendMessage,
  onSetInput,
}: UiTemplatesPanelProps) {
  const active = useMemo(
    () =>
      (templates ?? [])
        .filter((t) => t.enabled && t.placement === placement)
        .sort((a, b) => a.order - b.order),
    [templates, placement],
  );
  if (active.length === 0) return null;
  return (
    <div className="ui-templates-panel">
      {active.map((tpl) => (
        <UiTemplateFrame
          key={tpl.id}
          template={tpl}
          variables={states?.[tpl.id] ?? tpl.initialVariableState ?? {}}
          cardContext={cardContext}
          charName={charName}
          userName={userName}
          onSendMessage={onSendMessage}
          onSetInput={onSetInput}
        />
      ))}
    </div>
  );
}

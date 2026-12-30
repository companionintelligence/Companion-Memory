import { useMemo } from 'react';

import { AssistantMessage } from './blocks/AssistantMessage';
import { ThinkBlock } from './blocks/ThinkBlock';
import { ToolBlock } from './blocks/ToolBlock';
import { UserMessage } from './blocks/UserMessage';
import { CrisisHelp } from './CrisisHelp';
import { GroundingSources } from './GroundingSources';
import { parseChatContent } from './parser';
import { mentionsSelfHarm } from './selfHarmPhrases';

interface ToolCallShape {
  function?: { name?: string };
}

interface Props {
  role: string;
  content: string;
  createdAt?: string;
  source?: 'openclaw' | 'memory' | 'user';
  toolCalls?: object[] | null;
  grounding?: unknown;
}

function persistedToolNames(toolCalls: object[] | null | undefined): string[] {
  if (!toolCalls?.length) {
    return [];
  }

  return toolCalls.flatMap((call) => {
    const name = (call as ToolCallShape).function?.name;

    return name ? [name] : [];
  });
}

export function ChatMessage({ role, content, createdAt, source, toolCalls, grounding }: Props) {
  const needsHelp = useMemo(() => role === 'user' && mentionsSelfHarm(content), [role, content]);

  if (role === 'tool') {
    return null;
  }

  if (role === 'user') {
    return (
      <>
        <UserMessage content={content} createdAt={createdAt} />
        {needsHelp && <CrisisHelp />}
      </>
    );
  }

  const segments = parseChatContent(content);
  const contentShowsTools = segments.some((segment) => segment.type === 'tool');
  const toolNames = contentShowsTools ? [] : persistedToolNames(toolCalls);

  if (segments.length === 0 && toolNames.length === 0) {
    return null;
  }

  return (
    <>
      {segments.map((segment) => {
        switch (segment.type) {
          case 'text':
            return <AssistantMessage content={segment.content} createdAt={createdAt} source={source} />;
          case 'think':
            return <ThinkBlock content={segment.content} defaultExpanded={false} />;
          case 'tool':
            return <ToolBlock toolName={segment.toolName} />;
          default:
            return null;
        }
      })}
      <GroundingSources value={grounding} />
      {toolNames.map((toolName, index) => (
        <ToolBlock key={`${toolName}-${index}`} toolName={toolName} />
      ))}
    </>
  );
}

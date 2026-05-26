import { TEXT_IDLE_DELAY_MS, TOOL_DONE_DELAY_MS } from './agentConstants';
import { formatToolStatus } from './formatToolStatus';
import {
  cancelTimer,
  PERMISSION_EXEMPT_TOOLS,
  startPermissionTimer,
  startTextIdleTimer,
  type StatusListener,
} from './timerManager';
import type { AgentState } from './agentTypes';

// Heuristic for Bash commands very likely to need manual approval: compound
// commands chaining a directory change with output redirection or background
// execution.  This is intentionally narrow — the primary detection path is the
// terminal-data listener in KanbanPanel (watches for "Do you want to proceed?"),
// which works for any command pattern regardless of user permission settings.
function needsManualApproval(toolName: string, input: Record<string, unknown>): boolean {
  if (toolName !== 'Bash') return false;
  const command = typeof input.command === 'string' ? input.command : '';
  if (!command) return false;
  const segments = command.split(/&&|;|\|/);
  if (segments.length < 2) return false;
  const hasCd = segments.some((s) => /^\s*cd[\s"'`\\]/.test(s));
  const hasRedirectOrBackground = segments.some((s) => s.includes('>')) || command.trimEnd().endsWith('&');
  return hasCd && hasRedirectOrBackground;
}

export function processTranscriptLine(
  agentId: number,
  line: string,
  agents: Map<number, AgentState>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  onStatus: StatusListener,
): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  agent.lastDataAt = Date.now();

  let record: Record<string, unknown>;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }

  const messageObj = record.message as Record<string, unknown> | undefined;
  const assistantContent = messageObj?.content ?? record.content;

  if (record.type === 'assistant' && Array.isArray(assistantContent)) {
    const blocks = assistantContent as Array<{
      type: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
    }>;
    const hasToolUse = blocks.some((b) => b.type === 'tool_use');

    if (hasToolUse) {
      cancelTimer(agentId, waitingTimers);
      agent.hadToolsInTurn = true;
      let hasNonExemptTool = false;
      let hasManualApprovalTool = false;
      let lastStatus: string | undefined;
      for (const block of blocks) {
        if (block.type === 'tool_use' && block.id) {
          const toolName = block.name || '';
          const input = block.input || {};
          const status = formatToolStatus(toolName, input);
          agent.activeToolIds.add(block.id);
          agent.activeToolStatuses.set(block.id, status);
          agent.activeToolNames.set(block.id, toolName);
          lastStatus = status;
          if (!PERMISSION_EXEMPT_TOOLS.has(toolName)) hasNonExemptTool = true;
          if (needsManualApproval(toolName, input)) hasManualApprovalTool = true;
        }
      }
      onStatus(agentId, 'running', lastStatus);
      if (hasNonExemptTool && !agent.hookDelivered) {
        if (hasManualApprovalTool) {
          onStatus(agentId, 'waiting');
        } else {
          startPermissionTimer(agentId, agents, permissionTimers, onStatus);
        }
      }
    } else if (
      blocks.some((b) => b.type === 'text') &&
      !agent.hadToolsInTurn &&
      !agent.hookDelivered
    ) {
      startTextIdleTimer(agentId, TEXT_IDLE_DELAY_MS, agents, waitingTimers, onStatus);
    }
  } else if (
    record.type === 'assistant' &&
    typeof assistantContent === 'string' &&
    !agent.hadToolsInTurn &&
    !agent.hookDelivered
  ) {
    startTextIdleTimer(agentId, TEXT_IDLE_DELAY_MS, agents, waitingTimers, onStatus);
  } else if (record.type === 'user') {
    const content = messageObj?.content ?? record.content;
    if (Array.isArray(content)) {
      const blocks = content as Array<{ type: string; tool_use_id?: string }>;
      const hasToolResult = blocks.some((b) => b.type === 'tool_result');
      if (hasToolResult) {
        cancelTimer(agentId, permissionTimers);
        for (const block of blocks) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            const id = block.tool_use_id;
            agent.activeToolIds.delete(id);
            agent.activeToolStatuses.delete(id);
            agent.activeToolNames.delete(id);
          }
        }
        if (agent.activeToolIds.size === 0) {
          agent.hadToolsInTurn = false;
          if (!agent.hookDelivered) {
            setTimeout(() => {
              const a = agents.get(agentId);
              if (!a) return;
              if (a.activeToolIds.size === 0) onStatus(agentId, 'idle');
            }, TOOL_DONE_DELAY_MS);
          }
        }
      } else {
        cancelTimer(agentId, waitingTimers);
        cancelTimer(agentId, permissionTimers);
        agent.activeToolIds.clear();
        agent.activeToolStatuses.clear();
        agent.activeToolNames.clear();
        agent.hadToolsInTurn = false;
        onStatus(agentId, 'idle');
      }
    } else if (typeof content === 'string' && content.trim()) {
      cancelTimer(agentId, waitingTimers);
      cancelTimer(agentId, permissionTimers);
      onStatus(agentId, 'idle');
    }
  } else if (record.type === 'system' && record.subtype === 'turn_duration') {
    cancelTimer(agentId, waitingTimers);
    cancelTimer(agentId, permissionTimers);
    agent.activeToolIds.clear();
    agent.activeToolStatuses.clear();
    agent.activeToolNames.clear();
    agent.hadToolsInTurn = false;
    if (!agent.hookDelivered) {
      // If a rate/usage-limit was detected earlier, keep the task blocked rather than marking it done.
      // Plan-mode agents stay 'waiting' on turn end too — they're paused for the user to answer
      // the next clarifying question, not finished (the prompt makes them interview the user).
      const idleStatus = agent.rateLimitHit || agent.planMode ? 'waiting' : 'done';
      onStatus(agentId, idleStatus);
    }
  } else if (isLimitError(record)) {
    // The CLI emitted a JSONL error record indicating a rate/usage limit.
    agent.rateLimitHit = true;
    cancelTimer(agentId, waitingTimers);
    cancelTimer(agentId, permissionTimers);
    agent.activeToolIds.clear();
    agent.activeToolStatuses.clear();
    agent.activeToolNames.clear();
    agent.hadToolsInTurn = false;
    onStatus(agentId, 'waiting');
  }
}

function isLimitError(record: Record<string, unknown>): boolean {
  const errorType = (record.error as Record<string, unknown> | undefined)?.type;
  if (typeof errorType === 'string' && /rate_limit|usage_limit|overloaded/i.test(errorType)) {
    return true;
  }
  const message = String(
    (record.error as Record<string, unknown> | undefined)?.message ?? record.message ?? '',
  );
  if (/usage limit|rate limit|overloaded|too many request/i.test(message)) {
    return true;
  }
  // result records with is_error=true and a limit-related error
  if (record.type === 'result' && record.is_error === true) {
    const result = String(record.result ?? '');
    if (/usage limit|rate limit|overloaded|too many request/i.test(result)) {
      return true;
    }
  }
  return false;
}

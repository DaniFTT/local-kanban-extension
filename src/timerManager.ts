import { PERMISSION_TIMER_DELAY_MS } from './agentConstants';
import type { AgentState } from './agentTypes';

export const PERMISSION_EXEMPT_TOOLS = new Set(['Task', 'Agent', 'AskUserQuestion']);

export type StatusListener = (id: number, status: AgentState['status'], tool?: string) => void;

export function cancelTimer(
  id: number,
  timers: Map<number, ReturnType<typeof setTimeout>>,
): void {
  const t = timers.get(id);
  if (t) {
    clearTimeout(t);
    timers.delete(id);
  }
}

export function startTextIdleTimer(
  agentId: number,
  delayMs: number,
  agents: Map<number, AgentState>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  onStatus: StatusListener,
): void {
  cancelTimer(agentId, waitingTimers);
  const timer = setTimeout(() => {
    waitingTimers.delete(agentId);
    const agent = agents.get(agentId);
    if (!agent) return;
    // Plan-mode agents that finish a turn with text-only output are almost
    // always pausing to ask the user a clarifying question — the prompt tells
    // them to interview the user before writing the plan. Marking them
    // 'waiting' surfaces the agent in the Aguardando column and lets the
    // existing 'waiting' → blocked sync push the task to blocked so the user
    // sees the agent is paused on manual input rather than appearing as done.
    onStatus(agentId, agent.planMode ? 'waiting' : 'done');
  }, delayMs);
  waitingTimers.set(agentId, timer);
}

export function startPermissionTimer(
  agentId: number,
  agents: Map<number, AgentState>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  onStatus: StatusListener,
): void {
  cancelTimer(agentId, permissionTimers);
  const timer = setTimeout(() => {
    permissionTimers.delete(agentId);
    const agent = agents.get(agentId);
    if (!agent) return;
    let hasNonExempt = false;
    for (const toolId of agent.activeToolIds) {
      const toolName = agent.activeToolNames.get(toolId);
      if (!PERMISSION_EXEMPT_TOOLS.has(toolName ?? '')) {
        hasNonExempt = true;
        break;
      }
    }
    if (hasNonExempt) {
      onStatus(agentId, 'waiting');
    }
  }, PERMISSION_TIMER_DELAY_MS);
  permissionTimers.set(agentId, timer);
}

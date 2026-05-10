import * as fs from 'fs';
import { FILE_WATCHER_POLL_INTERVAL_MS } from './agentConstants';
import { cancelTimer, type StatusListener } from './timerManager';
import { processTranscriptLine } from './transcriptParser';
import type { AgentState } from './agentTypes';

export function startFileWatching(
  agentId: number,
  agents: Map<number, AgentState>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  onStatus: StatusListener,
): void {
  const interval = setInterval(() => {
    if (!agents.has(agentId)) {
      clearInterval(interval);
      pollingTimers.delete(agentId);
      return;
    }
    readNewLines(agentId, agents, waitingTimers, permissionTimers, onStatus);
  }, FILE_WATCHER_POLL_INTERVAL_MS);
  pollingTimers.set(agentId, interval);
}

export function readNewLines(
  agentId: number,
  agents: Map<number, AgentState>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  onStatus: StatusListener,
): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(agent.jsonlFile);
  } catch (e) {
    if (e instanceof Error && 'code' in e && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
    return;
  }
  if (stat.size <= agent.fileOffset) return;

  const MAX_READ_BYTES = 65_536;
  const bytesToRead = Math.min(stat.size - agent.fileOffset, MAX_READ_BYTES);
  const buf = Buffer.alloc(bytesToRead);
  try {
    const fd = fs.openSync(agent.jsonlFile, 'r');
    fs.readSync(fd, buf, 0, buf.length, agent.fileOffset);
    fs.closeSync(fd);
  } catch {
    return;
  }
  agent.fileOffset += bytesToRead;

  const text = agent.lineBuffer + buf.toString('utf-8');
  const lines = text.split('\n');
  agent.lineBuffer = lines.pop() ?? '';

  const hasLines = lines.some((l) => l.trim());
  if (hasLines) {
    cancelTimer(agentId, waitingTimers);
    // permissionTimers are cancelled by processTranscriptLine when tool_results arrive
  }

  for (const line of lines) {
    if (!line.trim()) continue;
    processTranscriptLine(agentId, line, agents, waitingTimers, permissionTimers, onStatus);
  }
}

export function stopFileWatching(
  agentId: number,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
): void {
  const t = pollingTimers.get(agentId);
  if (t) {
    clearInterval(t);
    pollingTimers.delete(agentId);
  }
}

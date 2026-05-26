import * as fs from 'fs';
import * as path from 'path';

export type WriteMode = 'queue-write' | 'worktree';

export interface KanbanSettings {
  writeMode: WriteMode;
  autoStartReview: boolean;
}

const DEFAULTS: KanbanSettings = {
  writeMode: 'queue-write',
  autoStartReview: false,
};

function settingsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.kanban', 'settings.json');
}

export async function readSettings(workspaceRoot: string): Promise<KanbanSettings> {
  try {
    const raw = await fs.promises.readFile(settingsPath(workspaceRoot), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<KanbanSettings>;
    return {
      writeMode: parsed.writeMode === 'worktree' ? 'worktree' : 'queue-write',
      autoStartReview: parsed.autoStartReview === true,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function writeSettings(
  workspaceRoot: string,
  patch: Partial<KanbanSettings>,
): Promise<KanbanSettings> {
  const current = await readSettings(workspaceRoot);
  const merged: KanbanSettings = { ...current, ...patch };
  const kanbanDir = path.join(workspaceRoot, '.kanban');
  await fs.promises.mkdir(kanbanDir, { recursive: true });
  await fs.promises.writeFile(
    settingsPath(workspaceRoot),
    JSON.stringify(merged, null, 2) + '\n',
    'utf-8',
  );
  return merged;
}

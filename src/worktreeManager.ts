import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

export interface WorktreeRecord {
  taskId: string;
  branch: string;
  worktreePath: string;
  baseBranch: string;
  prUrl?: string;
  created: string;
}

type WorktreeStore = { [taskId: string]: WorktreeRecord };

function storePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.kanban', 'worktrees.json');
}

async function readStore(workspaceRoot: string): Promise<WorktreeStore> {
  try {
    const raw = await fs.promises.readFile(storePath(workspaceRoot), 'utf-8');
    return JSON.parse(raw) as WorktreeStore;
  } catch {
    return {};
  }
}

async function writeStore(workspaceRoot: string, store: WorktreeStore): Promise<void> {
  await fs.promises.mkdir(path.join(workspaceRoot, '.kanban'), { recursive: true });
  await fs.promises.writeFile(storePath(workspaceRoot), JSON.stringify(store, null, 2) + '\n', 'utf-8');
}

export async function getWorktreeRecord(
  workspaceRoot: string,
  taskId: string,
): Promise<WorktreeRecord | undefined> {
  const store = await readStore(workspaceRoot);
  return store[taskId];
}

async function saveWorktreeRecord(workspaceRoot: string, record: WorktreeRecord): Promise<void> {
  const store = await readStore(workspaceRoot);
  store[record.taskId] = record;
  await writeStore(workspaceRoot, store);
}

function run(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { cwd, shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', () => resolve({ code: -1, stdout, stderr }));
    proc.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

function sanitizeBranchSegment(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/**
 * Create a git worktree at `<workspace-parent>/<workspace-name>-<task-id>` on a
 * new branch `kanban/<task-id>` branched off the current default branch. Idempotent:
 * if a record already exists for this taskId AND the worktree path exists, returns
 * the existing record.
 */
export async function ensureWorktree(
  workspaceRoot: string,
  taskId: string,
  baseBranch: string,
): Promise<WorktreeRecord> {
  const existing = await getWorktreeRecord(workspaceRoot, taskId);
  if (existing && isValidWorktree(existing.worktreePath)) {
    return existing;
  }
  if (existing && fs.existsSync(existing.worktreePath)) {
    // Directory exists but no `.git` — orphaned from a prior partial removal.
    // Clean it up so `git worktree add` below can claim the path.
    const reclaim = await reclaimOrphanWorktreeDir(workspaceRoot, existing.worktreePath);
    if (reclaim.error) throw new Error(reclaim.error);
  }

  const parent = path.dirname(workspaceRoot);
  const repoName = path.basename(workspaceRoot);
  const taskSegment = sanitizeBranchSegment(taskId);
  // Preserve the existing record's worktreePath/branch when re-creating, so
  // a Start-Implementation launch reuses the same branch the plan-mode agent
  // already created (avoids creating a divergent kanban/<id> branch and
  // discarding any commits the plan agent may have made).
  const worktreePath = existing?.worktreePath ?? path.join(parent, `${repoName}-${taskSegment}`);
  const branch = existing?.branch ?? `kanban/${taskSegment}`;

  // If branch already exists locally, check it out without -b; otherwise create it.
  const branchProbe = await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], workspaceRoot);
  const branchExists = branchProbe.code === 0;

  // If the main workspace happens to be on this branch (e.g. the user ran
  // `git checkout` to inspect prior work), `git worktree add` refuses with
  // "already used by worktree at '...'". Move main back to the base branch
  // first so the worktree can claim the branch.
  if (branchExists) {
    const detach = await detachMainFromBranchIfNeeded(workspaceRoot, branch, baseBranch);
    if (detach.error) throw new Error(detach.error);
  }

  const args = branchExists
    ? ['worktree', 'add', worktreePath, branch]
    : ['worktree', 'add', '-b', branch, worktreePath, baseBranch];

  const add = await run('git', args, workspaceRoot);
  if (add.code !== 0) {
    throw new Error(`git worktree add failed: ${add.stderr || add.stdout}`);
  }

  const record: WorktreeRecord = {
    taskId,
    branch,
    worktreePath,
    baseBranch: existing?.baseBranch ?? baseBranch,
    prUrl: existing?.prUrl,
    created: existing?.created ?? new Date().toISOString(),
  };
  await saveWorktreeRecord(workspaceRoot, record);
  return record;
}

/**
 * Commit all changes in the worktree, push to origin, and open a PR via `gh`.
 * Records the PR URL back into worktrees.json. Returns the URL (or undefined if
 * any step failed — caller is responsible for surfacing the error).
 * Returns `{ noChanges: true }` when the branch has no commits ahead of the base
 * and no staged changes — the agent decided no modifications were needed.
 */
export async function commitPushAndOpenPR(
  workspaceRoot: string,
  taskId: string,
  title: string,
  body: string,
): Promise<{ prUrl?: string; error?: string; noChanges?: boolean }> {
  const record = await getWorktreeRecord(workspaceRoot, taskId);
  if (!record) {
    return { error: `no worktree recorded for ${taskId}` };
  }

  // Stage everything in the worktree.
  const add = await run('git', ['add', '-A'], record.worktreePath);
  if (add.code !== 0) return { error: `git add: ${add.stderr || add.stdout}` };

  // Skip commit if there's nothing staged.
  const diff = await run('git', ['diff', '--cached', '--quiet'], record.worktreePath);
  const hasStaged = diff.code !== 0; // exit 1 = staged changes exist; 0 = clean
  if (hasStaged) {
    const commit = await run('git', ['commit', '-m', title, '-m', body], record.worktreePath);
    if (commit.code !== 0) {
      return { error: `git commit: ${commit.stderr || commit.stdout}` };
    }
  } else {
    // Nothing staged — check whether the branch has any commits ahead of base.
    // If not, the agent made no changes at all; gh pr create would fail with
    // "No commits between <base> and <branch>".
    const log = await run(
      'git',
      ['log', `${record.baseBranch}..HEAD`, '--oneline'],
      record.worktreePath,
    );
    if (log.code === 0 && log.stdout.trim() === '') {
      return { noChanges: true };
    }
  }

  // Push (set upstream).
  const push = await run('git', ['push', '-u', 'origin', record.branch], record.worktreePath);
  if (push.code !== 0) return { error: `git push: ${push.stderr || push.stdout}` };

  // Check if a PR already exists for this branch.
  const existingPr = await run(
    'gh',
    ['pr', 'view', record.branch, '--json', 'url', '--jq', '.url'],
    record.worktreePath,
  );
  if (existingPr.code === 0 && existingPr.stdout.trim()) {
    const url = existingPr.stdout.trim();
    record.prUrl = url;
    await saveWorktreeRecord(workspaceRoot, record);
    return { prUrl: url };
  }

  // Create PR.
  const pr = await run(
    'gh',
    ['pr', 'create', '--base', record.baseBranch, '--head', record.branch, '--title', title, '--body', body],
    record.worktreePath,
  );
  if (pr.code !== 0) return { error: `gh pr create: ${pr.stderr || pr.stdout}` };

  // gh prints the PR URL on stdout.
  const url = pr.stdout.trim().split(/\s+/).pop() || undefined;
  if (url) {
    record.prUrl = url;
    await saveWorktreeRecord(workspaceRoot, record);
  }
  return { prUrl: url };
}

/**
 * Returns the branch the main workspace's HEAD currently points to, or
 * undefined if HEAD is detached or git fails.
 */
async function currentBranchOf(workspaceRoot: string): Promise<string | undefined> {
  const res = await run('git', ['symbolic-ref', '--short', '-q', 'HEAD'], workspaceRoot);
  if (res.code !== 0) return undefined;
  const out = res.stdout.trim();
  return out.length > 0 ? out : undefined;
}

/**
 * Returns true if the main workspace has any uncommitted or untracked changes.
 */
async function hasUncommittedChanges(workspaceRoot: string): Promise<boolean> {
  const res = await run('git', ['status', '--porcelain'], workspaceRoot);
  return res.code === 0 && res.stdout.trim().length > 0;
}

/**
 * If the main workspace is currently on the given branch, switch it to
 * `fallbackBranch` so the branch can be claimed by a worktree elsewhere.
 * Refuses (returns an error) when there are uncommitted changes — the user
 * must commit/stash manually rather than have us silently move their work.
 */
async function detachMainFromBranchIfNeeded(
  workspaceRoot: string,
  branch: string,
  fallbackBranch: string,
): Promise<{ error?: string; switched?: boolean }> {
  const current = await currentBranchOf(workspaceRoot);
  if (current !== branch) return { switched: false };
  if (await hasUncommittedChanges(workspaceRoot)) {
    return {
      error: `Main workspace is on ${branch} with uncommitted changes — commit or stash before retrying.`,
    };
  }
  const sw = await run('git', ['checkout', fallbackBranch], workspaceRoot);
  if (sw.code !== 0) {
    return { error: `git checkout ${fallbackBranch}: ${sw.stderr || sw.stdout}` };
  }
  return { switched: true };
}

/**
 * Aggressively remove a directory tree. Tries Node.js `fs.rm` with a generous
 * retry budget first (Windows handles often release within a few hundred ms
 * after a terminal shell exits but can occasionally take a couple of seconds);
 * if the directory still exists, falls back on Windows to `cmd /c rmdir /s /q`,
 * which sometimes succeeds where Node's fs.rm reports EBUSY/EPERM on the
 * directory entry itself (e.g. when a sibling process briefly holds it as cwd).
 *
 * If the cmd rmdir also fails with a sharing-violation (exit 32 — the file is
 * being used by another process), we keep retrying on a backoff because the
 * process holding the handle may simply be slow to exit after a forced kill.
 * Six retries × 500ms = 3s of additional budget, which combined with the
 * upstream 1.5s post-terminal-kill wait covers the empirical worst-case
 * Windows handle-release latency.
 *
 * Returns the most recent error when every approach leaves the dir in place.
 */
async function aggressiveRmDir(targetPath: string): Promise<{ error?: string }> {
  if (!fs.existsSync(targetPath)) return {};
  let lastErr: string | undefined;
  try {
    await fs.promises.rm(targetPath, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 250,
    });
  } catch (err: unknown) {
    lastErr = err instanceof Error ? err.message : String(err);
  }
  if (!fs.existsSync(targetPath)) return {};
  if (process.platform === 'win32') {
    const parent = path.dirname(targetPath);
    const cmdCwd = fs.existsSync(parent) ? parent : process.cwd();
    for (let attempt = 0; attempt < 7; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      const r = await run('cmd', ['/c', 'rmdir', '/s', '/q', targetPath], cmdCwd);
      if (!fs.existsSync(targetPath)) return {};
      lastErr = `cmd rmdir exit ${r.code}: ${(r.stderr || r.stdout).trim() || lastErr || 'directory still exists'}`;
      // Try fs.rm again between rmdir attempts — some sharing-violation cases
      // resolve faster for Node's per-entry retry loop than for a single
      // `rmdir /s /q` pass over a deep tree.
      try {
        await fs.promises.rm(targetPath, {
          recursive: true,
          force: true,
          maxRetries: 4,
          retryDelay: 200,
        });
      } catch (err: unknown) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      if (!fs.existsSync(targetPath)) return {};
    }
  }
  if (!fs.existsSync(targetPath)) return {};
  return { error: lastErr || `directory still exists at ${targetPath}` };
}

/**
 * Delete a worktree directory. Tries `git worktree remove --force` first so git
 * cleans up its own metadata; if that fails OR the directory still exists after
 * a nominally-successful removal (common on Windows when the agent process
 * hasn't fully released file handles), falls back to `aggressiveRmDir`
 * (fs.rm with retries plus a Windows `cmd rmdir` fallback) followed by
 * `git worktree prune` to fix stale refs.
 * Only returns an error when every approach fails.
 */
async function removeWorktreeDir(
  workspaceRoot: string,
  worktreePath: string,
): Promise<{ error?: string }> {
  if (!fs.existsSync(worktreePath)) {
    await run('git', ['worktree', 'prune'], workspaceRoot);
    return {};
  }

  const gitRm = await run('git', ['worktree', 'remove', '--force', worktreePath], workspaceRoot);

  // On Windows, git worktree remove can exit 0 but leave the directory behind
  // when file handles are still open (e.g. the agent process hasn't fully exited).
  // Only skip the fallback when the directory is actually gone.
  if (gitRm.code === 0 && !fs.existsSync(worktreePath)) {
    await run('git', ['worktree', 'prune'], workspaceRoot);
    return {};
  }

  // Either git worktree remove failed, or it exited 0 but the directory still
  // exists. Fall back to the aggressive rm path; let git worktree prune
  // reconcile stale refs once the directory is gone.
  const rm = await aggressiveRmDir(worktreePath);
  if (rm.error) {
    const gitErr =
      gitRm.code !== 0 ? (gitRm.stderr || gitRm.stdout) : 'exited 0 but directory persisted';
    return { error: `git worktree remove (${gitErr}); fallback rm failed: ${rm.error}` };
  }
  await run('git', ['worktree', 'prune'], workspaceRoot);
  return {};
}

/**
 * Remove only the worktree directory for a task, keeping the local branch and
 * the record in worktrees.json so the worktree can be recreated later (e.g. for
 * a review-mode agent). Idempotent — safe when the directory is already gone.
 * Used after the implementation agent opens a PR so the branch is free for
 * manual checkout or for a fresh review worktree.
 */
export async function removeWorktreeDirOnly(
  workspaceRoot: string,
  taskId: string,
): Promise<{ error?: string }> {
  const record = await getWorktreeRecord(workspaceRoot, taskId);
  if (!record) return {};
  return removeWorktreeDir(workspaceRoot, record.worktreePath);
}

/**
 * Returns true when the path on disk looks like a usable git worktree — i.e.
 * the directory exists AND contains a `.git` entry (a file in a linked worktree,
 * a directory in a primary checkout). A worktree directory that exists but is
 * missing `.git` is "orphaned": `git worktree remove --force` on Windows can
 * succeed at unregistering the worktree from `<main>/.git/worktrees/<name>` and
 * removing the `.git` link file, while leaving the directory itself behind when
 * other files are still locked by the agent process. Any subsequent git command
 * run from inside that directory fails with "fatal: not a git repository".
 */
export function isValidWorktree(worktreePath: string): boolean {
  if (!fs.existsSync(worktreePath)) return false;
  return fs.existsSync(path.join(worktreePath, '.git'));
}

/**
 * Remove an orphaned worktree directory (one where `.git` is gone but other
 * files remain) so a fresh `git worktree add` can claim the path. Also runs
 * `git worktree prune` to drop any stale registration in
 * `<main>/.git/worktrees/<name>` that points to the now-removed location.
 */
async function reclaimOrphanWorktreeDir(
  workspaceRoot: string,
  worktreePath: string,
): Promise<{ error?: string }> {
  if (!fs.existsSync(worktreePath)) {
    await run('git', ['worktree', 'prune'], workspaceRoot);
    return {};
  }
  const rm = await aggressiveRmDir(worktreePath);
  if (rm.error) {
    return { error: `Failed to reclaim orphan worktree dir at ${worktreePath}: ${rm.error}` };
  }
  await run('git', ['worktree', 'prune'], workspaceRoot);
  return {};
}

/**
 * Recreate the worktree directory for an existing record (branch was kept
 * around after `removeWorktreeDirOnly`). If the main workspace is currently
 * checked out on the target branch, automatically switch it back to the
 * base branch first so git can attach the branch to the new worktree.
 * No-op when the worktree directory is already a valid worktree. When the
 * directory exists but is orphaned (no `.git` file), the orphan is cleaned
 * up via `reclaimOrphanWorktreeDir` before re-adding — otherwise
 * `git worktree add` would fail with "fatal: '<path>' already exists" and
 * the agent would launch into a non-functional cwd.
 */
export async function recreateWorktree(
  workspaceRoot: string,
  taskId: string,
): Promise<{ record?: WorktreeRecord; error?: string }> {
  const record = await getWorktreeRecord(workspaceRoot, taskId);
  if (!record) return { error: `no worktree recorded for ${taskId}` };
  if (isValidWorktree(record.worktreePath)) return { record };

  if (fs.existsSync(record.worktreePath)) {
    const reclaim = await reclaimOrphanWorktreeDir(workspaceRoot, record.worktreePath);
    if (reclaim.error) return { error: reclaim.error };
  }

  const detach = await detachMainFromBranchIfNeeded(workspaceRoot, record.branch, record.baseBranch);
  if (detach.error) return { error: detach.error };

  const add = await run('git', ['worktree', 'add', record.worktreePath, record.branch], workspaceRoot);
  if (add.code !== 0) {
    return { error: `git worktree add: ${add.stderr || add.stdout}` };
  }
  return { record };
}

/**
 * Remove the git worktree and local branch for a task after the PR has been
 * merged. Idempotent — safe to call even if the worktree directory was already
 * deleted manually. Removes the entry from worktrees.json on success.
 * Returns an error string if the git worktree remove step fails.
 */
export async function removeWorktree(
  workspaceRoot: string,
  taskId: string,
): Promise<{ error?: string }> {
  const store = await readStore(workspaceRoot);
  const record = store[taskId];
  if (!record) return {}; // nothing to clean up

  // Remove the worktree directory (with Windows-safe fallback to fs.rm).
  const dirRm = await removeWorktreeDir(workspaceRoot, record.worktreePath);
  if (dirRm.error) return dirRm;

  // If the main workspace ended up on this branch (e.g. the user checked it
  // out manually after the PR opened), git refuses to delete it. Switch main
  // back to the base branch so the delete succeeds.
  const detach = await detachMainFromBranchIfNeeded(workspaceRoot, record.branch, record.baseBranch);
  if (detach.error) return { error: detach.error };

  // Delete the local branch — non-fatal if it was already deleted or pushed.
  await run('git', ['branch', '-D', record.branch], workspaceRoot);

  // Remove record from worktrees.json.
  delete store[taskId];
  await writeStore(workspaceRoot, store);
  return {};
}

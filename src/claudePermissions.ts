import * as fs from 'fs';
import * as path from 'path';

interface ClaudeSettings {
  permissions?: {
    allow?: string[];
    deny?: string[];
  };
  additionalDirectories?: string[];
}

// Allowed without prompting. Includes the kanban write surface, safe git
// inspection/local-mutation commands, the queue-write helper, and the gh CLI
// subcommands needed for the worktree → PR flow.
//
// The kanban-core Edit/Write/Read rules are built per-workspace inside
// buildKanbanAllow() so the actual absolute path of the workspace is
// interpolated — Claude Code does NOT expand ${workspaceRoot}, so a literal
// "${workspaceRoot}/.kanban/**" pattern never matches and the agent ends up
// prompting for every kanban file edit.
const KANBAN_ALLOW_STATIC = [
  'Bash(node .kanban/queue-write.js:*)',
  'Bash(node ./.kanban/queue-write.js:*)',
  'Bash(node .kanban/merge-write.js:*)',
  'Bash(node ./.kanban/merge-write.js:*)',

  // Global read-only access. Reading any file the agent can see (inside or
  // outside the workspace, including sibling repos when running in worktree
  // mode) is non-destructive and should never prompt. Only Edit/Write stay
  // gated — the user can approve those per-session when needed. The Read /
  // Glob / Grep / NotebookRead patterns are emitted with all three Claude
  // Code path anchorings (cwd-relative `**`, project-root `/**`, absolute
  // `//**`) so they match regardless of the agent's cwd geometry.
  'Read(**)',
  'Read(/**)',
  'Read(//**)',
  'Glob(**)',
  'Glob(/**)',
  'Glob(//**)',
  'Grep(**)',
  'Grep(/**)',
  'Grep(//**)',
  'NotebookRead(**)',
  'NotebookRead(/**)',
  'NotebookRead(//**)',

  // Universal `.kanban/` write surface. Any file under a `.kanban/` directory
  // is considered kanban-managed data and should never prompt — the kanban
  // ecosystem owns it. This covers the SIBLING-workspace case (e.g. the
  // agent runs in `local-kanban-extension` and writes to a sibling
  // `test-local-kanban/.kanban/...`) where the workspace-anchored patterns
  // emitted by `buildKanbanAllow` only cover the active workspace's
  // `.kanban/` and miss any other `.kanban/` tree the agent reaches.
  //
  // All three Claude Code path anchorings are emitted for both Edit and
  // Write, paired with the (`/**`, `/*`) globstar/direct-child split that
  // the workspace-anchored builder uses (Claude Code's matcher does not let
  // `**` match zero components at the trailing position, so the `/*` rule
  // catches direct children like `.kanban/context.md`).
  'Edit(**/.kanban/**)',
  'Edit(**/.kanban/*)',
  'Edit(/**/.kanban/**)',
  'Edit(/**/.kanban/*)',
  'Edit(//**/.kanban/**)',
  'Edit(//**/.kanban/*)',
  'Write(**/.kanban/**)',
  'Write(**/.kanban/*)',
  'Write(/**/.kanban/**)',
  'Write(/**/.kanban/*)',
  'Write(//**/.kanban/**)',
  'Write(//**/.kanban/*)',

  // Read-only shell inspection commands. Permitting these globally keeps
  // ls / cat / find / etc. from prompting when the agent inspects sibling
  // directories. They are non-destructive by design; anything mutating still
  // needs an explicit allow rule below or a prompt.
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
  'Bash(pwd:*)',
  'Bash(find:*)',
  'Bash(grep:*)',
  'Bash(rg:*)',
  'Bash(file:*)',
  'Bash(wc:*)',
  'Bash(stat:*)',
  'Bash(tree:*)',
  'Bash(which:*)',
  'Bash(echo:*)',
  'Bash(printf:*)',
  // Windows / PowerShell equivalents — the Bash tool can invoke these via
  // pwsh or directly on Windows shells.
  'Bash(dir:*)',
  'Bash(type:*)',
  'Bash(Get-ChildItem:*)',
  'Bash(Get-Content:*)',
  'Bash(Get-Location:*)',
  'Bash(Get-Item:*)',
  'Bash(Test-Path:*)',
  'Bash(Select-String:*)',
  'Bash(Measure-Object:*)',
  'Bash(Resolve-Path:*)',

  // git — read-only inspection
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git branch:*)',
  'Bash(git remote:*)',
  'Bash(git rev-parse:*)',
  'Bash(git symbolic-ref:*)',
  'Bash(git ls-files:*)',
  'Bash(git config --get:*)',

  // git — local mutations (no remote effect)
  'Bash(git add:*)',
  'Bash(git commit:*)',
  'Bash(git checkout:*)',
  'Bash(git switch:*)',
  'Bash(git worktree:*)',
  'Bash(git stash:*)',
  'Bash(git fetch:*)',

  // git push — denylist below protects main/master and force pushes
  'Bash(git push:*)',

  // GitHub CLI — safe read/create operations (merge stays denied)
  'Bash(gh --version:*)',
  'Bash(gh auth status:*)',
  'Bash(gh repo view:*)',
  'Bash(gh pr create:*)',
  'Bash(gh pr view:*)',
  'Bash(gh pr list:*)',
  'Bash(gh pr status:*)',
  'Bash(gh pr edit:*)',
  'Bash(gh pr checks:*)',
  'Bash(gh pr diff:*)',
  'Bash(gh pr comment:*)',
];

// Denied even if matched by an allow rule. Deny takes precedence in Claude
// Code's permission resolution, so this is the safety net for destructive or
// review-bypassing operations the agent should never run unprompted.
const KANBAN_DENY = [
  // protect main/master from any push form
  'Bash(git push origin main:*)',
  'Bash(git push origin master:*)',
  'Bash(git push -u origin main:*)',
  'Bash(git push -u origin master:*)',
  'Bash(git push --set-upstream origin main:*)',
  'Bash(git push --set-upstream origin master:*)',

  // force-pushes anywhere
  'Bash(git push --force:*)',
  'Bash(git push -f:*)',
  'Bash(git push --force-with-lease:*)',

  // history rewriting
  'Bash(git rebase:*)',
  'Bash(git reset --hard:*)',
  'Bash(git filter-branch:*)',

  // destructive
  'Bash(gh repo delete:*)',
];

/**
 * Convert an OS-native absolute path into the POSIX form Claude Code's
 * permission matcher expects, prefixed with `//` to mark it as an absolute
 * filesystem path (as opposed to `/project-root-anchored` or `cwd-relative`).
 *
 * Per the Claude Code permission docs:
 *   - `path` or `./path`  → relative to cwd
 *   - `/path`             → relative to project root
 *   - `//path`            → absolute filesystem path  ← what we want
 *   - On Windows, `C:\Users\alice` is normalized to `/c/Users/alice` before
 *     matching, so `//c/Users/alice/...` is the absolute form.
 *
 * Example:
 *   absolutePosixForClaude('C:\\Users\\Daniel\\repo')  → '//c/Users/Daniel/repo'
 *   absolutePosixForClaude('/home/daniel/repo')        → '//home/daniel/repo'
 */
function absolutePosixForClaude(absPath: string): string {
  // Backslashes → forward slashes, strip trailing slash
  let p = absPath.replace(/\\/g, '/').replace(/\/$/, '');
  // Windows drive letter: "C:/Users/..." → "/c/Users/..."
  const driveMatch = p.match(/^([A-Za-z]):(\/.*)?$/);
  if (driveMatch) {
    const tail = driveMatch[2] || '';
    p = '/' + driveMatch[1].toLowerCase() + tail;
  }
  // p now starts with '/' (POSIX-absolute). Prepend one more '/' to form the
  // `//` absolute-path marker Claude Code's matcher requires.
  return '/' + p;
}

/**
 * Build the kanban-core Edit/Write/Read patterns.
 *
 * For every anchor we emit BOTH `.kanban/**` (recursive) AND `.kanban/*`
 * (direct children). Empirically Claude Code's permission matcher does NOT
 * match a direct-child file like `.kanban/context.md` against `.kanban/**` —
 * the `**` requires at least one path component between the anchor and the
 * filename, so it matches `.kanban/tasks/X.md` (depth 2+) but skips
 * `.kanban/context.md` (depth 1). Pairing each recursive rule with a
 * direct-child rule closes that gap.
 *
 * Three anchorings per tool are emitted so rules match in every launch
 * geometry without prompting:
 *   - cwd-relative   (`Edit(.kanban/**)`)         — agent cwd == workspace root
 *   - project-root   (`Edit(/.kanban/**)`)        — same case, redundant safety
 *   - absolute       (`Edit(//c/.../.kanban/**)`) — agent cwd is outside the
 *     workspace (worktree mode); task .md files are accessed via absolute
 *     paths and need an absolute-anchored rule (the `//` prefix is mandatory
 *     per Claude Code's syntax — `c:/...` without it is misparsed as a
 *     cwd-relative path that never matches).
 *
 * NOTE: previous versions emitted `Edit(${workspaceRoot}/.kanban/**)` (with
 * the literal `${workspaceRoot}` variable) and `Edit(c:/.../.kanban/**)`
 * (single-slash absolute form). Both never matched. The cleanup step in
 * ensureKanbanPermissions purges those obsolete entries so the settings file
 * doesn't bloat across upgrades.
 */
function buildKanbanAllow(workspaceRoot: string): string[] {
  const abs = absolutePosixForClaude(workspaceRoot);
  // For each anchor we emit a (recursive, direct-child) pair per tool.
  const anchors = ['.kanban', '/.kanban', `${abs}/.kanban`];
  const tools = ['Edit', 'Write', 'Read'];
  const out: string[] = [];
  for (const anchor of anchors) {
    for (const tool of tools) {
      out.push(`${tool}(${anchor}/**)`); // nested files (depth 2+)
      out.push(`${tool}(${anchor}/*)`);  // direct children (depth 1)
    }
  }
  out.push(...KANBAN_ALLOW_STATIC);
  return out;
}

/**
 * Patterns we used to emit that are now known not to match anything. Removed
 * from existing allow lists so the settings file converges on the correct set
 * across upgrades. Match is exact-string against the user's entry; we never
 * remove arbitrary user-added rules.
 */
function obsoleteAllowPatterns(workspaceRoot: string): string[] {
  // The Windows-style single-slash absolute (e.g. `c:/Users/...`) that the
  // previous fix emitted — drive letter could be either case, so cover both.
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/$/, '');
  const lowerRoot = root.replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase() + ':');
  const upperRoot = root.replace(/^([A-Za-z]):/, (_, d) => d.toUpperCase() + ':');
  return [
    // original variable-substitution pattern that Claude Code never expanded
    'Edit(${workspaceRoot}/.kanban/**/*)',
    'Write(${workspaceRoot}/.kanban/**/*)',
    // single-slash absolute form from the previous fix attempt
    `Edit(${lowerRoot}/.kanban/**)`,
    `Write(${lowerRoot}/.kanban/**)`,
    `Read(${lowerRoot}/.kanban/**)`,
    `Edit(${upperRoot}/.kanban/**)`,
    `Write(${upperRoot}/.kanban/**)`,
    `Read(${upperRoot}/.kanban/**)`,
  ];
}

/**
 * Internal helper: write/merge the kanban permission rules into a Claude
 * settings.local.json at `claudeDirParent/.claude/settings.local.json`.
 *
 * - `claudeDirParent` is WHERE the settings file lives. Claude Code discovers
 *   it by walking up from the session's cwd, so this directory must be cwd
 *   or an ancestor of cwd at agent launch time.
 * - `kanbanDataRoot` is the workspace root the agent should be permitted to
 *   read/write under (`.kanban/`). For queue-write mode it's the same as
 *   `claudeDirParent`. For worktree mode the two differ: the settings file
 *   lives in the worktree (so the agent's claude CLI picks it up), but the
 *   patterns target the parent workspace's `.kanban/` (absolute paths).
 * - `extraDirs` is added to `additionalDirectories` in the settings so the
 *   agent has read/write access to those paths in addition to its cwd.
 *
 * Idempotent: only writes when entries are missing, never removes user-added
 * entries, only removes patterns this function previously emitted that are
 * known to no longer match anything.
 */
async function writeKanbanSettings(
  claudeDirParent: string,
  kanbanDataRoot: string,
  extraDirs: string[] = [],
): Promise<void> {
  const claudeDir = path.join(claudeDirParent, '.claude');
  const settingsPath = path.join(claudeDir, 'settings.local.json');

  try {
    if (!fs.existsSync(claudeDir)) {
      fs.mkdirSync(claudeDir, { recursive: true });
    }

    let settings: ClaudeSettings = {};
    if (fs.existsSync(settingsPath)) {
      const content = fs.readFileSync(settingsPath, 'utf-8');
      try {
        settings = JSON.parse(content);
      } catch {
        settings = {};
      }
    }

    if (!settings.permissions) settings.permissions = {};
    if (!settings.permissions.allow) settings.permissions.allow = [];
    if (!settings.permissions.deny) settings.permissions.deny = [];

    let modified = false;

    // Purge obsolete patterns previously emitted by this function that never
    // matched. Safe: we only remove exact-string matches we know we wrote.
    const obsolete = new Set(obsoleteAllowPatterns(kanbanDataRoot));
    const cleanedAllow = settings.permissions.allow.filter((p) => !obsolete.has(p));
    if (cleanedAllow.length !== settings.permissions.allow.length) {
      settings.permissions.allow = cleanedAllow;
      modified = true;
    }

    const allowList = buildKanbanAllow(kanbanDataRoot);
    for (const permission of allowList) {
      if (!settings.permissions.allow.includes(permission)) {
        settings.permissions.allow.push(permission);
        modified = true;
      }
    }
    for (const permission of KANBAN_DENY) {
      if (!settings.permissions.deny.includes(permission)) {
        settings.permissions.deny.push(permission);
        modified = true;
      }
    }

    if (extraDirs.length > 0) {
      if (!settings.additionalDirectories) settings.additionalDirectories = [];
      for (const dir of extraDirs) {
        if (!settings.additionalDirectories.includes(dir)) {
          settings.additionalDirectories.push(dir);
          modified = true;
        }
      }
    }

    if (modified) {
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf-8');
    }
  } catch (err) {
    console.warn('Failed to ensure Claude permissions:', err);
  }
}

/**
 * Ensures Claude has the kanban + safe git/gh permissions in the workspace.
 * Creates or updates `<workspaceRoot>/.claude/settings.local.json`. Used for
 * queue-write mode where the agent's cwd IS the workspace root.
 */
export async function ensureKanbanPermissions(workspaceRoot: string): Promise<void> {
  return writeKanbanSettings(workspaceRoot, workspaceRoot);
}

/**
 * Ensures a worktree-mode agent has the same kanban permissions visible from
 * its cwd. Claude Code discovers `.claude/settings.local.json` by walking up
 * from the session's cwd; the WORKSPACE's settings file is invisible to a
 * session whose cwd is a sibling worktree directory. We solve this by writing
 * `<worktreePath>/.claude/settings.local.json` with patterns that target the
 * main workspace's `.kanban/` via absolute filesystem paths, and registering
 * the workspace root as an `additionalDirectories` entry so the agent can
 * also read/write workspace files outside `.kanban/` when needed.
 *
 * Call this from the launch path right after `ensureWorktree` succeeds and
 * BEFORE the claude CLI process starts.
 */
export async function ensureWorktreeKanbanPermissions(
  worktreePath: string,
  workspaceRoot: string,
): Promise<void> {
  return writeKanbanSettings(worktreePath, workspaceRoot, [workspaceRoot]);
}

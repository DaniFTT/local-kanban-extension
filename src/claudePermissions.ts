import * as fs from 'fs';
import * as path from 'path';

interface ClaudeSettings {
  permissions?: {
    allow?: string[];
    deny?: string[];
  };
}

// Allowed without prompting. Includes the kanban write surface, safe git
// inspection/local-mutation commands, the queue-write helper, and the gh CLI
// subcommands needed for the worktree → PR flow.
const KANBAN_ALLOW = [
  // kanban core
  'Edit(${workspaceRoot}/.kanban/**/*)',
  'Write(${workspaceRoot}/.kanban/**/*)',
  'Bash(node .kanban/queue-write.js:*)',
  'Bash(node ./.kanban/queue-write.js:*)',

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

  // bypassing PR review
  'Bash(gh pr merge:*)',

  // destructive
  'Bash(gh repo delete:*)',
];

/**
 * Ensures Claude has the kanban + safe git/gh permissions in the workspace.
 * Creates or updates `.claude/settings.local.json`. Idempotent — only writes
 * if entries are missing. Never removes user-added entries.
 */
export async function ensureKanbanPermissions(workspaceRoot: string): Promise<void> {
  const claudeDir = path.join(workspaceRoot, '.claude');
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
    for (const permission of KANBAN_ALLOW) {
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

    if (modified) {
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf-8');
    }
  } catch (err) {
    console.warn('Failed to ensure Claude permissions:', err);
  }
}

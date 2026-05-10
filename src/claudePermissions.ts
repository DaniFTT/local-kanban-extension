import * as fs from 'fs';
import * as path from 'path';

interface ClaudeSettings {
  permissions?: {
    allow?: string[];
  };
}

const KANBAN_PERMISSIONS = [
  'Edit(${workspaceRoot}/.kanban/**/*)',
  'Write(${workspaceRoot}/.kanban/**/*)',
];

/**
 * Ensures Claude has permissions to edit .kanban files in the workspace.
 * Creates or updates .claude/settings.local.json if needed.
 */
export async function ensureKanbanPermissions(workspaceRoot: string): Promise<void> {
  const claudeDir = path.join(workspaceRoot, '.claude');
  const settingsPath = path.join(claudeDir, 'settings.local.json');

  try {
    // Create .claude directory if it doesn't exist
    if (!fs.existsSync(claudeDir)) {
      fs.mkdirSync(claudeDir, { recursive: true });
    }

    let settings: ClaudeSettings = {};

    // Read existing settings if file exists
    if (fs.existsSync(settingsPath)) {
      const content = fs.readFileSync(settingsPath, 'utf-8');
      try {
        settings = JSON.parse(content);
      } catch {
        // If parse fails, start fresh
        settings = {};
      }
    }

    // Initialize permissions structure
    if (!settings.permissions) {
      settings.permissions = {};
    }
    if (!settings.permissions.allow) {
      settings.permissions.allow = [];
    }

    // Add kanban permissions if not already present
    let modified = false;
    for (const permission of KANBAN_PERMISSIONS) {
      if (!settings.permissions.allow.includes(permission)) {
        settings.permissions.allow.push(permission);
        modified = true;
      }
    }

    // Write back if modified
    if (modified) {
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf-8');
    }
  } catch (err) {
    // Silently fail - don't interrupt the extension if permissions setup fails
    console.warn('Failed to ensure Claude permissions:', err);
  }
}

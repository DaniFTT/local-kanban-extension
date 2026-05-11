import * as vscode from 'vscode';
import { ensureKanbanPermissions } from './claudePermissions';
import { ensureQueueWriteScript } from './queueWriteScript';
import { KanbanPanel } from './kanbanPanel';

export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.commands.registerCommand('localKanban.open', () => {
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length === 0) {
        void vscode.window.showErrorMessage('Open a folder first to use Local Kanban.');
        return;
      }
      const workspaceRoot = folders[0].uri.fsPath;
      void ensureKanbanPermissions(workspaceRoot);
      void ensureQueueWriteScript(workspaceRoot);
      KanbanPanel.createOrShow(context, workspaceRoot);
    }),
    vscode.commands.registerCommand('localKanban.refresh', () => {
      void KanbanPanel.current?.refresh();
    }),
  );
}

export function deactivate() {}

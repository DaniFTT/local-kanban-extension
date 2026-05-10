# Local Kanban

A VS Code extension that gives you a kanban board backed by markdown files inside your workspace. Designed for solo developers iterating with AI coding agents.

## Why

- No external service. No Jira API. No MCP token cost.
- Tasks are plain markdown in `.kanban/tasks/` — versioned with your code.
- Point your AI agent at a single task file and let it implement.

## Setup

```
npm install
npm run compile
```

Open this folder in VS Code and press `F5` to launch a development host with the extension loaded. In the dev host, open any project folder and run **Local Kanban: Open Board** from the Command Palette.

## Usage

1. Open a project folder.
2. Run **Local Kanban: Open Board** from the Command Palette.
3. Click `+` on a column to create a task. Fill in title, type, priority, description (markdown).
4. Drag cards between columns: To Do, In Progress, Blocked, Done.
5. Click a card to edit. Use **Copy agent prompt** to get a one-line prompt that points your agent at the task file.

External edits to the markdown files (by you or by an AI agent) are picked up automatically — the board refreshes via a file watcher.

## File layout

```
.kanban/
  README.md
  tasks/
    TASK-001.md
    TASK-002.md
```

Each task file:

```markdown
---
id: TASK-001
title: "Add login screen"
type: story
status: in-progress
priority: high
created: 2026-05-09T15:23:00.000Z
updated: 2026-05-09T15:23:00.000Z
assignee: "claude"
---

Implement the login screen with email/password fields...
```

## Working with AI agents

The intended flow:

1. Create the task in the kanban — describe what you want in the description body.
2. Click the card and press **Copy agent prompt**.
3. Paste in your AI agent chat (Claude Code, Cursor, etc.).
4. The agent reads the markdown file directly. When done, it can update the `status:` field to `done` (the kanban refreshes automatically), or you drag the card.

The default prompt produced by **Copy agent prompt**:

> Read .kanban/tasks/TASK-001.md and implement the task described there. Update the file's frontmatter status to "in-progress" when you start and "done" when you finish.

## Status

v0.1 — single workspace folder, markdown storage, drag-and-drop, file-watcher refresh. No multi-board, no labels, no due dates yet.

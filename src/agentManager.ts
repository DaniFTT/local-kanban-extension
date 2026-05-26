import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { JSONL_POLL_INTERVAL_MS } from './agentConstants';
import { readNewLines, startFileWatching } from './fileWatcher';
import { cancelTimer, type StatusListener } from './timerManager';
import type { AgentState } from './agentTypes';

// Guidance clause injected into every agent prompt. Claude Code's command
// inspector runs a "simple_expansion" safety check on Bash commands: any
// stderr-suppression redirection like `2>$null` (PowerShell) or `2>/dev/null`
// (bash) is flagged with a "Contains simple_expansion" approval prompt, even
// when an allow rule (e.g. `Bash(ls:*)`) would otherwise cover the command.
// That prompt interrupts autonomous flow, and agents reliably reach for those
// redirections when they probe for optional files (e.g. `ls .kanban/plans/`
// before reading a plan). The fix is at the prompt layer: tell the agent up
// front to prefer the file tools (Read/Glob/LS) for inspection and to keep any
// bash commands they DO run free of these redirections. Inserted into every
// prompt branch so it applies to plan, improve-plan, review, and impl agents.
const NO_STDERR_REDIRECTION_TIP =
  `keep Bash commands free of stderr-suppression redirections — do NOT append '2>$null' (PowerShell) or '2>/dev/null' (bash) to commands you run; ` +
  `Claude Code flags those with a 'Contains simple_expansion' approval prompt that interrupts the flow even when the underlying command (ls, dir, etc.) is already allowed; ` +
  `for listing files or checking whether a path exists, use the Read, Glob, or LS file tools instead of running 'ls', 'dir', or 'Get-ChildItem' from Bash`;

export function getProjectDirPath(cwd?: string): string {
  const workspacePath = cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
  const dirName = workspacePath.replace(/[^a-zA-Z0-9-]/g, '-');
  const projectDir = path.join(os.homedir(), '.claude', 'projects', dirName);

  if (!fs.existsSync(projectDir)) {
    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    try {
      if (fs.existsSync(projectsRoot)) {
        const lower = dirName.toLowerCase();
        const match = fs.readdirSync(projectsRoot).find((c) => c.toLowerCase() === lower);
        if (match) return path.join(projectsRoot, match);
      }
    } catch {
      /* ignore */
    }
  }
  return projectDir;
}

export interface LaunchDeps {
  nextAgentId: { current: number };
  nextTerminalIndex: { current: number };
  agents: Map<number, AgentState>;
  pollingTimers: Map<number, ReturnType<typeof setInterval>>;
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>;
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>;
  jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>;
  onStatus: StatusListener;
  onAgentCreated: (agent: AgentState) => void;
}

export interface LaunchOptions {
  /** Task ID to link this agent to (use '__context__' for the context-generation agent) */
  taskId: string;
  /** Relative path to the task's .md file — used in the initial prompt preamble */
  taskRelPath: string;
  /** Full markdown content of the task file — sent verbatim in the initial prompt */
  taskContent: string;
  /** Model ID to pass to claude --model, empty string for default */
  modelId: string;
  /** Display name for the agent terminal */
  taskTitle: string;
  /** Session ID to reuse (for resume); if empty, generates a new UUID */
  sessionId?: string;
  /**
   * When set, overrides the auto-built task prompt entirely.
   * Used for utility agents (e.g. context generation) that don't follow the task pattern.
   */
  initialPrompt?: string;
  /**
   * Relative path to the project context file.
   * When set, the task prompt will include a preamble pointing to it and a
   * closing instruction to update it after the task is complete.
   */
  contextRelPath?: string;
  /**
   * Relative paths to parent dependency task files. When set, the agent is
   * instructed to read these for additional context — they are tasks that had
   * to complete before this one could start, and may contain decisions or
   * artifacts this task should build on.
   */
  dependencyRelPaths?: string[];
  /**
   * When true, the prompt tells the agent that as soon as it marks this task
   * "done", the kanban system will automatically launch any newly-unblocked
   * dependent tasks in the same phase — so the agent should focus on finishing
   * cleanly and updating context, and need not chain itself.
   */
  cascadeMode?: boolean;
  /**
   * Overrides the terminal cwd (defaults to the active workspace folder).
   * Used in worktree mode to launch the agent inside its isolated worktree.
   */
  cwd?: string;
  /**
   * 'queue-write' (default): agent uses the queue-write protocol on every project file write.
   * 'worktree': agent works in an isolated git worktree, edits files directly without locking;
   *             the host commits/pushes/opens the PR when the task transitions to 'done'.
   */
  writeMode?: 'queue-write' | 'worktree';
  /**
   * When true, build a review-mode prompt instead of an implementation prompt.
   * The agent reads context.md and the task .md, analyzes the PR/branch, and
   * either merges (with manual permission) or marks the task as needing changes.
   */
  reviewMode?: boolean;
  /** PR URL passed to a review-mode agent so it can run `gh pr` commands against the right PR. */
  prUrl?: string;
  /** Branch name passed to a review-mode agent (alternative locator for `gh pr` and `git merge`). */
  branchName?: string;
  /** Base branch the review-mode agent should merge into (defaults to main). */
  baseBranch?: string;
  /**
   * When true, build a plan-mode prompt: the agent reads context+task, develops
   * a plan, writes it to planFileRelPath, marks the task as blocked, and stops
   * without making any implementation changes.
   */
  planMode?: boolean;
  /**
   * Relative path where the plan-mode agent should write its plan markdown.
   * Required when planMode is true.
   */
  planFileRelPath?: string;
  /**
   * Relative path to an existing plan file. When set on a non-plan-mode launch,
   * the agent is told to read the plan first and follow it during implementation.
   */
  planFileToFollow?: string;
  /**
   * When true (only meaningful with planMode=true), build an "improve plan"
   * prompt: the agent reads the EXISTING plan file plus context + deps, then
   * asks the user what they want to adjust before rewriting the plan file.
   * Used when the user clicks "Improve Plan" from the See Plan modal.
   */
  improvePlan?: boolean;
  /**
   * Optional message to send as the next user turn AFTER a session is resumed.
   * Only honored when `sessionId` is set (resume mode). Used by Resume Work to
   * nudge the agent with "continue the work from where you stopped" so the
   * agent re-engages immediately instead of waiting for a manual user turn.
   */
  resumePrompt?: string;
}

export function launchTaskAgent(deps: LaunchDeps, opts: LaunchOptions): AgentState {
  const folders = vscode.workspace.workspaceFolders;
  const cwd = opts.cwd || folders?.[0]?.uri.fsPath || os.homedir();
  const isWorktreeMode = opts.writeMode === 'worktree';
  const idx = deps.nextTerminalIndex.current++;
  const id = deps.nextAgentId.current++;

  const sessionId = opts.sessionId || crypto.randomUUID();
  const isResume = !!opts.sessionId;

  const terminalName = `Kanban Agent [${opts.taskId}] #${idx} — ${opts.taskTitle.slice(0, 30)}`;
  const terminal = vscode.window.createTerminal({ name: terminalName, cwd });
  terminal.show();

  const modelFlag = opts.modelId ? ` --model ${opts.modelId}` : '';

  if (isResume) {
    // Resume an existing session: use `--resume <id>`, NOT `--session-id <id>`.
    // The two flags do different things: `--session-id` CREATES a new session
    // with the given ID and errors with "Session ID <id> is already in use"
    // when a JSONL for that ID already exists; `--resume` re-attaches to the
    // existing JSONL transcript and replays history. If a resumePrompt is
    // provided, send it as a positional argument so claude submits it as the
    // next user turn immediately after restoring history — this is what makes
    // Resume Work re-engage a paused/killed session without the user needing
    // to type anything in the terminal.
    if (opts.resumePrompt) {
      const escapedResume =
        process.platform === 'win32'
          ? opts.resumePrompt.replace(/'/g, "''")
          : opts.resumePrompt.replace(/'/g, "'\\''");
      terminal.sendText(`claude --resume ${sessionId}${modelFlag} '${escapedResume}'`);
    } else {
      terminal.sendText(`claude --resume ${sessionId}${modelFlag}`);
    }
  } else {
    // Build a SINGLE-LINE prompt that references file paths rather than embedding
    // content.  Single-line avoids the PowerShell 5.1 bug where multiline strings
    // are split into separate argv entries when passed to native executables.
    let taskPrompt: string;
    if (opts.initialPrompt !== undefined) {
      taskPrompt = opts.initialPrompt; // callers guarantee this is already single-line
    } else if (opts.planMode) {
      const planParts: string[] = [];
      if (opts.contextRelPath) {
        planParts.push(`read '${opts.contextRelPath}' for project context`);
      }
      if (opts.dependencyRelPaths && opts.dependencyRelPaths.length > 0) {
        const list = opts.dependencyRelPaths.map((p) => `'${p}'`).join(', ');
        planParts.push(`read ${list} — these are parent dependency task(s) completed before this one`);
      }
      planParts.push(`read '${opts.taskRelPath}' to fully understand what is being asked`);
      const planPath = opts.planFileRelPath || `.kanban/plans/${opts.taskId}.md`;
      if (opts.improvePlan) {
        planParts.push(
          `read '${planPath}' — this is the EXISTING implementation plan that was already produced for this task; the user wants to revise it, not start from scratch`
        );
        planParts.push(
          `you are a PLANNING agent in REVISE mode — your job is to refine the existing plan based on the user's feedback, NOT to implement anything; ` +
          `do not edit any project source files, do not run any build/test/git commands, only read files needed to understand the work and rewrite the plan file`
        );
        planParts.push(NO_STDERR_REDIRECTION_TIP);
        planParts.push(
          `BEFORE editing the plan, ask the user directly in this conversation what they want to adjust about the existing plan — wait for their answer; ` +
          `phrase the opening question as something like "I've read the existing plan. What would you like to adjust, add, remove, or rethink?" and let them drive the conversation; ` +
          `as they describe changes, surface any new ambiguities, decision points, or trade-offs that arise from those changes and ask about each one (one at a time or in tightly-related small batches), do NOT pick silent defaults, do NOT bury unresolved choices in the rewritten plan, do NOT save open questions to the file for the executor; ` +
          `the goal is that by the time you rewrite the plan, every revision decision is already made`
        );
        planParts.push(
          `ONLY AFTER all the user's adjustments and follow-up questions have been resolved, rewrite the plan at '${planPath}' incorporating the revisions — keep the same overall structure (summary of goal, files to be touched with rationale, concrete steps in order, edge cases, decisions with brief rationale) but reflect the new choices; ` +
          `do NOT include an "Open questions" or "TBD" or "To decide" section`
        );
        planParts.push(
          `MANDATORY FINAL STEP — after rewriting the plan, update the task frontmatter on '${opts.taskRelPath}': ` +
          `(1) ensure the planFile field is exactly '${planPath}' (set it if missing or different); ` +
          `(2) set the status field to exactly 'blocked' — do NOT use 'review', 'done', 'in-progress', or any other value, even though you are inside a git worktree the planning phase ALWAYS ends in 'blocked' so the user can read the plan and click "Start Implementation" before any code is written; ` +
          `then Read the task file and confirm both fields are present and that status reads exactly 'blocked' — retry if they are not`
        );
        planParts.push(`then stop — do NOT begin implementing, do NOT commit, do NOT push, do NOT open a PR — implementation and PR creation belong to the next agent the user explicitly launches via "Start Implementation"`);
      } else {
        planParts.push(
          `you are a PLANNING agent — your job is to produce a detailed implementation plan in markdown, NOT to implement anything; ` +
          `do not edit any project source files, do not run any build/test/git commands, only read files needed to understand the work`
        );
        planParts.push(NO_STDERR_REDIRECTION_TIP);
        planParts.push(
          `BEFORE writing the plan, identify every ambiguity, decision point, or open question that would affect the implementation — things like which library to use, where a new file should live, what naming convention to follow, how to handle edge cases, scope boundaries, UX choices, trade-offs between approaches, anything where a reasonable engineer could pick differently and the user might have a preference; ` +
          `for EACH such question, ask the user directly in this conversation and WAIT for their answer before moving on — ask them one at a time (or in small focused batches when they are tightly related), do NOT proceed to write the plan with unresolved questions, do NOT just pick a default and bury the choice in the plan, do NOT save the questions to the plan file for the executor to figure out later; ` +
          `the goal is that by the time the plan is written, EVERY decision is already made and the executing agent has zero ambiguity to resolve`
        );
        planParts.push(
          `ONLY AFTER all your clarifying questions have been answered, write a complete implementation plan to '${planPath}' covering: a summary of the goal, every file that will be touched (with brief rationale), the concrete steps in order, edge cases to handle, and the decisions you arrived at with the user (record what was decided and, briefly, why) — be thorough and specific so a different agent can execute it without re-reading the task and without having to make any new judgment calls; ` +
          `do NOT include an "Open questions" or "TBD" or "To decide" section — if anything is still open you have not finished asking yet`
        );
        planParts.push(
          `MANDATORY FINAL STEP — after the plan file is written, you MUST update the task frontmatter on '${opts.taskRelPath}': ` +
          `(1) set the planFile field to exactly '${planPath}' (this exact string, no variations, no trimming, no quoting changes); ` +
          `(2) set the status field to exactly 'blocked' — do NOT use 'review', 'done', 'in-progress', or any other value, even though you are inside a git worktree the planning phase ALWAYS ends in 'blocked' so the user can read the plan and click "Start Implementation" before any code is written; review and done are end-states for implementation agents, not for you; ` +
          `the kanban UI only shows the "Start Implementation" button when planFile is set on the task AND status is 'blocked', so if you skip this step or pick the wrong status value the user cannot continue — this is non-negotiable, do it even if the plan file write was the last interesting thing in the session; ` +
          `after the edit, Read the task file again and verify both fields are present in the frontmatter and that status reads exactly 'blocked' — if they are not, retry the edit until they are`
        );
        planParts.push(`then stop — do NOT begin implementing, do NOT commit, do NOT push, do NOT open a PR — implementation and PR creation belong to the next agent the user explicitly launches via "Start Implementation"`);
      }
      taskPrompt = planParts.join(', then ');
    } else if (opts.reviewMode) {
      const reviewParts: string[] = [];
      if (opts.contextRelPath) {
        reviewParts.push(`read '${opts.contextRelPath}' for project context`);
      }
      reviewParts.push(`read '${opts.taskRelPath}' to understand what the task asked for`);
      const prRef = opts.prUrl || (opts.branchName ? opts.branchName : '');
      const base = opts.baseBranch || 'main';
      const branchSpec = opts.branchName ? `${base}...${opts.branchName}` : base;
      const diffCmd = prRef ? `gh pr diff ${prRef}` : `git diff ${branchSpec}`;
      const mergeCmd = prRef ? `gh pr merge ${prRef} --merge` : `gh pr merge --merge`;
      reviewParts.push(
        `you are a code-review agent reviewing the pull request for this task (PR: ${opts.prUrl || '(unknown)'}, branch: ${opts.branchName || '(unknown)'}, base: ${base}) — your job is to verify the work matches what the task asked for and then merge it if everything is good`
      );
      if (isWorktreeMode) {
        reviewParts.push(
          `you are running inside an isolated git worktree of the same repository — your current working directory is that worktree, and it shares git history and the 'origin' remote with the main workspace, ` +
          `so run ALL git and gh commands directly from your current directory; ` +
          `do NOT prefix any command with 'cd' to navigate to the main workspace or any other directory — the worktree IS a fully-functional git checkout and 'git fetch origin', 'git push', 'gh pr ...' all work correctly from here; ` +
          `the kanban task file and context file are referenced above by absolute paths only because they live in the main workspace's '.kanban/' directory (which is not copied into the worktree) — that is for Read/Edit ONLY and is not a reason to cd anywhere for git operations`
        );
      }
      reviewParts.push(NO_STDERR_REDIRECTION_TIP);
      reviewParts.push(`inspect the changes with: ${diffCmd}`);
      reviewParts.push(`verify the implementation matches the task description, that the code is sane, and that nothing obviously regresses`);
      reviewParts.push(
        `IF YOU FIND PROBLEMS: do NOT merge — append a short ## Review feedback section at the bottom of '${opts.taskRelPath}' describing exactly what needs to change, then set the frontmatter field 'reviewState' to changes-requested on '${opts.taskRelPath}' (keep status as review), then stop`
      );
      reviewParts.push(
        `IF EVERYTHING LOOKS GOOD: set frontmatter 'reviewState' to approved on '${opts.taskRelPath}', then before merging run 'git fetch origin ${base}' from your current directory (do NOT cd anywhere) and check whether the PR can merge cleanly — if there are conflicts, resolve them carefully so neither side's changes are silently dropped (favor the PR's intent on files it touched and the base on files it did not), commit the resolution to the PR branch and push, then continue`
      );
      reviewParts.push(
        `BEFORE actually merging you MUST explicitly request permission from the user by invoking the merge command: ${mergeCmd} — the kanban harness intentionally requires manual approval for 'gh pr merge', so the permission prompt IS the approval gate; do NOT work around it, do NOT use git push to main, do NOT use any other bypass`
      );
      reviewParts.push(
        `AFTER THE MERGE COMPLETES: set the frontmatter status to done and reviewState to (empty string) on '${opts.taskRelPath}'`
      );
      taskPrompt = reviewParts.join(', then ');
    } else {
      const parts: string[] = [];
      if (opts.contextRelPath) {
        parts.push(`read '${opts.contextRelPath}' for project context`);
      }
      if (opts.dependencyRelPaths && opts.dependencyRelPaths.length > 0) {
        const list = opts.dependencyRelPaths.map((p) => `'${p}'`).join(', ');
        parts.push(`read ${list} — these are parent dependency task(s) that were completed before this one, study them for context on decisions and artifacts you should build on`);
      }
      if (opts.planFileToFollow) {
        parts.push(
          `read '${opts.planFileToFollow}' — this is the implementation plan that was already developed by a planning agent; ` +
          `you MUST follow this plan; deviate only if you discover the plan is wrong or infeasible, and in that case note the deviation at the bottom of the plan file before proceeding`
        );
      }
      parts.push(`read '${opts.taskRelPath}' and implement the task described there`);
      parts.push(NO_STDERR_REDIRECTION_TIP);
      const finishStatus = isWorktreeMode ? 'review' : 'done';
      parts.push(`set the frontmatter status to in-progress when starting`);
      if (isWorktreeMode) {
        parts.push(
          `you are running inside an isolated git worktree — you have your own complete checkout of the repository, ` +
          `so you can edit any project file directly with the Edit or Write tool without locking or coordination; ` +
          `the kanban-state files (the task .md at the absolute path above, and the project context.md) live in the parent workspace, not in this worktree, so use the absolute paths exactly as given — do NOT rewrite them as relative paths; ` +
          `when you mark the task as review the kanban host will automatically commit your worktree changes, push the branch to origin, and open a pull request — you do NOT need to run git or gh yourself; ` +
          `do NOT set the status to done — review is the correct end state for an implementation agent in worktree mode (a separate review step or PR merge transitions it to done later)`
        );
      } else {
        parts.push(
          `for every project file you need to modify use the queue-write protocol — this serializes writes per file so two agents never clobber each other: ` +
          `(1) do all your thinking, planning, and information-gathering BEFORE locking — the lock should be held for seconds, not minutes; ` +
          `(2) when you are ready to write, run the Bash tool: on PowerShell '$token = (node .kanban/queue-write.js lock <file>)', on bash 'token=$(node .kanban/queue-write.js lock <file>)' — this blocks until exclusive write access is granted (typically instant; can wait up to 30 min if another agent holds the lock); ` +
          `(3) immediately use the Read tool to re-read <file> — it may have changed while you waited, so your earlier reads are stale; ` +
          `(4) apply your edits to <file> directly with the Edit or Write tool (NO .edit-* working copies, NO merge step); ` +
          `(5) immediately run 'node .kanban/queue-write.js unlock <file> $token' to release the lock so other agents can take their turn — do not delay this`
        );
      }
      if (opts.contextRelPath) {
        parts.push(`after completing add a brief entry under ## Recent Changes in '${opts.contextRelPath}'`);
      }
      parts.push(
        `MANDATORY FINAL STEP — before you end the session you MUST do the following two things on '${opts.taskRelPath}' in this exact order: ` +
        `(1) write a '## Resolution Track' section at the bottom of the file summarizing the work — if a '## Resolution Track' heading already exists at the end of the file, REPLACE its body; otherwise add a NEW '## Resolution Track' heading after the existing description (do NOT modify the description text above it); ` +
        `the section MUST contain 1-4 short paragraphs of substantive content explaining what was implemented, which files were changed and why, any non-obvious decisions or trade-offs, and anything a reviewer should pay extra attention to — be specific and concrete, NOT generic; an empty heading or a one-line placeholder like "done" or "implemented" does NOT count and is forbidden; ` +
        (isWorktreeMode
          ? `this section will be used verbatim as the pull request description, so write it as if a teammate were reading the PR; `
          : `this section is what the user reads when reviewing the task; `) +
        `(2) ONLY AFTER the Resolution Track is written, set the frontmatter status field to exactly '${finishStatus}' — not before, not at the same time, AFTER; ` +
        `then Read the task file one more time and verify both that the '## Resolution Track' heading is present at the bottom with non-empty body content AND that the frontmatter status reads exactly '${finishStatus}' — if either is missing or wrong, retry the edits until both are correct; ` +
        `the Resolution Track is NON-NEGOTIABLE — skipping it, leaving it empty, or setting the status before writing it is a task failure regardless of how well the implementation itself went, because downstream tooling (PR descriptions in worktree mode, review UI in queue-write mode) depends on it being present`
      );
      if (opts.cascadeMode) {
        parts.push(`once you mark this task done the kanban will automatically launch a new agent session for any task that was blocked only by this one — you do not need to chain manually, just finish cleanly`);
      }
      taskPrompt = parts.join(', then ');
    }

    // Wrap in single quotes so the shell treats it as a literal string.
    // Single-quoted strings are literal in both PowerShell and bash — no
    // interpolation, no backslash escaping, no newline splitting.
    // The only character that cannot appear inside is a single quote itself;
    // escape it by ending the string, inserting a literal quote, and reopening.
    const escapedPrompt =
      process.platform === 'win32'
        ? taskPrompt.replace(/'/g, "''")        // PowerShell: '' inside single-quoted string
        : taskPrompt.replace(/'/g, "'\\''");    // bash: end-quote \ re-open
    terminal.sendText(`claude --session-id ${sessionId}${modelFlag} '${escapedPrompt}'`);
  }

  const projectDir = getProjectDirPath(cwd);
  const jsonlFile = path.join(projectDir, `${sessionId}.jsonl`);

  const agent: AgentState = {
    id,
    sessionId,
    taskId: opts.taskId,
    terminalRef: terminal,
    projectDir,
    jsonlFile,
    fileOffset: 0,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    status: 'idle',
    hookDelivered: false,
    hadToolsInTurn: false,
    lastDataAt: Date.now(),
    name: terminalName,
    cwd,
    startedAt: Date.now(),
    reviewMode: opts.reviewMode === true,
    planMode: opts.planMode === true,
  };

  deps.agents.set(id, agent);
  deps.onAgentCreated(agent);

  let pollCount = 0;
  const pollTimer = setInterval(() => {
    pollCount++;
    try {
      if (fs.existsSync(agent.jsonlFile)) {
        clearInterval(pollTimer);
        deps.jsonlPollTimers.delete(id);
        startFileWatching(
          id,
          deps.agents,
          deps.pollingTimers,
          deps.waitingTimers,
          deps.permissionTimers,
          deps.onStatus,
        );
        readNewLines(id, deps.agents, deps.waitingTimers, deps.permissionTimers, deps.onStatus);
      } else if (pollCount > 60) {
        clearInterval(pollTimer);
        deps.jsonlPollTimers.delete(id);
      }
    } catch {
      /* ignore */
    }
  }, JSONL_POLL_INTERVAL_MS);
  deps.jsonlPollTimers.set(id, pollTimer);

  return agent;
}

export function removeAgent(
  agentId: number,
  agents: Map<number, AgentState>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>,
): void {
  if (!agents.has(agentId)) return;
  const jp = jsonlPollTimers.get(agentId);
  if (jp) clearInterval(jp);
  jsonlPollTimers.delete(agentId);
  const pt = pollingTimers.get(agentId);
  if (pt) clearInterval(pt);
  pollingTimers.delete(agentId);
  cancelTimer(agentId, waitingTimers);
  cancelTimer(agentId, permissionTimers);
  agents.delete(agentId);
}

export function disposeAllAgents(
  agents: Map<number, AgentState>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>,
): void {
  for (const id of [...agents.keys()]) {
    removeAgent(id, agents, pollingTimers, waitingTimers, permissionTimers, jsonlPollTimers);
  }
}

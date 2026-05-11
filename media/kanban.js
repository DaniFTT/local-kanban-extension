(function () {
  const vscode = acquireVsCodeApi();

  const TASK_COLUMNS = [
    { status: 'todo', title: 'To Do' },
    { status: 'in-progress', title: 'In Progress' },
    { status: 'blocked', title: 'Blocked' },
    { status: 'done', title: 'Done' },
  ];
  const AGENT_COLUMNS = [
    { status: 'running', title: 'Trabalhando', dot: 'running' },
    { status: 'waiting', title: 'Aguardando', dot: 'waiting' },
    { status: 'done', title: 'Concluído', dot: 'done' },
  ];

  // ── State ──────────────────────────────────────────────────────────────────
  let tasks = [];
  let phases = [];
  let activePhase = '';
  let agents = [];
  let contextExists = false;
  let editingTaskId = null;
  let writeMode = 'queue-write'; // 'queue-write' | 'worktree'

  const saved = vscode.getState() || {};
  let currentView = saved.view || 'tasks'; // 'tasks' | 'agents'

  // ── DOM refs ───────────────────────────────────────────────────────────────
  const app = document.getElementById('app');
  const viewTabs = document.getElementById('view-tabs');
  const phaseBar = document.getElementById('phase-bar');
  const board = document.getElementById('board');
  const agentBoard = document.getElementById('agent-board');
  const modalBackdrop = document.getElementById('modal-backdrop');
  const modal = document.getElementById('modal');

  // ── Top-level render ───────────────────────────────────────────────────────
  function render() {
    app.className = `view-${currentView}`;
    renderViewTabs();
    if (currentView === 'tasks') {
      renderPhaseBar();
      renderBoard();
    } else {
      renderAgentBoard();
    }
  }

  // ── View tabs ──────────────────────────────────────────────────────────────
  function renderViewTabs() {
    const agentBadge = agents.filter((a) => a.status === 'waiting').length;
    const ctxLabel = contextExists ? '✓ Context' : 'Set Context';
    const ctxClass = contextExists ? 'context-btn context-btn-set' : 'context-btn';
    const modeTitle = writeMode === 'worktree'
      ? 'Worktree mode: each agent gets an isolated git worktree; host opens a PR when the task is done.'
      : 'Queue-write mode: agents share the workspace and serialize writes per file via .kanban/queue-write.js.';
    viewTabs.innerHTML = `
      <button class="view-tab ${currentView === 'tasks' ? 'active' : ''}" data-view="tasks">Tarefas</button>
      <button class="view-tab ${currentView === 'agents' ? 'active' : ''}" data-view="agents">
        Agents${agentBadge > 0 ? ` <span class="phase-badge">${agentBadge}</span>` : ''}
      </button>
      <select id="write-mode-select" class="write-mode-select write-mode-${writeMode}" title="${modeTitle}">
        <option value="queue-write" ${writeMode === 'queue-write' ? 'selected' : ''}>Queue-write</option>
        <option value="worktree" ${writeMode === 'worktree' ? 'selected' : ''}>Worktree</option>
      </select>
      <button class="${ctxClass}" id="context-btn" title="Project context file for AI agents">${ctxLabel}</button>`;
    viewTabs.querySelectorAll('.view-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentView = btn.dataset.view;
        vscode.setState({ ...vscode.getState(), view: currentView });
        render();
      });
    });
    document.getElementById('context-btn').addEventListener('click', () => {
      vscode.postMessage({ type: 'getContext' });
    });
    document.getElementById('write-mode-select').addEventListener('change', (e) => {
      vscode.postMessage({ type: 'setWriteMode', mode: e.target.value });
    });
  }

  // ── Phase bar ──────────────────────────────────────────────────────────────
  function renderPhaseBar() {
    const tabs = phases
      .map((p) => {
        const open = tasks.filter((t) => t.phase === p.id && t.status !== 'done').length;
        const isActive = activePhase === p.id;
        return `
          <div class="phase-tab-wrap ${p.status === 'archived' ? 'phase-archived' : ''}">
            <button class="phase-tab ${isActive ? 'active' : ''}" data-id="${escapeAttr(p.id)}">
              ${escapeHtml(p.name)}
              ${open > 0 ? `<span class="phase-badge">${open}</span>` : ''}
            </button>
            <button class="phase-edit-btn" data-phase-id="${escapeAttr(p.id)}" title="Editar fase">✎</button>
          </div>`;
      })
      .join('');

    const eligibleCount = activePhase
      ? countEligibleTasksInPhase(activePhase)
      : 0;
    const startAiBtn = activePhase
      ? `<button class="btn phase-start-ai-btn" title="Inicia agents para todas as tarefas pendentes (sem dependências) desta fase, lançando dependentes automaticamente quando seus pais terminarem"${eligibleCount === 0 ? ' disabled' : ''}>⚡ Start to-dos by AI${eligibleCount > 0 ? ` <span class="phase-badge">${eligibleCount}</span>` : ''}</button>`
      : '';

    phaseBar.innerHTML = `
      <div class="phase-bar-inner">
        <div class="phase-tabs">
          <button class="phase-tab ${activePhase === '' ? 'active' : ''}" data-id="">Todas</button>
          ${tabs}
        </div>
        <div class="phase-bar-actions">
          ${startAiBtn}
          <button class="btn btn-secondary phase-new-btn">+ Nova fase</button>
        </div>
      </div>`;

    phaseBar.querySelectorAll('.phase-tab').forEach((btn) =>
      btn.addEventListener('click', () => vscode.postMessage({ type: 'switchPhase', id: btn.dataset.id })),
    );
    phaseBar.querySelectorAll('.phase-edit-btn').forEach((btn) =>
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const p = phases.find((p) => p.id === btn.dataset.phaseId);
        if (p) openEditPhaseModal(p);
      }),
    );
    phaseBar.querySelector('.phase-new-btn').addEventListener('click', openCreatePhaseModal);
    const startAiEl = phaseBar.querySelector('.phase-start-ai-btn');
    if (startAiEl) startAiEl.addEventListener('click', () => openConfirmStartAllByAI(activePhase));
  }

  function countEligibleTasksInPhase(phaseId) {
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const depsMet = (t) =>
      (t.blockedBy || []).every((depId) => taskById.get(depId)?.status === 'done');
    const hasActiveAgent = (taskId) =>
      agents.some((a) => a.taskId === taskId && a.status !== 'done');
    return tasks.filter((t) =>
      t.phase === phaseId &&
      t.status !== 'done' &&
      !hasActiveAgent(t.id) &&
      depsMet(t),
    ).length;
  }

  // ── Task board ─────────────────────────────────────────────────────────────
  function renderBoard() {
    const visible = activePhase === '' ? tasks : tasks.filter((t) => t.phase === activePhase);
    board.innerHTML = '';
    for (const col of TASK_COLUMNS) {
      const colTasks = visible.filter((t) => t.status === col.status);
      const colEl = document.createElement('div');
      colEl.className = 'column';
      colEl.innerHTML = `
        <div class="column-header">
          <span class="column-title">${escapeHtml(col.title)} <span class="column-count">${colTasks.length}</span></span>
          <button class="add-btn" title="Adicionar tarefa">+</button>
        </div>
        <div class="column-body" data-status="${col.status}"></div>`;
      const body = colEl.querySelector('.column-body');
      colTasks.forEach((t) => body.appendChild(makeTaskCard(t)));
      if (colTasks.length === 0) {
        const e = document.createElement('div');
        e.className = 'empty';
        e.textContent = 'Nenhuma tarefa';
        body.appendChild(e);
      }
      body.addEventListener('dragover', (e) => { e.preventDefault(); body.classList.add('drag-over'); });
      body.addEventListener('dragleave', (e) => { if (e.target === body) body.classList.remove('drag-over'); });
      body.addEventListener('drop', (e) => {
        e.preventDefault(); body.classList.remove('drag-over');
        const id = e.dataTransfer.getData('text/plain');
        if (id) vscode.postMessage({ type: 'move', id, status: col.status });
      });
      colEl.querySelector('.add-btn').addEventListener('click', () => openCreateTaskModal(col.status));
      board.appendChild(colEl);
    }
  }

  function makeTaskCard(t) {
    const el = document.createElement('div');
    el.className = 'card';
    el.draggable = true;

    const phaseTag = activePhase === '' && t.phase
      ? `<span class="tag tag-phase">${escapeHtml(phaseLabel(t.phase))}</span>` : '';
    const assigneeTag = t.assignee
      ? `<span class="tag tag-assignee">@${escapeHtml(t.assignee)}</span>` : '';
    const modelTag = t.model
      ? `<span class="tag tag-model" title="${escapeAttr(t.model)}">${escapeHtml(shortModel(t.model))}</span>` : '';
    const blockedByTag = t.blockedBy && t.blockedBy.length > 0
      ? `<span class="tag tag-blocked-by" title="Bloqueada por: ${escapeAttr(t.blockedBy.join(', '))}">⛔ ${t.blockedBy.length}</span>` : '';

    // Determine agent actions for this task
    const linkedAgent = agents.find((a) => a.taskId === t.id);
    let actionButtons = '';
    if (t.status === 'todo') {
      actionButtons = `<button class="card-btn card-btn-primary" data-action="start-work" data-task-id="${escapeAttr(t.id)}">▶ Start Work</button>`;
    } else if (linkedAgent) {
      actionButtons = `<button class="card-btn" data-action="go-to-agent" data-agent-id="${linkedAgent.id}">Go to Agent</button>`;
    } else if (t.sessionId && (t.status === 'in-progress' || t.status === 'blocked')) {
      actionButtons = `<button class="card-btn" data-action="resume-task" data-task-id="${escapeAttr(t.id)}">↩ Resume Task</button>`;
    }

    el.innerHTML = `
      <div class="card-id">${escapeHtml(t.id)}</div>
      <div class="card-title">${escapeHtml(t.title)}</div>
      <div class="card-meta">
        <span class="tag tag-${t.type}">${escapeHtml(t.type)}</span>
        <span class="tag tag-${t.priority}">${escapeHtml(t.priority)}</span>
        ${phaseTag}${assigneeTag}${modelTag}${blockedByTag}
      </div>
      ${actionButtons ? `<div class="card-actions">${actionButtons}</div>` : ''}`;

    el.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const { action, taskId, agentId } = e.currentTarget.dataset;
        if (action === 'start-work') openConfirmStartWork(taskId);
        else if (action === 'go-to-agent') vscode.postMessage({ type: 'focusAgent', agentId: parseInt(agentId) });
        else if (action === 'resume-task') openConfirmResumeTask(taskId);
      });
    });
    el.addEventListener('click', () => openEditTaskModal(t));
    el.addEventListener('dragstart', (e) => {
      el.classList.add('dragging');
      e.dataTransfer.setData('text/plain', t.id);
      e.dataTransfer.effectAllowed = 'move';
    });
    el.addEventListener('dragend', () => el.classList.remove('dragging'));
    return el;
  }

  // ── Agent board ────────────────────────────────────────────────────────────
  function renderAgentBoard() {
    agentBoard.innerHTML = '';
    for (const col of AGENT_COLUMNS) {
      const colAgents = agents.filter((a) =>
        col.status === 'running' ? (a.status === 'running' || a.status === 'idle') : a.status === col.status,
      );
      const colEl = document.createElement('div');
      colEl.className = 'column';
      colEl.innerHTML = `
        <div class="column-header">
          <span class="column-title">
            <span class="status-dot status-dot-${col.dot}"></span>
            ${escapeHtml(col.title)}
            <span class="column-count">${colAgents.length}</span>
          </span>
        </div>
        <div class="column-body"></div>`;
      const body = colEl.querySelector('.column-body');
      colAgents.forEach((a) => body.appendChild(makeAgentCard(a)));
      if (colAgents.length === 0) {
        const e = document.createElement('div');
        e.className = 'empty';
        e.textContent = 'Nenhum agent';
        body.appendChild(e);
      }
      agentBoard.appendChild(colEl);
    }
    if (agents.length === 0) {
      const hint = document.createElement('div');
      hint.style.cssText = 'grid-column:1/-1;text-align:center;color:var(--vscode-descriptionForeground);padding:40px;font-size:13px;';
      hint.textContent = 'Nenhum agent ativo. Abra a visão Tarefas e clique em "▶ Start Work" em uma tarefa.';
      agentBoard.appendChild(hint);
    }
  }

  function makeAgentCard(a) {
    const el = document.createElement('div');
    el.className = `agent-card status-${a.status}`;
    const elapsed = formatElapsed(a.startedAt);
    const taskInfo = a.taskId ? `<div class="agent-card-id">${escapeHtml(a.taskId)}</div>` : '';
    const toolLine = a.currentTool
      ? `<div class="agent-card-tool">${escapeHtml(a.currentTool)}</div>` : '';
    el.innerHTML = `
      ${taskInfo}
      <div class="agent-card-title">${escapeHtml(a.taskTitle || a.name)}</div>
      ${toolLine}
      <div class="agent-card-footer">
        <span class="agent-card-time">${elapsed}</span>
        <div class="agent-card-actions">
          ${a.hasTerminal ? `<button class="card-btn" data-action="go-to-terminal" data-agent-id="${a.id}">Terminal</button>` : ''}
          <button class="card-btn" data-action="remove-agent" data-agent-id="${a.id}">✕</button>
        </div>
      </div>`;
    el.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const { action, agentId } = e.currentTarget.dataset;
        const id = parseInt(agentId);
        if (action === 'go-to-terminal') vscode.postMessage({ type: 'focusAgent', agentId: id });
        else if (action === 'remove-agent') vscode.postMessage({ type: 'removeAgent', agentId: id });
      });
    });
    return el;
  }

  // ── Phase modals ───────────────────────────────────────────────────────────
  function openCreatePhaseModal() {
    showModal(`
      <div class="modal-header"><strong>Nova fase</strong></div>
      <div class="modal-row">
        <label>Nome</label>
        <input name="phaseName" placeholder="Ex: MVP, Sprint 1, Release v2...">
      </div>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn" data-action="create-phase">Criar fase</button>
      </div>`);
    modal.querySelector('input[name="phaseName"]').focus();
  }

  function openEditPhaseModal(phase) {
    showModal(`
      <div class="modal-header"><strong>${escapeHtml(phase.id)}</strong></div>
      <div class="modal-row">
        <label>Nome</label>
        <input name="phaseName" value="${escapeAttr(phase.name)}">
      </div>
      <div class="modal-row">
        <label>Status</label>
        <select name="phaseStatus">
          <option value="active" ${phase.status === 'active' ? 'selected' : ''}>Ativa</option>
          <option value="archived" ${phase.status === 'archived' ? 'selected' : ''}>Arquivada</option>
        </select>
      </div>
      <div class="modal-row phase-task-count">
        <label>Tarefas</label>
        <span>${tasks.filter((t) => t.phase === phase.id).length} tarefa(s) nesta fase</span>
      </div>
      <div class="modal-actions">
        <div class="modal-actions-left">
          <button class="btn btn-danger" data-action="delete-phase" data-phase-id="${escapeAttr(phase.id)}">Excluir fase</button>
        </div>
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn" data-action="update-phase" data-phase-id="${escapeAttr(phase.id)}">Salvar</button>
      </div>`);
    modal.querySelector('input[name="phaseName"]').focus();
  }

  // ── Task modals ────────────────────────────────────────────────────────────
  function openCreateTaskModal(status) {
    editingTaskId = null;
    const task = { id: '', title: '', type: 'task', priority: 'medium', status, assignee: '', model: '', phase: activePhase, sessionId: '', blockedBy: [], description: '' };
    showModal(taskModalHtml({ heading: 'Nova tarefa', submitLabel: 'Criar', isNew: true, task }));
    initBlockedBySelector(task);
    modal.querySelector('input[name="title"]').focus();
  }

  function openEditTaskModal(task) {
    editingTaskId = task.id;
    showModal(taskModalHtml({ heading: task.id, submitLabel: 'Salvar', isNew: false, task }));
    initBlockedBySelector(task);
  }

  function taskModalHtml({ heading, submitLabel, isNew, task }) {
    const opt = (val, cur) =>
      `<option value="${escapeAttr(val)}" ${val === cur ? 'selected' : ''}>${escapeHtml(val)}</option>`;
    const phaseOpts =
      `<option value="" ${!task.phase ? 'selected' : ''}>(nenhuma)</option>` +
      phases.map((p) => `<option value="${escapeAttr(p.id)}" ${task.phase === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('');

    const actionsLeft = isNew ? '' : `
      <div class="modal-actions-left">
        <button class="btn btn-secondary" data-action="open-file">Abrir .md</button>
        <button class="btn btn-secondary" data-action="copy-prompt">Copiar prompt</button>
        <button class="btn btn-danger" data-action="delete">Excluir</button>
      </div>`;

    return `
      <div class="modal-header"><strong>${escapeHtml(heading)}</strong></div>
      <div class="modal-row">
        <label>Título</label>
        <input name="title" value="${escapeAttr(task.title)}" placeholder="Resumo da tarefa">
      </div>
      <div class="modal-row">
        <label>Tipo</label>
        <select name="taskType">${['task', 'story', 'bug'].map((v) => opt(v, task.type)).join('')}</select>
        <label>Prioridade</label>
        <select name="priority">${['low', 'medium', 'high'].map((v) => opt(v, task.priority)).join('')}</select>
        <label>Status</label>
        <select name="status">${['todo', 'in-progress', 'blocked', 'done'].map((v) => opt(v, task.status)).join('')}</select>
      </div>
      <div class="modal-row">
        <label>Fase</label>
        <select name="phase">${phaseOpts}</select>
        <label>Assignee</label>
        <input name="assignee" value="${escapeAttr(task.assignee || '')}" placeholder="(opcional)">
      </div>
      <div class="modal-row">
        <label>Modelo IA</label>
        <select name="model">
          <option value="" ${!task.model ? 'selected' : ''}>(nenhum)</option>
          <option value="claude-sonnet-4-6" ${task.model === 'claude-sonnet-4-6' ? 'selected' : ''}>Sonnet</option>
          <option value="claude-opus-4-7" ${task.model === 'claude-opus-4-7' ? 'selected' : ''}>Opus</option>
          <option value="claude-haiku-4-5-20251001" ${task.model === 'claude-haiku-4-5-20251001' ? 'selected' : ''}>Haiku</option>
        </select>
      </div>
      <div class="modal-row blocked-by-row">
        <label>Bloqueada por</label>
        <div class="blocked-by-wrap">
          <div class="blocked-by-tags"></div>
          <div class="blocked-by-list"></div>
          <input type="hidden" name="blockedBy" value="${escapeAttr((task.blockedBy || []).join(','))}">
        </div>
      </div>
      <div class="modal-row stretch">
        <label>Descrição</label>
        <textarea name="description" placeholder="Markdown. O agente de IA vai ler esse texto verbatim.">${escapeHtml(task.description || '')}</textarea>
      </div>
      <div class="modal-actions">
        ${actionsLeft}
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn" data-action="submit">${escapeHtml(submitLabel)}</button>
      </div>`;
  }

  // ── Start Work / Resume confirm modals ─────────────────────────────────────
  function openConfirmStartWork(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    const modelName = task.model ? shortModel(task.model) : 'sonnet (padrão)';
    showModal(`
      <div class="modal-header"><strong>Iniciar agent</strong></div>
      <p style="margin:4px 0 8px;font-size:13px;">
        Iniciar um agent Claude para trabalhar em:<br>
        <strong>${escapeHtml(task.title)}</strong>
      </p>
      <p style="margin:0 0 12px;font-size:12px;color:var(--vscode-descriptionForeground);">
        Modelo: <strong>${escapeHtml(modelName)}</strong> &nbsp;·&nbsp; ID: ${escapeHtml(task.id)}
      </p>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn card-btn-primary" data-action="confirm-start" data-task-id="${escapeAttr(taskId)}">▶ Iniciar agent</button>
      </div>`);
  }

  function openConfirmStartAllByAI(phaseId) {
    const phase = phases.find((p) => p.id === phaseId);
    const eligible = tasks.filter((t) => {
      if (t.phase !== phaseId || t.status === 'done') return false;
      if (agents.some((a) => a.taskId === t.id && a.status !== 'done')) return false;
      const taskById = new Map(tasks.map((x) => [x.id, x]));
      return (t.blockedBy || []).every((d) => taskById.get(d)?.status === 'done');
    });
    if (eligible.length === 0) {
      showModal(`
        <div class="modal-header"><strong>Start to-dos by AI</strong></div>
        <p style="margin:4px 0 12px;font-size:13px;">
          Nenhuma tarefa elegível em <strong>${escapeHtml(phase?.name || phaseId)}</strong>.
        </p>
        <p style="margin:0 0 12px;font-size:12px;color:var(--vscode-descriptionForeground);">
          Tarefas elegíveis são as que estão em to-do, in-progress ou blocked, sem agent ativo, e com todas as dependências concluídas.
        </p>
        <div class="modal-actions">
          <button class="btn" data-action="cancel">OK</button>
        </div>`);
      return;
    }
    const list = eligible.map((t) => `<li><code>${escapeHtml(t.id)}</code> — ${escapeHtml(t.title)}</li>`).join('');
    showModal(`
      <div class="modal-header"><strong>Start to-dos by AI</strong></div>
      <p style="margin:4px 0 8px;font-size:13px;">
        Iniciar agents em paralelo para <strong>${eligible.length}</strong> tarefa(s) da fase <strong>${escapeHtml(phase?.name || phaseId)}</strong>:
      </p>
      <ul style="margin:0 0 12px 18px;padding:0;font-size:12px;max-height:200px;overflow-y:auto;">${list}</ul>
      <p style="margin:0 0 12px;font-size:11px;color:var(--vscode-descriptionForeground);">
        Tarefas dependentes serão iniciadas automaticamente quando seus pais forem marcados como done. Cada agent recebe o context.md e, quando aplicável, as tarefas pai como contexto.
      </p>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn card-btn-primary" data-action="confirm-start-all-ai" data-phase-id="${escapeAttr(phaseId)}">⚡ Iniciar agents</button>
      </div>`);
  }

  function openConfirmResumeTask(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    showModal(`
      <div class="modal-header"><strong>Retomar agent</strong></div>
      <p style="margin:4px 0 12px;font-size:13px;">
        Abrir novo terminal e continuar a sessão de:<br>
        <strong>${escapeHtml(task.title)}</strong>
      </p>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn" data-action="confirm-resume" data-task-id="${escapeAttr(taskId)}">↩ Retomar</button>
      </div>`);
  }

  // ── Context modal ──────────────────────────────────────────────────────────
  function openContextModal(content) {
    const hasContent = typeof content === 'string' && content.trim().length > 0;
    const existingNote = hasContent
      ? `<p class="context-existing-note">A context file already exists. "Improve with AI" will overwrite it.</p>`
      : '';
    showModal(`
      <div class="modal-header">
        <strong>Project Context</strong>
        <span style="font-size:11px;font-weight:400;color:var(--vscode-descriptionForeground)">.kanban/context.md</span>
      </div>
      <p style="margin:0 0 10px;font-size:12px;color:var(--vscode-descriptionForeground);">
        This file is read by every AI agent before starting a task, and updated after each task finishes.
        Describe your project below — AI will improve the text and add technical details from the codebase (if any exist).
      </p>
      ${existingNote}
      <label style="font-size:11px;text-transform:uppercase;letter-spacing:0.5px;color:var(--vscode-descriptionForeground);display:block;margin-bottom:4px;">
        What is this project? What are the goals?
      </label>
      <textarea name="userDescription" placeholder="e.g. This is a VS Code extension that manages local kanban boards stored as markdown files. The goal is to help developers track tasks and integrate with AI agents for autonomous implementation." style="min-height:160px;font-size:13px;"></textarea>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancel</button>
        <button class="btn context-improve-btn" data-action="generate-context">⚡ Improve with AI</button>
      </div>`);
    modal.querySelector('textarea[name="userDescription"]').focus();
  }

  // ── Modal plumbing ─────────────────────────────────────────────────────────
  function openConfirmModal(message, confirmAction, extraData) {
    const attrs = Object.entries(extraData || {})
      .map(([k, v]) => `data-${k.replace(/([A-Z])/g, '-$1').toLowerCase()}="${escapeAttr(v)}"`)
      .join(' ');
    showModal(`
      <div class="modal-header"><strong>Confirmar</strong></div>
      <p style="margin:8px 0 16px;font-size:13px;">${escapeHtml(message)}</p>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn btn-danger" data-action="${escapeAttr(confirmAction)}" ${attrs}>Confirmar</button>
      </div>`);
  }

  function showModal(html) {
    modal.innerHTML = html;
    modal.querySelectorAll('button[data-action]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        handleModalAction(e.currentTarget.dataset.action, e.currentTarget.dataset);
      });
    });
    modal.addEventListener('keydown', onModalKeyDown);
    modalBackdrop.classList.remove('hidden');
  }

  function onModalKeyDown(e) {
    if (e.key === 'Escape') { e.preventDefault(); closeModal(); }
    else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); handleModalAction('submit', {}); }
  }

  function closeModal() {
    modal.removeEventListener('keydown', onModalKeyDown);
    editingTaskId = null;
    modalBackdrop.classList.add('hidden');
  }
  modalBackdrop.addEventListener('click', (e) => { if (e.target === modalBackdrop) closeModal(); });

  function handleModalAction(action, dataset) {
    if (action === 'cancel') return closeModal();

    // Phase actions
    if (action === 'create-phase') {
      vscode.postMessage({ type: 'createPhase', name: modal.querySelector('input[name="phaseName"]').value.trim() });
      return closeModal();
    }
    if (action === 'update-phase') {
      vscode.postMessage({ type: 'updatePhase', id: dataset.phaseId, name: modal.querySelector('input[name="phaseName"]').value.trim(), status: modal.querySelector('select[name="phaseStatus"]').value });
      return closeModal();
    }
    if (action === 'delete-phase') {
      const count = tasks.filter((t) => t.phase === dataset.phaseId).length;
      const warn = count > 0 ? ` Esta fase tem ${count} tarefa(s) — elas ficarão sem fase.` : '';
      openConfirmModal(`Excluir esta fase?${warn}`, 'confirm-delete-phase', { phaseId: dataset.phaseId });
      return;
    }
    if (action === 'confirm-delete-phase') {
      vscode.postMessage({ type: 'deletePhase', id: dataset.phaseId });
      closeModal();
      return;
    }

    // Context actions
    if (action === 'save-context') {
      const content = modal.querySelector('textarea[name="contextContent"]')?.value ?? '';
      vscode.postMessage({ type: 'saveContext', content });
      return closeModal();
    }
    if (action === 'generate-context') {
      const userDescription = (modal.querySelector('textarea[name="userDescription"]')?.value ?? '').trim();
      if (!userDescription) {
        modal.querySelector('textarea[name="userDescription"]').style.outline = '1px solid var(--vscode-errorForeground)';
        modal.querySelector('textarea[name="userDescription"]').focus();
        return;
      }
      vscode.postMessage({ type: 'generateContext', userDescription });
      closeModal();
      currentView = 'agents';
      vscode.setState({ ...vscode.getState(), view: currentView });
      return;
    }

    // Agent actions
    if (action === 'confirm-start') {
      vscode.postMessage({ type: 'startWork', taskId: dataset.taskId });
      closeModal();
      currentView = 'agents';
      vscode.setState({ ...vscode.getState(), view: currentView });
      return;
    }
    if (action === 'confirm-start-all-ai') {
      vscode.postMessage({ type: 'startAllByAI', phaseId: dataset.phaseId });
      closeModal();
      currentView = 'agents';
      vscode.setState({ ...vscode.getState(), view: currentView });
      return;
    }
    if (action === 'confirm-resume') {
      vscode.postMessage({ type: 'resumeTask', taskId: dataset.taskId });
      closeModal();
      currentView = 'agents';
      vscode.setState({ ...vscode.getState(), view: currentView });
      return;
    }

    // Task actions
    if (action === 'delete' && editingTaskId) {
      openConfirmModal('Excluir esta tarefa?', 'confirm-delete-task', { taskId: editingTaskId });
      return;
    }
    if (action === 'confirm-delete-task') {
      vscode.postMessage({ type: 'delete', id: dataset.taskId });
      closeModal();
      return;
    }
    if (action === 'open-file' && editingTaskId) { vscode.postMessage({ type: 'openFile', id: editingTaskId }); return; }
    if (action === 'copy-prompt' && editingTaskId) { vscode.postMessage({ type: 'copyPrompt', id: editingTaskId }); return; }
    if (action === 'submit') {
      const data = readTaskForm();
      if (editingTaskId) vscode.postMessage({ type: 'update', id: editingTaskId, ...data });
      else vscode.postMessage({ type: 'create', ...data });
      closeModal();
    }
  }

  function readTaskForm() {
    const get = (n) => modal.querySelector(`[name="${n}"]`).value;
    const blockedByRaw = get('blockedBy');
    const blockedBy = blockedByRaw ? blockedByRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
    return { title: get('title').trim() || '(untitled)', taskType: get('taskType'), priority: get('priority'), status: get('status'), phase: get('phase'), assignee: get('assignee').trim(), model: get('model'), description: get('description'), blockedBy };
  }

  function initBlockedBySelector(task) {
    const available = tasks.filter((t) => t.id !== task.id);
    const selectedIds = [...(task.blockedBy || [])];

    function render() {
      const tagsEl = modal.querySelector('.blocked-by-tags');
      const listEl = modal.querySelector('.blocked-by-list');
      const hiddenInput = modal.querySelector('input[name="blockedBy"]');
      if (!tagsEl || !listEl || !hiddenInput) return;

      tagsEl.innerHTML = selectedIds.length === 0
        ? '<span class="blocked-by-placeholder">Sem dependências</span>'
        : selectedIds.map((id) =>
            `<span class="blocked-by-tag">${escapeHtml(id)}<button class="blocked-by-remove" data-id="${escapeAttr(id)}">×</button></span>`
          ).join('');

      listEl.innerHTML = available.length === 0
        ? '<span class="blocked-by-empty">Nenhuma outra tarefa disponível</span>'
        : available.map((t) => {
            const sel = selectedIds.includes(t.id);
            return `<label class="blocked-by-item${sel ? ' selected' : ''}">
              <input type="checkbox" data-task-id="${escapeAttr(t.id)}"${sel ? ' checked' : ''}>
              <span class="blocked-by-item-id">${escapeHtml(t.id)}</span>
              <span class="blocked-by-item-title">${escapeHtml(t.title)}</span>
            </label>`;
          }).join('');

      hiddenInput.value = selectedIds.join(',');

      tagsEl.querySelectorAll('.blocked-by-remove').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          const idx = selectedIds.indexOf(btn.dataset.id);
          if (idx >= 0) selectedIds.splice(idx, 1);
          render();
        });
      });

      listEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const id = cb.dataset.taskId;
          if (cb.checked) { if (!selectedIds.includes(id)) selectedIds.push(id); }
          else { const i = selectedIds.indexOf(id); if (i >= 0) selectedIds.splice(i, 1); }
          render();
        });
      });
    }

    render();
  }

  // ── Extension → webview ────────────────────────────────────────────────────
  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (!msg) return;
    if (msg.type === 'state') {
      tasks = msg.tasks || [];
      phases = msg.phases || [];
      activePhase = typeof msg.activePhase === 'string' ? msg.activePhase : '';
      agents = msg.agents || [];
      contextExists = !!msg.contextExists;
      if (typeof msg.writeMode === 'string') writeMode = msg.writeMode;
      render();
    }
    if (msg.type === 'contextContent') {
      openContextModal(msg.content);
    }
  });

  // ── Helpers ────────────────────────────────────────────────────────────────
  function phaseLabel(id) { return phases.find((p) => p.id === id)?.name || id; }
  function shortModel(model) {
    const m = model.replace(/^claude-/, '');
    return m.length > 12 ? m.slice(0, 11) + '…' : m;
  }
  function formatElapsed(startedAt) {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  }
  function escapeHtml(s) { return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }
  function escapeAttr(s) { return escapeHtml(s).replace(/"/g, '&quot;'); }

  vscode.postMessage({ type: 'ready' });
})();

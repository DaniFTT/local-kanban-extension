(function () {
  const vscode = acquireVsCodeApi();

  const TASK_COLUMNS = [
    { status: 'todo', title: 'To Do' },
    { status: 'in-progress', title: 'In Progress' },
    { status: 'blocked', title: 'Blocked' },
    { status: 'review', title: 'Review' },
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
  let autoStartReview = false;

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
    const autoReviewTitle = 'Auto-start review: quando um agent termina e a tarefa entra em Review, inicia o review agent automaticamente';
    viewTabs.innerHTML = `
      <button class="view-tab ${currentView === 'tasks' ? 'active' : ''}" data-view="tasks">Tarefas</button>
      <button class="view-tab ${currentView === 'agents' ? 'active' : ''}" data-view="agents">
        Agents${agentBadge > 0 ? ` <span class="phase-badge">${agentBadge}</span>` : ''}
      </button>
      <select id="write-mode-select" class="write-mode-select write-mode-${writeMode}" title="${modeTitle}">
        <option value="queue-write" ${writeMode === 'queue-write' ? 'selected' : ''}>Queue-write</option>
        <option value="worktree" ${writeMode === 'worktree' ? 'selected' : ''}>Worktree</option>
      </select>
      <label class="auto-review-toggle" title="${autoReviewTitle}">
        <input type="checkbox" id="auto-review-checkbox" ${autoStartReview ? 'checked' : ''}>
        <span>Auto-review</span>
      </label>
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
    document.getElementById('auto-review-checkbox').addEventListener('change', (e) => {
      vscode.postMessage({ type: 'setAutoStartReview', enabled: e.target.checked });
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
      t.status !== 'review' &&
      (!!t.planModel || !!t.model) &&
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
      const headerActions = [];
      if (col.status === 'todo') {
        headerActions.push(`<button class="add-btn" title="Adicionar tarefa">+</button>`);
      }
      if (col.status === 'review') {
        // Only a live REVIEW agent blocks "Start Review" — an alive impl agent
        // (e.g., session still attached after the PR was opened) does not.
        const reviewableCount = colTasks.filter(
          (t) => !agents.some((a) => a.taskId === t.id && a.reviewMode && a.status !== 'done'),
        ).length;
        headerActions.push(
          `<button class="lightning-btn" title="Iniciar review por IA em todas as tarefas em review"${reviewableCount === 0 ? ' disabled' : ''}>⚡</button>`,
        );
      }
      colEl.innerHTML = `
        <div class="column-header">
          <span class="column-title">${escapeHtml(col.title)} <span class="column-count">${colTasks.length}</span></span>
          <span class="column-header-actions">${headerActions.join('')}</span>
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
      const addBtn = colEl.querySelector('.add-btn');
      if (addBtn) addBtn.addEventListener('click', () => openCreateTaskModal(col.status));
      const lightningBtn = colEl.querySelector('.lightning-btn');
      if (lightningBtn) lightningBtn.addEventListener('click', () => openConfirmStartAllReviewsByAI());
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
    const planModelTag = t.planModel
      ? `<span class="tag tag-plan-model" title="Plan mode: ${escapeAttr(t.planModel)}">📋 ${escapeHtml(shortModel(t.planModel))}</span>` : '';
    const modelTag = t.model
      ? `<span class="tag tag-model" title="Implementação: ${escapeAttr(t.model)}">${escapeHtml(shortModel(t.model))}</span>` : '';
    const planReadyTag = t.planFile && t.status !== 'done'
      ? `<span class="tag tag-plan-ready" title="Plan já escrito em ${escapeAttr(t.planFile)}">✅ plan</span>` : '';
    const blockedByTag = t.blockedBy && t.blockedBy.length > 0
      ? `<span class="tag tag-blocked-by" title="Bloqueada por: ${escapeAttr(t.blockedBy.join(', '))}">⛔ ${t.blockedBy.length}</span>` : '';

    // Determine agent actions for this task
    const linkedAgent = agents.find((a) => a.taskId === t.id && a.status !== 'done')
      || agents.find((a) => a.taskId === t.id);

    // Review-state visual indicator (only for review status)
    let reviewBadge = '';
    if (t.status === 'review') {
      if (linkedAgent && linkedAgent.reviewMode && linkedAgent.status === 'waiting') {
        reviewBadge = `<span class="review-badge review-badge-merge" title="Review concluído — aguardando aprovação manual do merge">✅ Merge pendente</span>`;
      } else if (t.reviewState === 'changes-requested') {
        reviewBadge = `<span class="review-badge review-badge-changes" title="A review pediu alterações — entre no agent para detalhes">⚠ Mudanças pedidas</span>`;
      } else if (linkedAgent && linkedAgent.reviewMode) {
        reviewBadge = `<span class="review-badge review-badge-active" title="Review em andamento">🔍 Em review</span>`;
      } else if (t.reviewState === 'approved') {
        reviewBadge = `<span class="review-badge review-badge-merge" title="Review aprovada — aguardando merge">✅ Aprovada</span>`;
      }
    }

    const hasAnyModel = !!t.planModel || !!t.model;
    const planReady = !!t.planFile;
    const canStartImpl = planReady && !!t.model;

    let actionButtons = '';
    if (t.status === 'todo') {
      if (hasAnyModel) {
        const label = t.planModel && !planReady ? '▶ Start Plan' : '▶ Start Work';
        actionButtons = `<button class="card-btn card-btn-primary" data-action="start-work" data-task-id="${escapeAttr(t.id)}">${label}</button>`;
      }
    } else if (t.status === 'review') {
      // Prefer routing "Go to Agent" to the review agent once a review session
      // exists. Until then, the implementation agent's session may still be
      // tracked (terminal alive in the agents map) — surface a "Go to Agent"
      // button next to "Start Review" so the user can jump back to the impl
      // terminal that produced the PR.
      const liveReviewAgent = agents.find(
        (a) => a.taskId === t.id && a.reviewMode,
      );
      const liveImplAgent = agents.find(
        (a) => a.taskId === t.id && !a.reviewMode && !a.planMode,
      );
      if (liveReviewAgent && liveReviewAgent.status !== 'done') {
        actionButtons = `<button class="card-btn" data-action="go-to-agent" data-agent-id="${liveReviewAgent.id}">Go to Agent</button>`;
      } else if (t.reviewState === 'changes-requested' && (liveReviewAgent || linkedAgent)) {
        const target = liveReviewAgent || linkedAgent;
        actionButtons = `<button class="card-btn" data-action="go-to-agent" data-agent-id="${target.id}">Go to Agent</button>`;
      } else {
        const goAgentBtn = liveImplAgent
          ? `<button class="card-btn" data-action="go-to-agent" data-agent-id="${liveImplAgent.id}">Go to Agent</button>`
          : '';
        actionButtons = `<button class="card-btn card-btn-primary" data-action="start-review" data-task-id="${escapeAttr(t.id)}">🔍 Start Review</button>${goAgentBtn}`;
      }
    } else if (planReady && t.status !== 'done') {
      // Plan is complete. "See Plan" opens the modal hosting Start Implementation
      // and Improve Plan. If a live implementation agent is already working on the
      // task, also surface a "Go to Agent" button next to it so the user can jump
      // to the running terminal instead of trying to launch a second one.
      const liveImplAgent = agents.find(
        (a) => a.taskId === t.id && a.status !== 'done' && !a.planMode && !a.reviewMode,
      );
      const goAgentBtn = liveImplAgent
        ? `<button class="card-btn" data-action="go-to-agent" data-agent-id="${liveImplAgent.id}">Go to Agent</button>`
        : '';
      actionButtons = `<button class="card-btn card-btn-primary" data-action="see-plan" data-task-id="${escapeAttr(t.id)}">📋 See Plan</button>${goAgentBtn}`;
    } else if (linkedAgent && linkedAgent.status !== 'done') {
      actionButtons = `<button class="card-btn" data-action="go-to-agent" data-agent-id="${linkedAgent.id}">Go to Agent</button>`;
    } else if (canStartImpl && (t.status === 'blocked' || t.status === 'in-progress')) {
      // Plan is done; offer to start implementation with the impl model.
      const goAgentBtn = linkedAgent
        ? `<button class="card-btn" data-action="go-to-agent" data-agent-id="${linkedAgent.id}">Go to Agent</button>`
        : '';
      actionButtons = `${goAgentBtn}<button class="card-btn card-btn-primary" data-action="start-implementation" data-task-id="${escapeAttr(t.id)}">▶ Start Implementation</button>`;
    } else if (linkedAgent) {
      actionButtons = `<button class="card-btn" data-action="go-to-agent" data-agent-id="${linkedAgent.id}">Go to Agent</button>`;
    } else if (t.sessionId && (t.status === 'in-progress' || t.status === 'blocked') && hasAnyModel) {
      actionButtons = `<button class="card-btn" data-action="resume-task" data-task-id="${escapeAttr(t.id)}">↩ Resume Task</button>`;
    }

    el.innerHTML = `
      <div class="card-id">${escapeHtml(t.id)}</div>
      <div class="card-title">${escapeHtml(t.title)}</div>
      <div class="card-meta">
        <span class="tag tag-${t.type}">${escapeHtml(t.type)}</span>
        <span class="tag tag-${t.priority}">${escapeHtml(t.priority)}</span>
        ${phaseTag}${assigneeTag}${planModelTag}${modelTag}${planReadyTag}${blockedByTag}
      </div>
      ${reviewBadge ? `<div class="card-review-state">${reviewBadge}</div>` : ''}
      ${actionButtons ? `<div class="card-actions">${actionButtons}</div>` : ''}`;

    el.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const { action, taskId, agentId } = e.currentTarget.dataset;
        if (action === 'start-work') openConfirmStartWork(taskId);
        else if (action === 'go-to-agent') vscode.postMessage({ type: 'focusAgent', agentId: parseInt(agentId) });
        else if (action === 'resume-task') openConfirmResumeTask(taskId);
        else if (action === 'start-review') openConfirmStartReview(taskId);
        else if (action === 'start-implementation') openConfirmStartImplementation(taskId);
        else if (action === 'see-plan') openSeePlanModal(taskId);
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
    const task = { id: '', title: '', type: 'task', priority: 'medium', status, assignee: '', model: '', planModel: '', planFile: '', phase: activePhase, sessionId: '', blockedBy: [], description: '', resolutionTrack: '' };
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

    const prRows = (task.prUrl || task.branchName) ? `
      <div class="modal-row pr-row">
        <label>PR</label>
        ${task.prUrl
          ? `<a href="${escapeAttr(task.prUrl)}" class="pr-link" target="_blank" rel="noopener noreferrer">${escapeHtml(task.prUrl)}</a>`
          : `<span class="pr-empty">(ainda não criada)</span>`}
      </div>
      <div class="modal-row pr-row">
        <label>Branch</label>
        <div class="branch-row-inner">
          <code class="branch-name">${escapeHtml(task.branchName || '(desconhecida)')}</code>
          ${task.branchName ? `<button class="btn btn-secondary branch-checkout-btn" data-action="checkout-branch" data-task-id="${escapeAttr(task.id)}">Checkout</button>` : ''}
        </div>
      </div>` : '';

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
        <select name="status">${['todo', 'in-progress', 'blocked', 'review', 'done'].map((v) => opt(v, task.status)).join('')}</select>
      </div>
      <div class="modal-row">
        <label>Fase</label>
        <select name="phase">${phaseOpts}</select>
        <label>Assignee</label>
        <input name="assignee" value="${escapeAttr(task.assignee || '')}" placeholder="(opcional)">
      </div>
      <div class="modal-row">
        <label title="Modelo de IA para a fase de PLANEJAMENTO. Deixe vazio para pular plan mode. Se preenchido, a task começa com um agent que apenas escreve o plano em .kanban/plans/ e para.">Plan mode</label>
        <select name="planModel">
          <option value="" ${!task.planModel ? 'selected' : ''}>(sem plan)</option>
          <option value="claude-sonnet-4-6" ${task.planModel === 'claude-sonnet-4-6' ? 'selected' : ''}>Sonnet</option>
          <option value="claude-opus-4-7" ${task.planModel === 'claude-opus-4-7' ? 'selected' : ''}>Opus</option>
          <option value="claude-haiku-4-5-20251001" ${task.planModel === 'claude-haiku-4-5-20251001' ? 'selected' : ''}>Haiku</option>
        </select>
        <label title="Modelo de IA para a IMPLEMENTAÇÃO. Deixe vazio para a task não ser implementada automaticamente. Pelo menos um dos dois (plan/impl) precisa estar preenchido.">Implementação</label>
        <select name="model">
          <option value="" ${!task.model ? 'selected' : ''}>(sem impl)</option>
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
      ${prRows}
      <div class="modal-row stretch">
        <label>Descrição</label>
        <textarea name="description" placeholder="Markdown. O agente de IA vai ler esse texto verbatim.">${escapeHtml(task.description || '')}</textarea>
      </div>
      <div class="modal-row stretch">
        <label title="Preenchido pelo agent ao concluir a tarefa: resumo do que foi implementado. Em modo worktree, este texto é usado como descrição da PR.">Resolution Track</label>
        <textarea name="resolutionTrack" placeholder="O agent que executar a tarefa preenche este campo ao final, resumindo a solução implementada (e usa-o como descrição da PR em modo worktree).">${escapeHtml(task.resolutionTrack || '')}</textarea>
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
    const usePlan = !!task.planModel && !task.planFile;
    const heading = usePlan ? 'Iniciar Plan mode' : 'Iniciar agent';
    const modelLabel = usePlan ? 'Modelo (plan)' : 'Modelo (implementação)';
    const modelUsed = usePlan ? task.planModel : task.model;
    const modelName = modelUsed ? shortModel(modelUsed) : 'sonnet (padrão)';
    const planNote = usePlan
      ? `<p style="margin:0 0 12px;font-size:11px;color:var(--vscode-descriptionForeground);">O agent vai escrever o plano em <code>.kanban/plans/${escapeHtml(task.id)}.md</code> e parar. ${task.model ? 'Depois, um botão "▶ Start Implementation" aparecerá para iniciar a fase de implementação com o modelo ' + escapeHtml(shortModel(task.model)) + '.' : 'Como não há modelo de implementação selecionado, a task ficará em blocked aguardando você.'}</p>`
      : '';
    showModal(`
      <div class="modal-header"><strong>${escapeHtml(heading)}</strong></div>
      <p style="margin:4px 0 8px;font-size:13px;">
        Iniciar um agent Claude para trabalhar em:<br>
        <strong>${escapeHtml(task.title)}</strong>
      </p>
      <p style="margin:0 0 12px;font-size:12px;color:var(--vscode-descriptionForeground);">
        ${escapeHtml(modelLabel)}: <strong>${escapeHtml(modelName)}</strong> &nbsp;·&nbsp; ID: ${escapeHtml(task.id)}
      </p>
      ${planNote}
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn card-btn-primary" data-action="confirm-start" data-task-id="${escapeAttr(taskId)}">▶ Iniciar agent</button>
      </div>`);
  }

  function openConfirmStartImplementation(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    const modelName = task.model ? shortModel(task.model) : '(sem modelo)';
    const planModelName = task.planModel ? shortModel(task.planModel) : '(none)';
    showModal(`
      <div class="modal-header"><strong>Iniciar implementação</strong></div>
      <p style="margin:4px 0 8px;font-size:13px;">
        O plano já foi escrito em <code>${escapeHtml(task.planFile)}</code>.<br>
        Iniciar um novo agent para implementar:<br>
        <strong>${escapeHtml(task.title)}</strong>
      </p>
      <p style="margin:0 0 12px;font-size:12px;color:var(--vscode-descriptionForeground);">
        Modelo (impl): <strong>${escapeHtml(modelName)}</strong> &nbsp;·&nbsp; Plan model: <strong>${escapeHtml(planModelName)}</strong>
      </p>
      <p style="margin:0 0 12px;font-size:11px;color:var(--vscode-descriptionForeground);">
        Uma nova sessão será criada (o modelo de IA muda do plan para o de implementação). O agent receberá o caminho do plano para seguir durante a implementação.
      </p>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn card-btn-primary" data-action="confirm-start-impl" data-task-id="${escapeAttr(taskId)}">▶ Iniciar implementação</button>
      </div>`);
  }

  function openConfirmStartAllByAI(phaseId) {
    const phase = phases.find((p) => p.id === phaseId);
    const eligible = tasks.filter((t) => {
      if (t.phase !== phaseId || t.status === 'done' || t.status === 'review') return false;
      if (!t.planModel && !t.model) return false;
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

  function openConfirmStartReview(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    const modelName = task.model ? shortModel(task.model) : 'sonnet (padrão)';
    showModal(`
      <div class="modal-header"><strong>Iniciar review por IA</strong></div>
      <p style="margin:4px 0 8px;font-size:13px;">
        Iniciar um agent de review para:<br>
        <strong>${escapeHtml(task.title)}</strong>
      </p>
      <p style="margin:0 0 12px;font-size:12px;color:var(--vscode-descriptionForeground);">
        ${task.prUrl ? `PR: <code>${escapeHtml(task.prUrl)}</code><br>` : ''}
        ${task.branchName ? `Branch: <code>${escapeHtml(task.branchName)}</code><br>` : ''}
        Modelo: <strong>${escapeHtml(modelName)}</strong>
      </p>
      <p style="margin:0 0 12px;font-size:11px;color:var(--vscode-descriptionForeground);">
        O agent vai analisar o PR e, se aprovar, pedir permissão para fazer o merge.
      </p>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn card-btn-primary" data-action="confirm-start-review" data-task-id="${escapeAttr(taskId)}">🔍 Iniciar review</button>
      </div>`);
  }

  function openConfirmImprovePlan(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    const modelUsed = task.planModel || task.model;
    const modelName = modelUsed ? shortModel(modelUsed) : '(sem modelo)';
    showModal(`
      <div class="modal-header"><strong>Improve plan</strong></div>
      <p style="margin:4px 0 8px;font-size:13px;">
        Iniciar um novo agent de planejamento em modo revisão para:<br>
        <strong>${escapeHtml(task.title)}</strong>
      </p>
      <p style="margin:0 0 12px;font-size:12px;color:var(--vscode-descriptionForeground);">
        Modelo: <strong>${escapeHtml(modelName)}</strong>
      </p>
      <p style="margin:0 0 12px;font-size:11px;color:var(--vscode-descriptionForeground);">
        O agent vai ler o context, as tasks dependentes e o plano atual, e em seguida perguntar o que você quer ajustar antes de reescrever o arquivo do plano.
      </p>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn card-btn-primary" data-action="confirm-improve-plan" data-task-id="${escapeAttr(taskId)}">✎ Iniciar revisão</button>
      </div>`);
  }

  function openConfirmStartAllReviewsByAI() {
    const eligible = tasks.filter((t) =>
      t.status === 'review' && !agents.some((a) => a.taskId === t.id && a.status !== 'done'),
    );
    if (eligible.length === 0) {
      showModal(`
        <div class="modal-header"><strong>Start reviews by AI</strong></div>
        <p style="margin:4px 0 12px;font-size:13px;">Nenhuma tarefa em review sem agent ativo.</p>
        <div class="modal-actions">
          <button class="btn" data-action="cancel">OK</button>
        </div>`);
      return;
    }
    const list = eligible.map((t) => `<li><code>${escapeHtml(t.id)}</code> — ${escapeHtml(t.title)}</li>`).join('');
    showModal(`
      <div class="modal-header"><strong>Start reviews by AI</strong></div>
      <p style="margin:4px 0 8px;font-size:13px;">
        Iniciar agents de review para <strong>${eligible.length}</strong> tarefa(s):
      </p>
      <ul style="margin:0 0 12px 18px;padding:0;font-size:12px;max-height:200px;overflow-y:auto;">${list}</ul>
      <p style="margin:0 0 12px;font-size:11px;color:var(--vscode-descriptionForeground);">
        Cada agent vai analisar o PR correspondente e pedir permissão antes de mergear.
      </p>
      <div class="modal-actions">
        <button class="btn btn-secondary" data-action="cancel">Cancelar</button>
        <button class="btn card-btn-primary" data-action="confirm-start-all-reviews">⚡ Iniciar reviews</button>
      </div>`);
  }

  // ── See Plan modal ─────────────────────────────────────────────────────────
  let seePlanTaskId = null;

  function openSeePlanModal(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    seePlanTaskId = taskId;
    const planPathLabel = task.planFile ? escapeHtml(task.planFile) : '';
    // Block both mutating actions while a live implementation agent is running
    // on this task — relaunching would create a parallel session against the
    // same task file. The footer surfaces the reason via a tooltip.
    const liveImplAgent = agents.find(
      (a) => a.taskId === taskId && a.status !== 'done' && !a.planMode && !a.reviewMode,
    );
    const busyTitle = 'Já existe um agent de implementação trabalhando nessa task';
    const hasImplModel = !!task.model;
    const hasAnyModel = !!(task.planModel || task.model);
    const canStartImpl = hasImplModel && !liveImplAgent;
    const canImprovePlan = hasAnyModel && !liveImplAgent;
    const implModelTag = task.model ? ` (${escapeHtml(shortModel(task.model))})` : '';
    const planModelTag = task.planModel ? ` (${escapeHtml(shortModel(task.planModel))})` : (task.model ? ` (${escapeHtml(shortModel(task.model))})` : '');
    const startImplAttrs = canStartImpl
      ? ''
      : liveImplAgent
        ? ` disabled title="${escapeAttr(busyTitle)}"`
        : ' disabled title="Selecione um modelo de Implementação na tarefa"';
    const improvePlanAttrs = canImprovePlan
      ? ''
      : liveImplAgent
        ? ` disabled title="${escapeAttr(busyTitle)}"`
        : ' disabled title="Selecione um modelo na tarefa"';
    showModal(`
      <div id="see-plan-modal">
        <div class="modal-header see-plan-header">
          <div>
            <strong>Plan — ${escapeHtml(task.id)}: ${escapeHtml(task.title)}</strong>
            ${planPathLabel ? `<div class="see-plan-path"><code>${planPathLabel}</code></div>` : ''}
          </div>
        </div>
        <div class="see-plan-body" id="see-plan-body">
          <div class="see-plan-loading">Loading plan…</div>
        </div>
        <div class="modal-actions see-plan-actions">
          <button class="btn btn-secondary" data-action="cancel">Fechar</button>
          <button class="btn" data-action="improve-plan-confirm" data-task-id="${escapeAttr(taskId)}"${improvePlanAttrs}>✎ Improve Plan${planModelTag}</button>
          <button class="btn card-btn-primary" data-action="start-implementation-from-plan" data-task-id="${escapeAttr(taskId)}"${startImplAttrs}>▶ Start Implementation${implModelTag}</button>
        </div>
      </div>`);
    vscode.postMessage({ type: 'getPlanContent', taskId });
  }

  function renderPlanContent(content, error) {
    const bodyEl = document.getElementById('see-plan-body');
    if (!bodyEl) return;
    if (error || content === null || content === undefined) {
      bodyEl.innerHTML = `<div class="see-plan-error">${escapeHtml(error || 'No plan content available.')}</div>`;
      return;
    }
    bodyEl.innerHTML = `<div class="md-rendered">${renderMarkdown(content)}</div>`;
  }

  /**
   * Lightweight Markdown → HTML renderer.
   * Supports: headings, code blocks (```), inline code, bold, italic, links,
   * unordered / ordered lists, blockquotes, paragraphs, horizontal rules,
   * and preserves intentional line breaks inside paragraphs.
   * Output is HTML-escaped first so nothing inside the markdown can inject tags.
   */
  function renderMarkdown(src) {
    // 1. Extract fenced code blocks so their content is never touched by other rules.
    const codeBlocks = [];
    let s = String(src).replace(/\r\n/g, '\n');
    s = s.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const i = codeBlocks.length;
      codeBlocks.push({ lang: lang.trim(), code });
      return ` CODEBLOCK${i} `;
    });

    // 2. Escape HTML on the remaining text.
    s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // 3. Block-level transformations done line-by-line.
    const lines = s.split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      // Horizontal rule
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        out.push('<hr>');
        i++;
        continue;
      }
      // Headings (#, ##, ###, ####, #####, ######)
      const hm = /^(#{1,6})\s+(.*)$/.exec(line);
      if (hm) {
        const level = hm[1].length;
        out.push(`<h${level}>${inlineFormat(hm[2])}</h${level}>`);
        i++;
        continue;
      }
      // Blockquote (consume consecutive > lines)
      if (/^>\s?/.test(line)) {
        const buf = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          buf.push(lines[i].replace(/^>\s?/, ''));
          i++;
        }
        out.push(`<blockquote>${inlineFormat(buf.join('<br>'))}</blockquote>`);
        continue;
      }
      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          buf.push(`<li>${inlineFormat(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
          i++;
        }
        out.push(`<ul>${buf.join('')}</ul>`);
        continue;
      }
      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          buf.push(`<li>${inlineFormat(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
          i++;
        }
        out.push(`<ol>${buf.join('')}</ol>`);
        continue;
      }
      // GFM table: a `| ... |` header row immediately followed by a
      // `|---|---|` separator row, then zero or more body rows.
      if (
        /^\s*\|.*\|\s*$/.test(line) &&
        i + 1 < lines.length &&
        /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
      ) {
        const splitRow = (row) => {
          let r = row.trim();
          if (r.startsWith('|')) r = r.slice(1);
          if (r.endsWith('|')) r = r.slice(0, -1);
          return r.split('|').map((c) => c.trim());
        };
        const headerCells = splitRow(line);
        const alignSpec = splitRow(lines[i + 1]).map((c) => {
          const left = c.startsWith(':');
          const right = c.endsWith(':');
          if (left && right) return 'center';
          if (right) return 'right';
          if (left) return 'left';
          return '';
        });
        i += 2;
        const bodyRows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          bodyRows.push(splitRow(lines[i]));
          i++;
        }
        const styleFor = (idx) =>
          alignSpec[idx] ? ` style="text-align:${alignSpec[idx]}"` : '';
        const thead =
          '<thead><tr>' +
          headerCells.map((c, idx) => `<th${styleFor(idx)}>${inlineFormat(c)}</th>`).join('') +
          '</tr></thead>';
        const tbody =
          '<tbody>' +
          bodyRows
            .map(
              (row) =>
                '<tr>' +
                row
                  .map((c, idx) => `<td${styleFor(idx)}>${inlineFormat(c)}</td>`)
                  .join('') +
                '</tr>',
            )
            .join('') +
          '</tbody>';
        out.push(`<table>${thead}${tbody}</table>`);
        continue;
      }
      // Blank line
      if (/^\s*$/.test(line)) {
        i++;
        continue;
      }
      // Code-block placeholder on its own line — emit as-is, restored later
      if (/^ CODEBLOCK\d+ $/.test(line.trim())) {
        out.push(line.trim());
        i++;
        continue;
      }
      // Paragraph (consume consecutive non-blank, non-block lines)
      const pbuf = [];
      while (
        i < lines.length &&
        !/^\s*$/.test(lines[i]) &&
        !/^(#{1,6})\s+/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !/^>\s?/.test(lines[i]) &&
        !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]) &&
        !/^ CODEBLOCK\d+ $/.test(lines[i].trim())
      ) {
        pbuf.push(lines[i]);
        i++;
      }
      if (pbuf.length > 0) {
        out.push(`<p>${inlineFormat(pbuf.join('<br>'))}</p>`);
      }
    }

    let html = out.join('\n');

    // 4. Restore fenced code blocks with their original (escaped) content.
    html = html.replace(/ CODEBLOCK(\d+) /g, (_, idx) => {
      const block = codeBlocks[parseInt(idx, 10)];
      const escaped = block.code
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const langClass = block.lang ? ` class="lang-${escapeAttr(block.lang)}"` : '';
      return `<pre><code${langClass}>${escaped}</code></pre>`;
    });

    return html;
  }

  function inlineFormat(text) {
    // Inline code (`code`) extracted first so other patterns don't touch it.
    const codes = [];
    let s = text.replace(/`([^`\n]+)`/g, (_, code) => {
      const i = codes.length;
      codes.push(code);
      return `CODE${i}`;
    });
    // Links [label](url) — url is already HTML-escaped at this point.
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) =>
      `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`,
    );
    // Bold **text** and __text__ (do bold before italic so ** isn't eaten by *)
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    // Italic *text* and _text_
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
    // Restore inline code
    s = s.replace(/CODE(\d+)/g, (_, i) => `<code>${codes[parseInt(i, 10)]}</code>`);
    return s;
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
    seePlanTaskId = null;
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
    if (action === 'confirm-start-impl') {
      vscode.postMessage({ type: 'startImplementation', taskId: dataset.taskId });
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
    if (action === 'confirm-start-review') {
      vscode.postMessage({ type: 'startReview', taskId: dataset.taskId });
      closeModal();
      currentView = 'agents';
      vscode.setState({ ...vscode.getState(), view: currentView });
      return;
    }
    if (action === 'confirm-start-all-reviews') {
      vscode.postMessage({ type: 'startAllReviewsByAI' });
      closeModal();
      currentView = 'agents';
      vscode.setState({ ...vscode.getState(), view: currentView });
      return;
    }
    if (action === 'checkout-branch') {
      vscode.postMessage({ type: 'checkoutBranch', taskId: dataset.taskId });
      return;
    }

    // See Plan modal footer actions
    if (action === 'start-implementation-from-plan') {
      const taskId = dataset.taskId;
      closeModal();
      // openConfirmStartImplementation reuses the existing confirm flow for impl launch.
      openConfirmStartImplementation(taskId);
      return;
    }
    if (action === 'improve-plan-confirm') {
      const taskId = dataset.taskId;
      closeModal();
      openConfirmImprovePlan(taskId);
      return;
    }
    if (action === 'confirm-improve-plan') {
      vscode.postMessage({ type: 'improvePlan', taskId: dataset.taskId });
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
    return { title: get('title').trim() || '(untitled)', taskType: get('taskType'), priority: get('priority'), status: get('status'), phase: get('phase'), assignee: get('assignee').trim(), model: get('model'), planModel: get('planModel'), description: get('description'), resolutionTrack: get('resolutionTrack'), blockedBy };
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
      if (typeof msg.autoStartReview === 'boolean') autoStartReview = msg.autoStartReview;
      render();
    }
    if (msg.type === 'contextContent') {
      openContextModal(msg.content);
    }
    if (msg.type === 'planContent') {
      // Only render if the See Plan modal is currently showing for this task.
      if (seePlanTaskId && msg.taskId === seePlanTaskId) {
        renderPlanContent(msg.content, msg.error);
      }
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

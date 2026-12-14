import { ProjectBacklog } from './project-backlog.mjs';
import { now } from './core.mjs';

function collectBacklogMetrics(plan) {
  let totalTasks = 0;
  let doneTasks = 0;
  let blockedBacklogTasks = [];
  let openAssumptions = [];
  let nextTasks = [];
  let currentStage = null;
  const stages = Array.isArray(plan?.stages) ? plan.stages : [];

  function walk(node, stageTitle) {
    if (!node) return;
    if (node.kind === 'task') {
      totalTasks++;
      const checks = Array.isArray(node.checks) ? node.checks : [];
      const acceptance = Array.isArray(node.acceptance) ? node.acceptance : [];
      const hasVerifiedAcceptance = acceptance.length > 0 && acceptance.every(a => a.passed === true || Boolean(a.ref));
      const allChecksDone = checks.length > 0 && checks.every(c => c.done === true);
      const isDone = node.status === 'done' || node.status === 'completed' || hasVerifiedAcceptance || (acceptance.length === 0 && allChecksDone);
      if (isDone) {
        doneTasks++;
      } else {
        if (node.status === 'blocked') {
          blockedBacklogTasks.push({ id: node.id, title: node.title, stage: stageTitle, reason: node.blockedReason || '工作项标记为阻塞' });
        } else if (nextTasks.length < 3) {
          nextTasks.push({ id: node.id, title: node.title, stage: stageTitle, priority: node.priority || 'normal' });
        }
      }
      if (Array.isArray(node.assumptions)) {
        for (const [idx, a] of node.assumptions.entries()) {
          if (a && !['confirmed', 'refuted', 'archived'].includes(a.state)) {
            openAssumptions.push({
              taskId: node.id,
              taskTitle: node.title,
              assumptionIndex: idx,
              statement: a.statement || a.text || a.title || '',
              state: a.state || 'open',
            });
          }
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child, stageTitle);
    }
  }

  for (const stage of stages) {
    const beforeTotal = totalTasks;
    const beforeDone = doneTasks;
    walk(stage, stage.title || stage.id);
    const stageTotal = totalTasks - beforeTotal;
    const stageDone = doneTasks - beforeDone;
    if (!currentStage && (stageTotal === 0 || stageDone < stageTotal)) {
      currentStage = { id: stage.id, title: stage.title || stage.id, done: stageDone, total: stageTotal };
    }
  }
  if (!currentStage && stages.length) {
    const last = stages[stages.length - 1];
    currentStage = { id: last.id, title: last.title || last.id, done: doneTasks, total: totalTasks };
  }

  return {
    stageCount: stages.length,
    currentStage,
    totalTasks,
    doneTasks,
    // Strictly computed from real work items — null when no work items exist (never fabricated!)
    completionRatio: totalTasks > 0 ? Number((doneTasks / totalTasks).toFixed(4)) : null,
    completionPercent: totalTasks > 0 ? Math.round((doneTasks / totalTasks) * 100) : null,
    blockedBacklogTasks,
    openAssumptions,
    nextTasks,
  };
}

export function getWorkspaceOverview(lib, actor, {
  agentHub = null,
  permissionCenter = null,
  vault = null,
  deliverableHub = null,
  eventBus = null,
  includeArchived = false,
} = {}) {
  const allEntries = lib.search(actor, { trash: false });
  const projects = allEntries.filter(r => r.kind === 'project' && (includeArchived || r.status !== 'deprecated'));
  const entryCountsByProject = new Map();
  const unverifiedHypotheses = [];
  const recentOutputs = [];

  for (const r of allEntries) {
    if (r.kind === 'project') continue;
    for (const pid of (r.projectIds || [])) {
      entryCountsByProject.set(pid, (entryCountsByProject.get(pid) || 0) + 1);
    }
    if (r.kind === 'idea' && r.hypothesisState && !['confirmed', 'refuted', 'archived'].includes(r.hypothesisState)) {
      unverifiedHypotheses.push({
        source: 'idea',
        id: r.id,
        title: r.title,
        state: r.hypothesisState,
        projectIds: r.projectIds || [],
        updatedAt: r.updatedAt,
      });
    }
    if (r.kind === 'output') {
      recentOutputs.push({
        id: r.id,
        title: r.title,
        revision: r.revision,
        projectIds: r.projectIds || [],
        verification: r.verification,
        updatedAt: r.updatedAt,
      });
    }
  }

  recentOutputs.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  const backlogService = new ProjectBacklog(lib);
  const allTasks = agentHub ? agentHub.listOpenTaskSummaries() : [];
  const agents = agentHub ? agentHub.listAgents().agents : [];
  const proposals = lib.proposals(actor).filter(p => p.state === 'pending');

  const projectSummaries = [];
  const blockedItems = [];
  const pausedItems = [];
  const pendingReviewItems = [];
  const priorityNextActions = [];

  for (const p of projects) {
    let metrics = {
      stageCount: 0,
      currentStage: null,
      totalTasks: 0,
      doneTasks: 0,
      completionRatio: null,
      completionPercent: null,
      blockedBacklogTasks: [],
      openAssumptions: [],
      nextTasks: [],
    };
    try {
      const snap = backlogService.get(actor, p.id);
      if (snap?.plan) metrics = collectBacklogMetrics(snap.plan);
    } catch { /* Project without backlog keeps 0/null metrics honestly */ }

    const pTasks = allTasks.filter(t => t.projectId === p.id);
    const activeTasks = pTasks.filter(t => ['assigned', 'running'].includes(t.status));
    const reviewTasks = pTasks.filter(t => t.status === 'review');
    const blockedTasks = pTasks.filter(t => t.status === 'blocked');
    const pausedTasks = pTasks.filter(t => t.status === 'paused');
    const queuedTasks = pTasks.filter(t => t.status === 'queued');

    for (const task of pausedTasks) {
      const reason = task.blockedReason || '任务已暂停，请检查任务设置。';
      pausedItems.push({projectId: p.id, projectTitle: p.title, taskId: task.id, title: task.title,
        agentId: task.agentId, reason});
      priorityNextActions.push({priority: 1, type: 'inspect_paused_task', projectId: p.id,
        projectTitle: p.title, targetId: task.id, summary: `已暂停：${task.title}（${reason}）`});
    }
    for (const bt of blockedTasks) {
      blockedItems.push({
        source: 'agent_task',
        projectId: p.id,
        projectTitle: p.title,
        taskId: bt.id,
        title: bt.title,
        agentId: bt.agentId,
        reason: bt.blockedReason || '依赖未满足或任务被阻塞',
      });
    }
    for (const bbt of metrics.blockedBacklogTasks) {
      blockedItems.push({
        source: 'backlog',
        projectId: p.id,
        projectTitle: p.title,
        workItemId: bbt.id,
        title: bbt.title,
        stage: bbt.stage,
        reason: bbt.reason,
      });
    }
    for (const rt of reviewTasks) {
      pendingReviewItems.push({
        source: 'agent_task',
        projectId: p.id,
        projectTitle: p.title,
        taskId: rt.id,
        title: rt.title,
        agentId: rt.agentId,
        submittedAt: rt.submittedAt || rt.updatedAt,
      });
    }
    for (const oa of metrics.openAssumptions) {
      unverifiedHypotheses.push({
        source: 'task_assumption',
        projectId: p.id,
        projectTitle: p.title,
        ...oa,
      });
    }

    if (blockedTasks.length) {
      priorityNextActions.push({
        priority: 1,
        type: 'unblock_task',
        projectId: p.id,
        projectTitle: p.title,
        targetId: blockedTasks[0].id,
        summary: `解除阻塞：${blockedTasks[0].title}（${blockedTasks[0].blockedReason || '需处理阻塞原因'}）`,
      });
    }
    if (reviewTasks.length) {
      priorityNextActions.push({
        priority: 2,
        type: 'review_agent_output',
        projectId: p.id,
        projectTitle: p.title,
        targetId: reviewTasks[0].id,
        summary: `验收 Agent 成果：${reviewTasks[0].title}`,
      });
    }
    if (queuedTasks.length) {
      priorityNextActions.push({
        priority: 3,
        type: 'execute_queued_task',
        projectId: p.id,
        projectTitle: p.title,
        targetId: queuedTasks[0].id,
        summary: `推进排队任务：${queuedTasks[0].title}（Agent: ${queuedTasks[0].agentId}）`,
      });
    } else if (metrics.nextTasks.length) {
      priorityNextActions.push({
        priority: 4,
        type: 'next_backlog_task',
        projectId: p.id,
        projectTitle: p.title,
        targetId: metrics.nextTasks[0].id,
        summary: `推进项目脉络任务：${metrics.nextTasks[0].title}`,
      });
    }

    projectSummaries.push({
      id: p.id,
      title: p.title,
      status: p.status,
      purpose: p.projectPurpose || null,
      revision: p.revision,
      entryCount: entryCountsByProject.get(p.id) || 0,
      stageCount: metrics.stageCount,
      currentStage: metrics.currentStage,
      progress: {
        done: metrics.doneTasks,
        total: metrics.totalTasks,
        ratio: metrics.completionRatio,
        percent: metrics.completionPercent,
        basis: 'verified_work_items',
      },
      agentTasks: {
        active: activeTasks.length,
        queued: queuedTasks.length,
        paused: pausedTasks.length,
        review: reviewTasks.length,
        blocked: blockedTasks.length,
      },
      openHypothesesCount: metrics.openAssumptions.length,
      updatedAt: p.updatedAt,
    });
  }

  for (const prop of proposals) {
    pendingReviewItems.push({
      source: 'proposal',
      proposalId: prop.id,
      kind: prop.data?.kind || 'proposal',
      targetId: prop.data?.targetId || null,
      title: prop.data?.proposed?.title || prop.data?.kind || '待审提案',
      createdAt: prop.createdAt,
    });
  }

  const deliverablesPending = deliverableHub
    ? deliverableHub.listDeliverables({ status: 'pending_review', limit: 30 }).deliverables
    : [];
  for (const d of deliverablesPending) {
    pendingReviewItems.push({
      source: 'deliverable',
      deliverableId: d.id,
      projectId: d.projectId,
      title: d.title,
      agentId: d.agentId,
      createdAt: d.createdAt,
    });
  }

  let resourceAndQuota = { vaultAvailable: false, keys: [], totalCallsThisMonth: 0, resetsAt: null };
  if (vault && actor?.role === 'owner') {
    try {
      const list = vault.list(actor);
      resourceAndQuota = {
        vaultAvailable: true,
        resetsAt: list.resetsAt,
        totalCallsThisMonth: list.keys.reduce((sum, k) => sum + (k.usedThisMonth || 0), 0),
        keys: list.keys.map(k => ({
          id: k.id,
          label: k.label,
          provider: k.provider,
          model: k.model,
          usedThisMonth: k.usedThisMonth || 0,
          monthlyLimit: k.monthlyLimit,
          remaining: k.monthlyLimit == null ? null : Math.max(0, k.monthlyLimit - (k.usedThisMonth || 0)),
        })),
      };
    } catch { /* Vault unavailable or locked */ }
  }

  priorityNextActions.sort((a, b) => a.priority - b.priority);

  return {
    generatedAt: now(),
    workspaceId: lib.setting('workspaceId'),
    recoveryGeneration: lib.setting('recoveryGeneration'),
    summary: {
      totalProjects: projectSummaries.length,
      totalEntries: allEntries.length,
      workingAgents: agents.filter(a => a.working).length,
      connectedAgents: agents.filter(a => a.connected).length,
      totalRegisteredAgents: agents.length,
      pendingReviews: pendingReviewItems.length,
      blockedTasks: blockedItems.length,
      pausedTasks: pausedItems.length,
      unverifiedHypotheses: unverifiedHypotheses.length,
      emergencyPaused: permissionCenter?.policy?.emergencyPaused === true,
    },
    projects: projectSummaries,
    activeAgents: agents.map(a => ({
      id: a.id,
      name: a.name,
      status: a.status,
      connected: a.connected,
      working: a.working,
      lastHeartbeatAt: a.lastHeartbeatAt,
      activeTasks: a.activeTasks,
    })),
    pendingReviews: pendingReviewItems.slice(0, 50),
    blockedTasks: blockedItems.slice(0, 50),
    pausedTasks: pausedItems.slice(0, 50),
    unverifiedHypotheses: unverifiedHypotheses.slice(0, 50),
    priorityNextActions: priorityNextActions.slice(0, 20),
    recentOutputs: recentOutputs.slice(0, 20),
    resourceAndQuota,
    recentEvents: eventBus ? eventBus.listEvents({ limit: 15 }).events : [],
  };
}

import { appState } from './state.js';
import { onChange as onStatusChange } from './session-activity.js';
import { getTaskBySessionId, moveTask, updateTask, getColumnByBehavior, getBoard } from './board-state.js';
import { setPendingPrompt } from './components/terminal-pane.js';
import { getVerdict, clearVerdict } from './board-verdict.js';
import { getActiveGitPath } from './git-status.js';
import type { BoardTask, ProviderId, BoardColumn, BoardData } from '../shared/types.js';

function moveTaskToDone(task: BoardTask): void {
  const doneCol = getColumnByBehavior('terminal');
  if (doneCol && task.columnId !== doneCol.id) {
    moveTask(task.id, doneCol.id, 0, undefined, false);
  }
}

/** Track tasks already auto-spawned to avoid double-spawning on re-renders. */
const autoSpawnedTaskIds = new Set<string>();

/** Cached verdict config from main process (paths don't change at runtime). */
let verdictConfigPromise: Promise<{ scriptPath: string; statusDir: string; sessionIdVar: string }> | null = null;

function getVerdictConfig(): Promise<{ scriptPath: string; statusDir: string; sessionIdVar: string }> {
  if (!verdictConfigPromise) {
    verdictConfigPromise = window.vibeyard.board.getVerdictConfig();
  }
  return verdictConfigPromise;
}

function buildVerdictSystemPrompt(config: { scriptPath: string; statusDir: string; sessionIdVar: string }): string {
  const script = config.scriptPath.replace(/\\/g, '/');
  const dir = config.statusDir.replace(/\\/g, '/');
  return (
    `\n\nWhen you have finished your review, you MUST signal the result by running ` +
    `exactly one of these two commands before ending the session:\n\n` +
    `PASS (review approved):\n` +
    `  python "${script}" "${config.sessionIdVar}" "${dir}" PASS\n\n` +
    `FAIL (review rejected):\n` +
    `  python "${script}" "${config.sessionIdVar}" "${dir}" FAIL "Brief reason for rejection"\n\n` +
    `You must run exactly one of these commands. The reason should be a single sentence ` +
    `explaining what is wrong, so it can be appended to the task notes.`
  );
}

/** Build a stage-aware prompt so entering Reviewer/QA performs review/validation, not rebuild. */
function buildStagePrompt(task: BoardTask, column: BoardColumn): string {
  const basePrompt = task.prompt.trim();
  const title = task.title || 'this task';
  const handover = formatHandover(task);

  switch (column.title.toLowerCase()) {
    case 'reviewer':
      return (
        `You are reviewing the implementation for "${title}".\n\n` +
        `Original plan/prompt:\n${basePrompt}\n\n` +
        (handover ? `WORKSPACE STATE (captured from the previous agent):\n${handover}\n\n` : '') +
        `Review the completed work against the plan above. Check for:\n` +
        `- Correctness and completeness\n` +
        `- Scope creep (anything implemented that was not requested)\n` +
        `- Missing error handling or edge cases\n` +
        `- Code quality and adherence to project conventions\n\n` +
        `Provide a concise verdict. If the work is approved, say PASS. ` +
        `If rejected, explain the specific issues so they can be fixed.`
      );
    case 'qa':
      return (
        `You are performing acceptance testing / QA for "${title}".\n\n` +
        `Original plan/prompt:\n${basePrompt}\n\n` +
        (handover ? `WORKSPACE STATE (captured from the previous agent):\n${handover}\n\n` : '') +
        `Validate the implementation against the acceptance criteria in the plan. ` +
        `Run any relevant tests. Check for regressions.\n\n` +
        `If everything passes, say PASS. If issues remain, describe them clearly.`
      );
    default:
      // Lead Coder, Coder, or any other implementation stage: run the original prompt
      // If this is a retry (rejectionReason exists), prepend the feedback
      if (task.rejectionReason) {
        return (
          `A previous attempt at this task was reviewed and rejected.\n\n` +
          `Feedback from reviewer/QA:\n${task.rejectionReason}\n\n` +
          (handover ? `PREVIOUS WORKSPACE STATE:\n${handover}\n\n` : '') +
          `Please address the feedback above and re-implement the task.\n\n` +
          `Original plan/prompt:\n${basePrompt}`
        );
      }
      return basePrompt;
  }
}

/** Format captured handover context as a human-readable string for prompts. */
function formatHandover(task: BoardTask): string {
  const parts: string[] = [];
  if (task.lastBranch) {
    parts.push(`Branch: ${task.lastBranch}`);
  }
  if (task.lastChangedFiles) {
    try {
      const files = JSON.parse(task.lastChangedFiles) as Array<{ path: string; status: string; area: string }>;
      if (files.length > 0) {
        parts.push(`Changed files:\n${files.map(f => `  [${f.area}] ${f.path} (${f.status})`).join('\n')}`);
      }
    } catch {
      // ignore malformed JSON
    }
  }
  if (task.lastDiffPreview) {
    parts.push(`Diff preview:\n${task.lastDiffPreview}`);
  }
  return parts.join('\n');
}

/** Capture git state (branch, changed files, diff preview) for handover to next agent. */
async function captureHandover(projectPath: string): Promise<Pick<BoardTask, 'lastBranch' | 'lastChangedFiles' | 'lastDiffPreview'>> {
  const result: Pick<BoardTask, 'lastBranch' | 'lastChangedFiles' | 'lastDiffPreview'> = {};
  try {
    const gitPath = getActiveGitPath(appState.activeProject?.id ?? '');
    if (!gitPath) return result;

    const status = await window.vibeyard.git.getStatus(gitPath) as { isGitRepo: boolean; branch: string | null };
    if (!status.isGitRepo) return result;
    if (status.branch) result.lastBranch = status.branch;

    const files = await window.vibeyard.git.getFiles(gitPath) as Array<{ path: string; status: string; area: string }>;
    result.lastChangedFiles = JSON.stringify(files);

    // Build a truncated diff preview for up to 5 files
    const MAX_FILES = 5;
    const MAX_DIFF_PER_FILE = 800;
    const MAX_TOTAL_DIFF = 3000;
    const diffParts: string[] = [];
    let totalLen = 0;

    for (const file of files.slice(0, MAX_FILES)) {
      if (totalLen >= MAX_TOTAL_DIFF) break;
      try {
        const diff = await window.vibeyard.git.getDiff(gitPath, file.path, file.area) as string;
        const truncated = diff.length > MAX_DIFF_PER_FILE ? diff.slice(0, MAX_DIFF_PER_FILE) + '\n...(truncated)' : diff;
        const part = `--- ${file.path} ---\n${truncated}`;
        diffParts.push(part);
        totalLen += part.length;
      } catch {
        // skip files we can't diff
      }
    }

    if (diffParts.length > 0) {
      result.lastDiffPreview = diffParts.join('\n\n');
    }
  } catch {
    // Silently ignore git errors — handover is best-effort
  }
  return result;
}

/** Resolve the correct implementation lane for a rejected task based on stored complexity. */
function resolveImplementationLane(task: BoardTask, board: BoardData): BoardColumn | undefined {
  // Prefer explicit lane if set
  if (task.implementationLane) {
    const targetTitle = task.implementationLane === 'lead-coder' ? 'Lead Coder' : 'Coder';
    return board.columns.find((c: BoardColumn) => c.title.toLowerCase() === targetTitle.toLowerCase());
  }
  // Fall back to complexity
  if (task.complexity === 'complex') {
    return board.columns.find((c: BoardColumn) => c.title.toLowerCase() === 'lead coder');
  }
  if (task.complexity === 'routine') {
    return board.columns.find((c: BoardColumn) => c.title.toLowerCase() === 'coder');
  }
  // Legacy fallback: use any implementation lane or first active column
  return board.columns.find((c: BoardColumn) => c.behavior === 'active');
}

async function autoSpawnTask(task: BoardTask): Promise<void> {
  const project = appState.activeProject;
  if (!project) return;
  if (task.sessionId) return; // already has active session
  if (autoSpawnedTaskIds.has(task.id)) return; // already spawned for this stage

  const board = getBoard();
  if (!board) return;
  const column = board.columns.find(c => c.id === task.columnId);
  if (!column?.agentProviderId) return;

  const stagePrompt = buildStagePrompt(task, column);
  if (!stagePrompt.trim()) return;

  const providerId: ProviderId = column.agentProviderId ?? task.providerId ?? 'claude';
  const sessionName = task.title || task.prompt.slice(0, 40);
  const session = task.planMode
    ? appState.addPlanSession(project.id, sessionName, true, providerId)
    : appState.addSession(project.id, sessionName, undefined, providerId);

  if (!session) return;

  autoSpawnedTaskIds.add(task.id);
  updateTask(task.id, { sessionId: session.id, providerId });

  // Record workflow history
  const history = task.workflowHistory ? [...task.workflowHistory] : [];
  if (!history.includes(column.id)) {
    history.push(column.id);
  }
  updateTask(task.id, { workflowHistory: history });

  setPendingPrompt(session.id, stagePrompt);

  // Auto-inject verdict instructions for Reviewer and QA columns
  if (column.title.toLowerCase() === 'reviewer' || column.title.toLowerCase() === 'qa') {
    const config = await getVerdictConfig();
    const instructions = buildVerdictSystemPrompt(config);
    session.pendingSystemPrompt = instructions;
  }
}

export function initBoardSessionSync(): void {
  onStatusChange(async (sessionId, status) => {
    if (status !== 'completed') return;
    const task = getTaskBySessionId(sessionId);
    if (!task) return;

    const board = getBoard();
    const currentCol = board?.columns.find((c: BoardColumn) => c.id === task.columnId);
    const verdict = getVerdict(sessionId);

    // Capture workspace handover context before moving the task
    const project = appState.activeProject;
    const handover = project ? await captureHandover(project.path) : {};

    // --- Rejection branch ---
    if (verdict?.verdict === 'FAIL') {
      const newRetry = (task.retryCount ?? 0) + 1;
      const maxRetries = currentCol?.maxRetries ?? 3;

      if (newRetry > maxRetries) {
        // Max retries exceeded — send to inbox for human triage
        const inboxCol = getColumnByBehavior('inbox');
        if (inboxCol) {
          autoSpawnedTaskIds.add(task.id); // prevent re-spawn during board-changed
          updateTask(task.id, {
            sessionId: undefined,
            retryCount: newRetry,
            rejectionReason: `Max retries exceeded (${maxRetries}): ${verdict.reason ?? ''}`,
            ...handover,
          });
          autoSpawnedTaskIds.delete(task.id);
          moveTask(task.id, inboxCol.id, 0, undefined, false);
        }
        clearVerdict(sessionId);
        return;
      }

      // Compute reject target: prefer complexity-based routing for Reviewer/QA
      // when task has explicit routing metadata, otherwise fall back to legacy
      // rejectColumnId for backward compatibility
      let rejectTargetId: string | undefined;
      const hasRoutingMetadata = !!task.complexity || !!task.implementationLane;
      if (hasRoutingMetadata && board && (currentCol?.title.toLowerCase() === 'reviewer' || currentCol?.title.toLowerCase() === 'qa')) {
        const targetCol = resolveImplementationLane(task, board);
        if (targetCol) rejectTargetId = targetCol.id;
      }
      if (!rejectTargetId && currentCol?.rejectColumnId) {
        rejectTargetId = currentCol.rejectColumnId;
      }

      if (rejectTargetId) {
        autoSpawnedTaskIds.add(task.id); // prevent re-spawn during board-changed
        updateTask(task.id, {
          sessionId: undefined,
          retryCount: newRetry,
          rejectionReason: verdict.reason ?? '',
          ...handover,
        });
        autoSpawnedTaskIds.delete(task.id);
        moveTask(task.id, rejectTargetId, 0, undefined, false);
      } else {
        // No reject target configured — send to inbox
        const inboxCol = getColumnByBehavior('inbox');
        if (inboxCol) {
          autoSpawnedTaskIds.add(task.id);
          updateTask(task.id, {
            sessionId: undefined,
            retryCount: newRetry,
            rejectionReason: `No reject target configured: ${verdict.reason ?? ''}`,
            ...handover,
          });
          autoSpawnedTaskIds.delete(task.id);
          moveTask(task.id, inboxCol.id, 0, undefined, false);
        }
      }
      clearVerdict(sessionId);
      return;
    }

    // --- Normal advance branch ---
    clearVerdict(sessionId);
    if (currentCol?.nextColumnId) {
      autoSpawnedTaskIds.delete(task.id);
      updateTask(task.id, { sessionId: undefined, ...handover });
      moveTask(task.id, currentCol.nextColumnId, 0, undefined, false);
    } else {
      updateTask(task.id, handover);
      moveTaskToDone(task);
    }
  });

  appState.on('session-removed', (data) => {
    const { sessionId } = data as { projectId: string; sessionId: string };
    const task = getTaskBySessionId(sessionId);
    if (!task) return;

    moveTaskToDone(task);
    updateTask(task.id, { sessionId: undefined });
  });

  // When CLI session ID is assigned → persist it on the task
  appState.on('session-changed', () => {
    const project = appState.activeProject;
    if (!project?.board) return;

    for (const task of project.board.tasks) {
      if (!task.sessionId) continue;
      const session = project.sessions.find(s => s.id === task.sessionId);
      if (session?.cliSessionId && task.cliSessionId !== session.cliSessionId) {
        updateTask(task.id, { cliSessionId: session.cliSessionId });
      }
    }
  });

  // Auto-spawn sessions for tasks in agent columns that don't have one yet
  appState.on('board-changed', () => {
    const board = getBoard();
    if (!board) return;
    for (const task of board.tasks) {
      if (task.sessionId) continue;
      const column = board.columns.find((c: BoardColumn) => c.id === task.columnId);
      if (!column?.agentProviderId) continue;
      autoSpawnTask(task);
    }
  });
}

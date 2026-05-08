import { appState } from './state.js';
import type { BoardTask, BoardColumn, BoardData, ColumnBehavior, TagDefinition, ProviderId } from '../shared/types.js';

export function getBoard(): BoardData | undefined {
  return appState.activeProject?.board;
}

export function getColumnByBehavior(behavior: ColumnBehavior): BoardColumn | undefined {
  const board = getBoard();
  if (!board) return undefined;
  return board.columns.find(c => c.behavior === behavior);
}

/**
 * Route a task to the correct column on import.
 * Priority: 1) match providerId → column.agentProviderId, 2) match targetColumn → column.title, 3) fallback to inbox.
 */
export function resolveTargetColumn(task: { providerId?: ProviderId; targetColumn?: string }): string | undefined {
  const board = getBoard();
  if (!board) return undefined;

  if (task.providerId) {
    const col = board.columns.find(c => c.agentProviderId === task.providerId);
    if (col) return col.id;
  }

  if (task.targetColumn) {
    const needle = task.targetColumn.toLowerCase();
    const col = board.columns.find(c => c.title.toLowerCase() === needle);
    if (col) return col.id;
  }

  return undefined;
}

export function getTasksForColumn(columnId: string): BoardTask[] {
  const board = getBoard();
  if (!board) return [];
  return board.tasks
    .filter(t => t.columnId === columnId)
    .sort((a, b) => a.order - b.order);
}

export function getTaskBySessionId(sessionId: string): BoardTask | undefined {
  const board = getBoard();
  if (!board) return undefined;
  return board.tasks.find(t => t.sessionId === sessionId);
}

export function getTaskByCliSessionId(cliSessionId: string): BoardTask | undefined {
  const board = getBoard();
  if (!board) return undefined;
  return board.tasks.find(t => t.cliSessionId === cliSessionId);
}

export function addTask(partial: Partial<BoardTask>): BoardTask | undefined {
  const board = getBoard();
  if (!board) return undefined;

  const columnId = partial.columnId ?? getColumnByBehavior('inbox')?.id ?? board.columns[0]?.id;
  if (!columnId) return undefined;

  const tasksInColumn = board.tasks.filter(t => t.columnId === columnId);
  const maxOrder = tasksInColumn.reduce((max, t) => Math.max(max, t.order), -1);

  const now = Date.now();
  const taskId = partial.id ?? crypto.randomUUID();
  const task: BoardTask = {
    id: taskId,
    title: partial.title ?? '',
    prompt: partial.prompt ?? '',
    columnId,
    order: maxOrder + 1,
    createdAt: partial.createdAt || now,
    updatedAt: now,
    ...(partial.notes ? { notes: partial.notes } : {}),
    ...(partial.tags && partial.tags.length > 0 ? { tags: partial.tags } : {}),
    ...(partial.providerId ? { providerId: partial.providerId } : {}),
    ...(partial.planMode !== undefined ? { planMode: partial.planMode } : {}),
    ...(partial.complexity ? { complexity: partial.complexity } : {}),
    ...(partial.implementationLane ? { implementationLane: partial.implementationLane } : {}),
    ...(partial.workflowHistory ? { workflowHistory: partial.workflowHistory } : {}),
  };

  board.tasks.push(task);
  appState.notifyBoardChanged();
  return task;
}

export function updateTask(taskId: string, updates: Partial<BoardTask>): void {
  const board = getBoard();
  if (!board) return;
  const task = board.tasks.find(t => t.id === taskId);
  if (!task) return;
  const safeUpdates = { ...updates };
  if (safeUpdates.columnId && !board.columns.some(c => c.id === safeUpdates.columnId)) {
    delete safeUpdates.columnId;
  }
  Object.assign(task, safeUpdates, { updatedAt: Date.now() });
  appState.notifyBoardChanged();
}

export function deleteTask(taskId: string): void {
  const board = getBoard();
  if (!board) return;
  const task = board.tasks.find(t => t.id === taskId);
  if (!task) return;

  const columnId = task.columnId;
  const order = task.order;
  board.tasks = board.tasks.filter(t => t.id !== taskId);

  board.tasks
    .filter(t => t.columnId === columnId && t.order > order)
    .forEach(t => t.order--);

  appState.notifyBoardChanged();
}

export function moveTask(
  taskId: string,
  toColumnId: string,
  toOrder: number,
  _fromColumnId?: string, // unused but reserved for future use
  resetRetryCount: boolean = true,
): void {
  const board = getBoard();
  if (!board) return;
  const task = board.tasks.find(t => t.id === taskId);
  if (!task) return;
  if (!board.columns.some(c => c.id === toColumnId)) return;

  const fromColumnId = task.columnId;

  if (fromColumnId !== toColumnId) {
    board.tasks
      .filter(t => t.columnId === fromColumnId && t.order > task.order)
      .forEach(t => t.order--);
  } else {
    // Same column: remove from current position first
    board.tasks
      .filter(t => t.columnId === fromColumnId && t.id !== taskId && t.order > task.order)
      .forEach(t => t.order--);
  }

  board.tasks
    .filter(t => t.columnId === toColumnId && t.order >= toOrder && t.id !== taskId)
    .forEach(t => t.order++);

  task.columnId = toColumnId;
  task.order = toOrder;
  if (resetRetryCount && (task.retryCount ?? 0) > 0) {
    task.retryCount = 0;
  }
  task.updatedAt = Date.now();

  appState.notifyBoardChanged();
}

export function addColumn(title: string, afterColumnId?: string): BoardColumn | undefined {
  const board = getBoard();
  if (!board) return undefined;

  let insertOrder: number;
  if (afterColumnId) {
    const afterCol = board.columns.find(c => c.id === afterColumnId);
    insertOrder = afterCol ? afterCol.order + 1 : board.columns.length;
  } else {
    insertOrder = board.columns.length;
  }

  // Shift columns at or after insertion point
  board.columns
    .filter(c => c.order >= insertOrder)
    .forEach(c => c.order++);

  const column: BoardColumn = {
    id: crypto.randomUUID(),
    title,
    order: insertOrder,
    behavior: 'none',
  };
  board.columns.push(column);
  appState.notifyBoardChanged();
  return column;
}

export function renameColumn(columnId: string, title: string): void {
  const board = getBoard();
  if (!board) return;
  const column = board.columns.find(c => c.id === columnId);
  if (!column) return;
  column.title = title;
  appState.notifyBoardChanged();
}

export function deleteColumn(columnId: string): void {
  const board = getBoard();
  if (!board) return;

  const column = board.columns.find(c => c.id === columnId);
  if (!column) return;

  // Prevent deleting if it's the last column
  if (board.columns.length <= 1) return;

  // Prevent deleting behavior columns (inbox, active, terminal)
  if (column.behavior !== 'none') return;

  // Move orphaned tasks to inbox column
  const inboxCol = getColumnByBehavior('inbox') ?? board.columns.find(c => c.id !== columnId)!;
  const orphanedTasks = board.tasks.filter(t => t.columnId === columnId);
  const maxInboxOrder = board.tasks
    .filter(t => t.columnId === inboxCol.id)
    .reduce((max, t) => Math.max(max, t.order), -1);

  orphanedTasks.forEach((t, i) => {
    t.columnId = inboxCol.id;
    t.order = maxInboxOrder + 1 + i;
  });

  board.columns = board.columns.filter(c => c.id !== columnId);
  board.columns.sort((a, b) => a.order - b.order).forEach((c, i) => c.order = i);

  appState.notifyBoardChanged();
}

export function reorderColumns(columnIds: string[]): void {
  const board = getBoard();
  if (!board) return;
  for (let i = 0; i < columnIds.length; i++) {
    const col = board.columns.find(c => c.id === columnIds[i]);
    if (col) col.order = i;
  }
  appState.notifyBoardChanged();
}

export function updateColumn(columnId: string, updates: Partial<Omit<BoardColumn, 'id'>>): void {
  const board = getBoard();
  if (!board) return;
  const column = board.columns.find(c => c.id === columnId);
  if (!column) return;
  Object.assign(column, updates);
  appState.notifyBoardChanged();
}

/** One-click scaffold: turn the default Backlog/Ready/Running/Done board into a full
 *  agent pipeline: Inbox → Coder → Lead Coder → Reviewer → QA → Done.
 *  Returns true if scaffolding occurred, false if pipeline already exists. */
export function scaffoldPipelineBoard(): boolean {
  const board = getBoard();
  if (!board) return false;
  if (board.columns.some(c => c.agentProviderId)) return false;

  // Find Inbox and Done columns; create them if missing
  let inboxCol = board.columns.find(c => c.behavior === 'inbox');
  if (!inboxCol) {
    inboxCol = {
      id: crypto.randomUUID(),
      title: 'Inbox',
      order: 0,
      behavior: 'inbox',
    };
    board.columns.push(inboxCol);
  }
  let doneCol = board.columns.find(c => c.behavior === 'terminal');
  if (!doneCol) {
    doneCol = {
      id: crypto.randomUUID(),
      title: 'Done',
      order: 999,
      behavior: 'terminal',
    };
    board.columns.push(doneCol);
  }

  // Move any tasks from "Ready" / "Running" columns into Inbox
  const discardCols = board.columns.filter(
    c => c.behavior === 'none' || (c.behavior === 'active' && c.title !== 'Running')
  );
  for (const discard of discardCols) {
    const orphaned = board.tasks.filter(t => t.columnId === discard.id);
    const maxInboxOrder = board.tasks
      .filter(t => t.columnId === inboxCol.id)
      .reduce((max, t) => Math.max(max, t.order), -1);
    orphaned.forEach((t, i) => {
      t.columnId = inboxCol.id;
      t.order = maxInboxOrder + 1 + i;
    });
  }

  // Remove discarded columns (except Inbox / Done)
  board.columns = board.columns.filter(
    c => c.id === inboxCol.id || c.id === doneCol.id
  );

  // Sort remaining by order so we can insert cleanly
  board.columns.sort((a, b) => a.order - b.order);
  let nextOrder = 1;

  const leadId = crypto.randomUUID();
  const coderId = crypto.randomUUID();
  const reviewerId = crypto.randomUUID();
  const qaId = crypto.randomUUID();

  const pipeline: BoardColumn[] = [
    {
      id: leadId,
      title: 'Lead Coder',
      order: nextOrder++,
      behavior: 'active',
      agentProviderId: 'claude-lead-coder' as ProviderId,
      nextColumnId: reviewerId,
    },
    {
      id: coderId,
      title: 'Coder',
      order: nextOrder++,
      behavior: 'active', // keeps manual "Run" clicks working
      agentProviderId: 'claude-coder' as ProviderId,
      nextColumnId: reviewerId,
    },
    {
      id: reviewerId,
      title: 'Reviewer',
      order: nextOrder++,
      behavior: 'none',
      agentProviderId: 'claude-reviewer' as ProviderId,
      nextColumnId: qaId,
    },
    {
      id: qaId,
      title: 'QA',
      order: nextOrder++,
      behavior: 'none',
      agentProviderId: 'claude-qa' as ProviderId,
      nextColumnId: doneCol.id,
    },
  ];

  // Insert pipeline columns between Inbox (order 0) and Done (order nextOrder)
  doneCol.order = nextOrder;
  board.columns.push(...pipeline);
  board.columns.sort((a, b) => a.order - b.order);
  board.columns.forEach((c, i) => (c.order = i));

  appState.notifyBoardChanged();
  return true;
}

export const TAG_COLORS = ['blue', 'green', 'amber', 'red', 'purple', 'cyan', 'pink', 'gray'];

export function addTag(name: string, color?: string): TagDefinition | undefined {
  const board = getBoard();
  if (!board) return undefined;
  if (!board.tags) board.tags = [];

  const normalized = name.toLowerCase().trim();
  if (board.tags.some(t => t.name === normalized)) return board.tags.find(t => t.name === normalized);

  const tagColor = color ?? TAG_COLORS[board.tags.length % TAG_COLORS.length];
  const tag: TagDefinition = { name: normalized, color: tagColor };
  board.tags.push(tag);
  appState.notifyBoardChanged();
  return tag;
}

export function removeTag(name: string): void {
  const board = getBoard();
  if (!board || !board.tags) return;

  const normalized = name.toLowerCase().trim();
  board.tags = board.tags.filter(t => t.name !== normalized);
  for (const task of board.tasks) {
    if (task.tags) {
      task.tags = task.tags.filter(t => t !== normalized);
    }
  }
  appState.notifyBoardChanged();
}

export function updateTagColor(name: string, color: string): void {
  const board = getBoard();
  if (!board || !board.tags) return;

  const normalized = name.toLowerCase().trim();
  const tag = board.tags.find(t => t.name === normalized);
  if (tag) {
    tag.color = color;
    appState.notifyBoardChanged();
  }
}

export function addTagToTask(taskId: string, tagName: string): void {
  const board = getBoard();
  if (!board) return;
  const task = board.tasks.find(t => t.id === taskId);
  if (!task) return;

  const normalized = tagName.toLowerCase().trim();
  if (!normalized) return;

  // Auto-create the tag in the palette if it doesn't exist
  addTag(normalized);

  if (!task.tags) task.tags = [];
  if (task.tags.includes(normalized)) return;
  task.tags.push(normalized);
  task.updatedAt = Date.now();
  appState.notifyBoardChanged();
}

export function removeTagFromTask(taskId: string, tagName: string): void {
  const board = getBoard();
  if (!board) return;
  const task = board.tasks.find(t => t.id === taskId);
  if (!task || !task.tags) return;

  const normalized = tagName.toLowerCase().trim();
  task.tags = task.tags.filter(t => t !== normalized);
  task.updatedAt = Date.now();
  appState.notifyBoardChanged();
}

export function getTagColor(tagName: string): string {
  const board = getBoard();
  const tag = board?.tags?.find(t => t.name === tagName);
  return tag?.color ?? 'gray';
}

export function getTagCount(tagName: string): number {
  const board = getBoard();
  if (!board) return 0;
  return board.tasks.filter(t => t.tags?.includes(tagName)).length;
}


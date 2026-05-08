import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.stubGlobal('window', {
  vibeyard: {
    store: { load: vi.fn(), save: vi.fn() },
    board: { getVerdictConfig: vi.fn().mockResolvedValue({ scriptPath: '/test/verdict_writer.py', statusDir: '/test/status', sessionIdVar: 'CLAUDE_IDE_SESSION_ID' }) },
  },
});

let uuidCounter = 0;
vi.stubGlobal('crypto', {
  randomUUID: () => `uuid-${++uuidCounter}`,
});

vi.mock('./session-cost.js', () => ({
  getCost: vi.fn().mockReturnValue(null),
  restoreCost: vi.fn(),
}));

vi.mock('./session-context.js', () => ({
  restoreContext: vi.fn(),
}));

vi.mock('./provider-availability.js', () => ({
  getProviderCapabilities: vi.fn(),
}));

vi.mock('./board-verdict.js', () => ({
  getVerdict: vi.fn(),
  clearVerdict: vi.fn(),
}));

import { appState, _resetForTesting } from './state';
import { addTask, updateTask, getBoard, getColumnByBehavior, getTaskBySessionId } from './board-state';
import { initBoardSessionSync } from './board-session-sync';
import { _resetForTesting as resetActivity, setHookStatus, initSession } from './session-activity';
import { getVerdict, clearVerdict } from './board-verdict.js';

beforeEach(() => {
  vi.clearAllMocks();
  uuidCounter = 0;
  _resetForTesting();
  resetActivity();

  const project = appState.addProject('Test', '/test');
  project.board = {
    columns: [
      { id: 'col-backlog', title: 'Backlog', order: 0, behavior: 'inbox' as const },
      { id: 'col-ready', title: 'Ready', order: 1, behavior: 'none' as const },
      { id: 'col-running', title: 'Running', order: 2, behavior: 'active' as const },
      { id: 'col-lead-coder', title: 'Lead Coder', order: 3, behavior: 'active' as const, agentProviderId: 'claude-lead-coder' as any },
      { id: 'col-coder', title: 'Coder', order: 4, behavior: 'active' as const, agentProviderId: 'claude-coder' as any },
      { id: 'col-reviewer', title: 'Reviewer', order: 5, behavior: 'none' as const, agentProviderId: 'claude-reviewer' as any, rejectColumnId: 'col-ready', maxRetries: 2 },
      { id: 'col-qa', title: 'QA', order: 6, behavior: 'none' as const, agentProviderId: 'claude-qa' as any },
      { id: 'col-done', title: 'Done', order: 7, behavior: 'terminal' as const },
    ],
    tasks: [],
  };

  // Re-register listeners each time since _resetForTesting clears them
  initBoardSessionSync();
});

describe('board-session-sync', () => {
  it('moves task to Done when session status becomes completed', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-running' })!;
    const sessionId = 'sess-1';
    updateTask(task.id, { sessionId });
    initSession(sessionId);

    // Simulate status change to completed
    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-done');
  });

  it('moves task to Done when session is removed', () => {
    const project = appState.activeProject!;
    const session = appState.addSession(project.id, 'Test Session')!;
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-running' })!;
    updateTask(task.id, { sessionId: session.id });

    appState.removeSession(project.id, session.id);

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-done');
  });

  it('clears sessionId when session is removed', () => {
    const project = appState.activeProject!;
    const session = appState.addSession(project.id, 'Test Session')!;
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-running' })!;
    updateTask(task.id, { sessionId: session.id });

    appState.removeSession(project.id, session.id);

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.sessionId).toBeUndefined();
  });

  it('does not create duplicate moves for already-done tasks', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-done' })!;
    const sessionId = 'sess-1';
    updateTask(task.id, { sessionId });
    initSession(sessionId);

    setHookStatus(sessionId, 'completed');

    // Task should still be in done with order 0 (no duplicate move)
    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-done');
  });

  it('persists cliSessionId on task when session gets one', () => {
    const project = appState.activeProject!;
    const session = appState.addSession(project.id, 'Test Session')!;
    const task = addTask({ title: 'T', prompt: 'p' })!;
    updateTask(task.id, { sessionId: session.id });

    // Simulate CLI session ID assignment
    appState.updateSessionCliId(project.id, session.id, 'cli-abc');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.cliSessionId).toBe('cli-abc');
  });

  it('rejects task back to rejectColumnId on FAIL verdict', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-reviewer' })!;
    const sessionId = 'sess-review-1';
    updateTask(task.id, { sessionId });
    initSession(sessionId);
    (getVerdict as ReturnType<typeof vi.fn>).mockReturnValue({ verdict: 'FAIL', reason: 'Tests failed' });

    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-ready');
    expect(updated!.retryCount).toBe(1);
    expect(updated!.rejectionReason).toBe('Tests failed');
    expect(updated!.sessionId).toBeUndefined();
    expect(clearVerdict).toHaveBeenCalledWith(sessionId);
  });

  it('advances to Done on PASS verdict', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-reviewer' })!;
    const sessionId = 'sess-review-2';
    updateTask(task.id, { sessionId });
    initSession(sessionId);
    (getVerdict as ReturnType<typeof vi.fn>).mockReturnValue({ verdict: 'PASS' });

    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-done');
    expect(clearVerdict).toHaveBeenCalledWith(sessionId);
  });

  it('moves to inbox when max retries exceeded', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-reviewer' })!;
    updateTask(task.id, { retryCount: 2 });
    const sessionId = 'sess-review-3';
    updateTask(task.id, { sessionId });
    initSession(sessionId);
    (getVerdict as ReturnType<typeof vi.fn>).mockReturnValue({ verdict: 'FAIL', reason: 'Still broken' });

    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-backlog');
    expect(updated!.retryCount).toBe(3);
    expect(updated!.rejectionReason).toContain('Max retries exceeded (2)');
    expect(updated!.rejectionReason).toContain('Still broken');
  });

  it('falls through to normal advance with no verdict', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-reviewer' })!;
    const sessionId = 'sess-review-4';
    updateTask(task.id, { sessionId });
    initSession(sessionId);
    (getVerdict as ReturnType<typeof vi.fn>).mockReturnValue(undefined);

    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-done');
  });

  it('rejects from Reviewer to Lead Coder when complexity is complex', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-reviewer', complexity: 'complex' })!;
    const sessionId = 'sess-review-5';
    updateTask(task.id, { sessionId });
    initSession(sessionId);
    (getVerdict as ReturnType<typeof vi.fn>).mockReturnValue({ verdict: 'FAIL', reason: 'Needs rework' });

    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-lead-coder');
    expect(updated!.retryCount).toBe(1);
    expect(updated!.rejectionReason).toBe('Needs rework');
  });

  it('rejects from Reviewer to Coder when complexity is routine', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-reviewer', complexity: 'routine' })!;
    const sessionId = 'sess-review-6';
    updateTask(task.id, { sessionId });
    initSession(sessionId);
    (getVerdict as ReturnType<typeof vi.fn>).mockReturnValue({ verdict: 'FAIL', reason: 'Typo' });

    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-coder');
    expect(updated!.retryCount).toBe(1);
  });

  it('rejects from Reviewer to implementationLane when set', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-reviewer', complexity: 'routine', implementationLane: 'lead-coder' })!;
    const sessionId = 'sess-review-7';
    updateTask(task.id, { sessionId });
    initSession(sessionId);
    (getVerdict as ReturnType<typeof vi.fn>).mockReturnValue({ verdict: 'FAIL', reason: 'Architecture issue' });

    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-lead-coder');
  });

  it('rejects from QA to correct lane by complexity', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-qa', complexity: 'complex' })!;
    const sessionId = 'sess-qa-1';
    updateTask(task.id, { sessionId });
    initSession(sessionId);
    (getVerdict as ReturnType<typeof vi.fn>).mockReturnValue({ verdict: 'FAIL', reason: 'Regression' });

    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-lead-coder');
    expect(updated!.retryCount).toBe(1);
  });

  it('falls back to legacy rejectColumnId when no complexity metadata', () => {
    const task = addTask({ title: 'T', prompt: 'p', columnId: 'col-reviewer' })!;
    const sessionId = 'sess-review-8';
    updateTask(task.id, { sessionId });
    initSession(sessionId);
    (getVerdict as ReturnType<typeof vi.fn>).mockReturnValue({ verdict: 'FAIL', reason: 'Legacy' });

    setHookStatus(sessionId, 'completed');

    const updated = getBoard()!.tasks.find(t => t.id === task.id);
    expect(updated!.columnId).toBe('col-ready');
    expect(updated!.retryCount).toBe(1);
  });
});



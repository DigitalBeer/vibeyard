import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { BrowserWindow } from 'electron';
import type { ProviderId } from '../shared/types';

export interface BacklogTaskInput {
  title: string;
  prompt?: string;
  notes?: string;
  tags?: string[];
  providerId?: ProviderId;
  planMode?: boolean;
  targetColumn?: string;
  complexity?: 'routine' | 'complex';
  implementationLane?: 'coder' | 'lead-coder';
}

const INBOX_DIR = path.join(os.homedir(), '.vibeyard', 'inbox');
const DEBOUNCE_MS = 200;

let currentWin: BrowserWindow | null = null;
let watcher: fs.FSWatcher | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

function processInboxDir(): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(INBOX_DIR);
  } catch {
    return;
  }

  const jsonFiles = entries.filter(
    (f) => f.endsWith('.json') && !f.endsWith('.imported.json') && !f.endsWith('.example.json')
  );

  for (const fileName of jsonFiles) {
    const filePath = path.join(INBOX_DIR, fileName);
    let tasks: BacklogTaskInput[];

    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        console.warn(`backlog-watcher: ${fileName} is not a JSON array — skipping`);
        continue;
      }
      tasks = (parsed as unknown[]).filter(
        (item): item is BacklogTaskInput =>
          typeof item === 'object' &&
          item !== null &&
          typeof (item as Record<string, unknown>).title === 'string' &&
          (item as Record<string, unknown>).title !== ''
      );
      if (tasks.length === 0) {
        console.warn(`backlog-watcher: ${fileName} has no valid task entries — skipping`);
        continue;
      }
    } catch (err) {
      console.warn(`backlog-watcher: failed to parse ${fileName}:`, err);
      continue;
    }

    // Rename before notifying so a second scan doesn't re-process.
    // Use a timestamp suffix to avoid collisions when the same base name is dropped multiple times.
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', 'T').slice(0, 19);
    const importedName = fileName.replace(/\.json$/, `.${ts}.imported.json`);
    const importedPath = path.join(INBOX_DIR, importedName);
    try {
      fs.renameSync(filePath, importedPath);
    } catch (err) {
      console.warn(`backlog-watcher: failed to rename ${fileName}:`, err);
      continue;
    }

    if (currentWin && !currentWin.isDestroyed()) {
      currentWin.webContents.send('backlog:imported', { tasks, fileName });
    }
  }
}

function scheduleProcess(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    processInboxDir();
  }, DEBOUNCE_MS);
}

export function startBacklogWatcher(win: BrowserWindow): void {
  currentWin = win;

  // Ensure the inbox directory exists
  try {
    fs.mkdirSync(INBOX_DIR, { recursive: true });
  } catch {
    // ignore
  }

  // Process any files already present at startup
  processInboxDir();

  // Watch for new files dropped in
  if (watcher) {
    watcher.close();
    watcher = null;
  }

  try {
    watcher = fs.watch(INBOX_DIR, (_event, filename) => {
      if (!filename || !filename.endsWith('.json') || filename.endsWith('.imported.json') || filename.endsWith('.example.json')) return;
      scheduleProcess();
    });
    watcher.on('error', (err) => {
      console.warn('backlog-watcher: fs.watch error:', err);
    });
  } catch (err) {
    console.warn('backlog-watcher: could not watch inbox dir:', err);
  }
}

export function stopBacklogWatcher(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (watcher) {
    watcher.close();
    watcher = null;
  }
  currentWin = null;
}

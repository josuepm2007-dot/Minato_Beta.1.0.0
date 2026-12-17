import type { SyncStatusSnapshot } from '../types';

export interface QueuedSyncOperation {
  key: string;
  label: string;
  enqueuedAt: string;
  payload: Record<string, unknown>;
}

type SyncListener = (snapshot: SyncStatusSnapshot) => void;
type QueueExecutor = (op: QueuedSyncOperation) => Promise<void>;

const MIN_AUTO_SAVE_DELAY_MS = 1000;

export class PersistenceSyncManager {
  private ownerUid = 'local';
  private snapshot: SyncStatusSnapshot = {
    status: typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'saved',
    lastSyncedAt: null,
    pendingCount: 0,
    lastError: null,
    conflictDetected: false,
  };
  private listeners = new Set<SyncListener>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingTasks = new Map<string, () => Promise<void>>();
  private queue: QueuedSyncOperation[] = [];
  private executor: QueueExecutor | null = null;
  private inflightCount = 0;
  private onlineBound = false;

  constructor() {
    if (typeof window !== 'undefined' && !this.onlineBound) {
      this.onlineBound = true;
      window.addEventListener('online', () => {
        void this.flushOfflineQueue();
      });
      window.addEventListener('offline', () => {
        this.updateSnapshot({
          status: 'offline',
          lastError: 'Sin conexión a internet. Los cambios pendientes se sincronizarán al reconectar.',
        });
      });
    }
  }

  private storageKey(): string {
    return `minato_beta_sync_queue_${this.ownerUid}`;
  }

  setOwnerUid(uid: string): void {
    const clean = uid?.trim() || 'local';
    if (clean === this.ownerUid) return;
    this.clearTimers();
    this.ownerUid = clean;
    this.queue = this.loadQueueFromStorage();
    this.updateSnapshot({
      pendingCount: this.queue.length + this.pendingTasks.size,
      status:
        typeof navigator !== 'undefined' && !navigator.onLine
          ? 'offline'
          : this.queue.length > 0
            ? 'pending'
            : 'saved',
      lastError: null,
      conflictDetected: false,
    });
  }

  setQueueExecutor(executor: QueueExecutor | null): void {
    this.executor = executor;
    if (executor && this.queue.length > 0 && (typeof navigator === 'undefined' || navigator.onLine)) {
      void this.flushOfflineQueue();
    }
  }

  subscribe(listener: SyncListener): () => void {
    this.listeners.add(listener);
    listener({ ...this.snapshot });
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): SyncStatusSnapshot {
    return { ...this.snapshot };
  }

  private updateSnapshot(patch: Partial<SyncStatusSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    const copy = { ...this.snapshot };
    for (const listener of this.listeners) {
      listener(copy);
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pendingTasks.clear();
  }

  private loadQueueFromStorage(): QueuedSyncOperation[] {
    if (typeof localStorage === 'undefined') return [];
    try {
      const raw = localStorage.getItem(this.storageKey());
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as QueuedSyncOperation[]) : [];
    } catch {
      return [];
    }
  }

  private persistQueueToStorage(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      if (this.queue.length === 0) {
        localStorage.removeItem(this.storageKey());
      } else {
        localStorage.setItem(this.storageKey(), JSON.stringify(this.queue.slice(0, 50)));
      }
    } catch {
      // ignore storage quota errors
    }
  }

  enqueueOfflineOperation(op: Omit<QueuedSyncOperation, 'enqueuedAt'>): void {
    const idx = this.queue.findIndex((q) => q.key === op.key);
    const record: QueuedSyncOperation = {
      ...op,
      enqueuedAt: new Date().toISOString(),
    };
    if (idx >= 0) {
      this.queue[idx] = record;
    } else {
      this.queue.push(record);
    }
    this.persistQueueToStorage();
    const offline = typeof navigator !== 'undefined' && !navigator.onLine;
    this.updateSnapshot({
      status: offline ? 'offline' : 'pending',
      pendingCount: this.queue.length + this.pendingTasks.size,
    });
  }

  scheduleSave(
    key: string,
    task: () => Promise<void>,
    delayMs = 1200,
    offlineFallback?: Omit<QueuedSyncOperation, 'enqueuedAt'>
  ): void {
    const safeDelay = Math.max(MIN_AUTO_SAVE_DELAY_MS, delayMs);
    const prevTimer = this.timers.get(key);
    if (prevTimer) clearTimeout(prevTimer);

    this.pendingTasks.set(key, task);
    const offline = typeof navigator !== 'undefined' && !navigator.onLine;
    if (offline) {
      if (offlineFallback) {
        this.enqueueOfflineOperation(offlineFallback);
      } else {
        this.updateSnapshot({
          status: 'offline',
          pendingCount: this.queue.length + this.pendingTasks.size,
        });
      }
      return;
    }

    this.updateSnapshot({
      status: 'pending',
      pendingCount: this.queue.length + this.pendingTasks.size,
      lastError: null,
    });

    const timer = setTimeout(() => {
      this.timers.delete(key);
      this.pendingTasks.delete(key);
      void this.runConfirmedSave(key, task, offlineFallback);
    }, safeDelay);
    this.timers.set(key, timer);
  }

  async runConfirmedSave(
    _key: string,
    task: () => Promise<void>,
    offlineFallback?: Omit<QueuedSyncOperation, 'enqueuedAt'>
  ): Promise<boolean> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      if (offlineFallback) {
        this.enqueueOfflineOperation(offlineFallback);
      }
      this.updateSnapshot({
        status: 'offline',
        pendingCount: this.queue.length + this.pendingTasks.size,
      });
      return false;
    }

    this.inflightCount += 1;
    this.updateSnapshot({
      status: 'saving',
      lastError: null,
    });

    try {
      await task();
      this.inflightCount = Math.max(0, this.inflightCount - 1);
      const remaining = this.queue.length + this.pendingTasks.size + this.inflightCount;
      this.updateSnapshot({
        status: remaining > 0 ? 'pending' : 'saved',
        lastSyncedAt: new Date().toISOString(),
        pendingCount: this.queue.length + this.pendingTasks.size,
        lastError: null,
      });
      return true;
    } catch (err: unknown) {
      this.inflightCount = Math.max(0, this.inflightCount - 1);
      const msg = err instanceof Error ? err.message : String(err);
      const isConflict =
        /conflict|precondition|version mismatch|already exists/i.test(msg);
      const offlineNow = typeof navigator !== 'undefined' && !navigator.onLine;
      if (offlineNow && offlineFallback) {
        this.enqueueOfflineOperation(offlineFallback);
      }
      this.updateSnapshot({
        status: offlineNow ? 'offline' : 'error',
        lastError: msg,
        conflictDetected: isConflict,
        pendingCount: this.queue.length + this.pendingTasks.size,
      });
      return false;
    }
  }

  async flushOfflineQueue(): Promise<void> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.updateSnapshot({
        status: 'offline',
        pendingCount: this.queue.length + this.pendingTasks.size,
      });
      return;
    }

    // Flush scheduled in-memory tasks first
    const dueEntries = Array.from(this.pendingTasks.entries());
    for (const [key, task] of dueEntries) {
      const t = this.timers.get(key);
      if (t) clearTimeout(t);
      this.timers.delete(key);
      this.pendingTasks.delete(key);
      await this.runConfirmedSave(key, task);
    }

    if (!this.executor || this.queue.length === 0) {
      if (this.queue.length === 0 && this.inflightCount === 0 && this.snapshot.status !== 'error') {
        this.updateSnapshot({ status: 'saved', pendingCount: 0 });
      }
      return;
    }

    this.updateSnapshot({ status: 'saving', lastError: null });
    const remaining: QueuedSyncOperation[] = [];
    for (const op of this.queue) {
      try {
        await this.executor(op);
      } catch (err: unknown) {
        remaining.push(op);
        this.updateSnapshot({
          status: 'error',
          lastError: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.queue = remaining;
    this.persistQueueToStorage();
    this.updateSnapshot({
      status:
        remaining.length === 0
          ? 'saved'
          : typeof navigator !== 'undefined' && !navigator.onLine
            ? 'offline'
            : 'error',
      lastSyncedAt: remaining.length === 0 ? new Date().toISOString() : this.snapshot.lastSyncedAt,
      pendingCount: remaining.length + this.pendingTasks.size,
    });
  }
}

export const persistenceSyncManager = new PersistenceSyncManager();

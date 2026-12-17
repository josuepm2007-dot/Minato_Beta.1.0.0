import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import JSZip from 'jszip';
import type {
  BackupRecord,
  FileChangeAttribution,
  LiveStudioActivityEvent,
  OperationRecord,
  ProjectActivitySummary,
  ProjectRecord,
  ProjectStatus,
  ProjectType,
  ProjectVersionSnapshot,
  WorkspaceFileEntry,
  WorkspaceProject,
  WorkspaceSearchMatch,
} from './types.ts';

function resolveDataRoot(): string {
  const envDir = process.env.MINATO_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  const home = os.homedir();
  if (home && home !== '/' && fs.existsSync(home)) {
    const candidate = path.join(home, '.minato');
    try {
      fs.mkdirSync(candidate, { recursive: true });
      return candidate;
    } catch {
      // Fallback to /tmp if home directory is read-only
    }
  }
  return '/tmp';
}

const DATA_ROOT = resolveDataRoot();
export const IS_EPHEMERAL_TMP_STORAGE = DATA_ROOT === '/tmp';
export const SANDBOX_ROOT = path.resolve(DATA_ROOT, 'minato-workspaces');
export const BACKUPS_ROOT = path.resolve(DATA_ROOT, 'minato-backups');
export const VERSIONS_ROOT = path.resolve(DATA_ROOT, 'minato-versions');
const WORKSPACE_STATE_FILE = path.resolve(DATA_ROOT, 'workspace-state.json');
const SHOULD_PERSIST_WORKSPACE_STATE =
  process.env.NODE_ENV !== 'test' && !process.env.VITEST;

interface BackupManifest {
  id: string;
  relative_path: string;
  timestamp: string;
  size: number;
  sha256: string;
  project_path: string;
}

interface OwnerWorkspaceState {
  ownerUid: string;
  userSandboxRoot: string;
  stateFile: string;
  activePath: string;
  projects: ProjectRecord[];
  operations: OperationRecord[];
  fileAttributions: Map<string, FileChangeAttribution>;
  activityLog: LiveStudioActivityEvent[];
}

function normalizeOwnerUid(ownerUid?: string): string {
  const clean = ownerUid?.trim();
  return clean && clean !== 'local' ? clean : 'local';
}

function safeOwnerSlug(ownerUid: string): string {
  if (ownerUid === 'local') return 'local';
  const digest = crypto.createHash('sha256').update(ownerUid).digest('hex').slice(0, 12);
  const prefix = ownerUid.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 18) || 'user';
  return `u-${prefix}-${digest}`;
}

function computeFileSha256(filePath: string): string {
  const bytes = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function computeBufferSha256(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writeBackupManifest(backupPath: string, manifest: BackupManifest): void {
  const manifestPath = `${backupPath}.manifest.json`;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
}

function stableProjectId(ownerUid: string, resolvedPath: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${ownerUid}::${resolvedPath}`)
    .digest('hex')
    .slice(0, 16);
  return `proj-${hash}`;
}

export const IGNORED_DIRS = new Set([
  '.git',
  '.venv',
  '__pycache__',
  'node_modules',
  'dist',
  'build',
  '.pytest_cache',
  '.mypy_cache',
]);

function buildForbiddenSystemPaths(): string[] {
  const base = [
    '/',
    '/bin',
    '/boot',
    '/dev',
    '/etc',
    '/lib',
    '/lib64',
    '/proc',
    '/root',
    '/run',
    '/sbin',
    '/sys',
    '/usr',
    '/var',
  ];
  const home = os.homedir();
  if (home && home !== '/') {
    base.push(
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(home, '.gnupg'),
      path.join(home, '.config'),
      path.join(home, '.kube'),
      path.join(home, '.docker')
    );
  }
  return Array.from(new Set(base.map((p) => path.resolve(p))));
}

export const FORBIDDEN_SYSTEM_PATHS: string[] = buildForbiddenSystemPaths();

export function isForbiddenSystemPath(resolvedPath: string): boolean {
  const normalized = path.resolve(resolvedPath);
  if (normalized.startsWith(`${SANDBOX_ROOT}${path.sep}`)) {
    return false;
  }
  return FORBIDDEN_SYSTEM_PATHS.some((forbidden) => {
    if (forbidden === '/') {
      return normalized === '/';
    }
    return normalized === forbidden || normalized.startsWith(`${forbidden}${path.sep}`);
  });
}

export const SENSITIVE_FILENAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  'providers.json',
  'secrets.json',
  'credentials.json',
  'id_rsa',
  'id_ed25519',
]);

export const SENSITIVE_SUFFIXES = ['.pem', '.key'];

export function isSensitiveFilename(filename: string): boolean {
  const lower = filename.toLowerCase();
  return (
    SENSITIVE_FILENAMES.has(filename) ||
    lower.startsWith('.env.') ||
    SENSITIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix))
  );
}

function formatTimestamp(): string {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const micro = String(now.getMilliseconds() * 1000).padStart(6, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}_${micro}`;
}

export interface WorkspaceActor {
  agentId?: string;
  agentName?: string;
  summary?: string;
}

export class WorkspaceManager {
  private ownerStates = new Map<string, OwnerWorkspaceState>();
  private backupIndex = new Map<string, BackupRecord>();
  private events = new EventEmitter();

  constructor() {
    fs.mkdirSync(SANDBOX_ROOT, { recursive: true });
    fs.mkdirSync(BACKUPS_ROOT, { recursive: true });
    fs.mkdirSync(VERSIONS_ROOT, { recursive: true });
    if (IS_EPHEMERAL_TMP_STORAGE && process.env.NODE_ENV !== 'test') {
      console.warn(
        '[Minato Workspace] ADVERTENCIA: El directorio de datos usa almacenamiento efímero en /tmp. Configura MINATO_DATA_DIR para persistencia durable entre reinicios.'
      );
    }
    this.getOrCreateOwnerState('local');
  }

  private getOrCreateOwnerState(ownerUid?: string): OwnerWorkspaceState {
    const uid = normalizeOwnerUid(ownerUid);
    const existing = this.ownerStates.get(uid);
    if (existing) return existing;

    const isLocal = uid === 'local';
    const slug = safeOwnerSlug(uid);
    const userSandboxRoot = isLocal
      ? SANDBOX_ROOT
      : path.resolve(SANDBOX_ROOT, slug);
    fs.mkdirSync(userSandboxRoot, { recursive: true });

    const stateFile = isLocal
      ? WORKSPACE_STATE_FILE
      : path.resolve(DATA_ROOT, `workspace-state-${slug}.json`);

    const state: OwnerWorkspaceState = {
      ownerUid: uid,
      userSandboxRoot,
      stateFile,
      activePath: '',
      projects: [],
      operations: [],
      fileAttributions: new Map<string, FileChangeAttribution>(),
      activityLog: [],
    };
    this.ownerStates.set(uid, state);
    this.seedDefaultWorkspaceForState(state);
    this.discoverSandboxProjectsForState(state);
    this.restorePersistedStateForState(state);
    return state;
  }

  getSandboxRoot(ownerUid?: string): string {
    return this.getOrCreateOwnerState(ownerUid).userSandboxRoot;
  }

  private toProjectRecord(
    state: OwnerWorkspaceState,
    raw: Partial<ProjectRecord> & { path: string; name?: string }
  ): ProjectRecord {
    const resolved = path.resolve(raw.path);
    const now = new Date().toISOString();
    return {
      projectId: raw.projectId || stableProjectId(state.ownerUid, resolved),
      ownerUid: state.ownerUid,
      name: raw.name?.trim() || path.basename(resolved) || resolved,
      path: resolved,
      description: raw.description || '',
      goal: raw.goal || '',
      projectType: raw.projectType || 'web',
      techStack: Array.isArray(raw.techStack) ? raw.techStack : [],
      customInstructions: raw.customInstructions || '',
      status: raw.status || 'Nuevo',
      archived: Boolean(raw.archived),
      deletedAt: raw.deletedAt ?? null,
      createdAt: raw.createdAt || now,
      updatedAt: raw.updatedAt || now,
      lastSavedAt: raw.lastSavedAt || now,
      lastActivityAt: raw.lastActivityAt || now,
      lastAgentAction: raw.lastAgentAction,
      lastError: raw.lastError,
      versionCount: typeof raw.versionCount === 'number' ? raw.versionCount : 0,
      errorCount: typeof raw.errorCount === 'number' ? raw.errorCount : 0,
    };
  }

  private saveWorkspaceState(state: OwnerWorkspaceState): void {
    if (!SHOULD_PERSIST_WORKSPACE_STATE) return;
    try {
      fs.mkdirSync(path.dirname(state.stateFile), { recursive: true });
      fs.writeFileSync(
        state.stateFile,
        JSON.stringify(
          {
            activePath: state.activePath,
            projects: state.projects.map((p) => p.path),
            projectRecords: state.projects,
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch {
      // non-blocking state persistence
    }
  }

  private discoverSandboxProjectsForState(state: OwnerWorkspaceState): void {
    try {
      const entries = fs.readdirSync(state.userSandboxRoot, { withFileTypes: true });
      const dirs = entries
        .filter((e) => {
          if (!e.isDirectory() || e.name.startsWith('.')) return false;
          // For local root, skip per-user sandbox directories (u-...)
          if (state.ownerUid === 'local' && e.name.startsWith('u-')) return false;
          return true;
        })
        .map((e) => {
          const full = path.join(state.userSandboxRoot, e.name);
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(full).mtimeMs;
          } catch {
            // ignore
          }
          return { name: e.name, path: full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const dir of dirs) {
        if (!state.projects.some((p) => p.path === dir.path)) {
          state.projects.push(
            this.toProjectRecord(state, { name: dir.name, path: dir.path })
          );
        }
      }
      state.projects = state.projects.slice(0, 60);
    } catch {
      // ignore discovery failures
    }
  }

  private restorePersistedStateForState(state: OwnerWorkspaceState): void {
    if (!SHOULD_PERSIST_WORKSPACE_STATE) return;
    try {
      if (!fs.existsSync(state.stateFile)) return;
      const raw = JSON.parse(
        fs.readFileSync(state.stateFile, 'utf-8')
      ) as {
        activePath?: string;
        projects?: string[];
        projectRecords?: ProjectRecord[];
      };

      if (Array.isArray(raw.projectRecords)) {
        for (const rec of raw.projectRecords) {
          if (!rec || typeof rec.path !== 'string' || !rec.path.trim()) continue;
          try {
            const validated = this.validateProjectDir(rec.path);
            const existingIdx = state.projects.findIndex((p) => p.path === validated);
            const normalized = this.toProjectRecord(state, { ...rec, path: validated });
            if (existingIdx >= 0) {
              state.projects[existingIdx] = normalized;
            } else {
              state.projects.push(normalized);
            }
          } catch {
            // ignore missing/invalid persisted paths
          }
        }
      } else if (Array.isArray(raw.projects)) {
        for (const p of raw.projects) {
          if (typeof p !== 'string' || !p.trim()) continue;
          try {
            const validated = this.validateProjectDir(p);
            if (!state.projects.some((item) => item.path === validated)) {
              state.projects.push(
                this.toProjectRecord(state, {
                  name: path.basename(validated) || validated,
                  path: validated,
                })
              );
            }
          } catch {
            // ignore missing/invalid persisted paths
          }
        }
      }
      state.projects = state.projects.slice(0, 60);

      if (typeof raw.activePath === 'string' && raw.activePath.trim()) {
        try {
          const validatedActive = this.validateProjectDir(raw.activePath);
          const existing = state.projects.find((p) => p.path === validatedActive);
          if (existing && !existing.deletedAt) {
            state.projects = [
              existing,
              ...state.projects.filter((p) => p.path !== validatedActive),
            ].slice(0, 60);
            state.activePath = validatedActive;
          } else if (!existing) {
            const created = this.toProjectRecord(state, {
              name: path.basename(validatedActive) || validatedActive,
              path: validatedActive,
            });
            state.projects = [created, ...state.projects].slice(0, 60);
            state.activePath = validatedActive;
          }
        } catch {
          // keep default activePath
        }
      }
    } catch {
      // ignore malformed state file
    }
  }

  subscribeActivity(
    listener: (ev: LiveStudioActivityEvent) => void,
    ownerUid?: string
  ): () => void {
    const channel = ownerUid ? `activity:${normalizeOwnerUid(ownerUid)}` : 'activity';
    this.events.on(channel, listener);
    return () => {
      this.events.off(channel, listener);
    };
  }

  emitActivity(
    ev: Omit<LiveStudioActivityEvent, 'id' | 'timestamp'>,
    ownerUid = 'local'
  ): LiveStudioActivityEvent {
    const state = this.getOrCreateOwnerState(ownerUid);
    const full: LiveStudioActivityEvent = {
      ...ev,
      id: `act-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
    };
    state.activityLog.unshift(full);
    if (state.activityLog.length > 150) {
      state.activityLog.length = 150;
    }
    if (state.activePath) {
      const rec = state.projects.find((p) => p.path === state.activePath);
      if (rec) {
        rec.lastActivityAt = full.timestamp;
        if (ev.agentName) {
          rec.lastAgentAction = `${ev.agentName}: ${ev.message}`.slice(0, 180);
        }
        if (ev.status === 'error') {
          rec.errorCount = (rec.errorCount || 0) + 1;
          rec.lastError = ev.message;
          rec.status = 'Con errores';
        }
        rec.updatedAt = full.timestamp;
        this.saveWorkspaceState(state);
      }
    }
    this.events.emit(`activity:${state.ownerUid}`, full);
    this.events.emit('activity', full);
    return full;
  }

  listActivity(limit = 80, ownerUid = 'local'): LiveStudioActivityEvent[] {
    return this.getOrCreateOwnerState(ownerUid).activityLog.slice(0, limit);
  }

  private setFileAttribution(
    state: OwnerWorkspaceState,
    root: string,
    relPath: string,
    status: FileChangeAttribution['status'],
    actor?: WorkspaceActor,
    defaultSummary = ''
  ): void {
    const cleanRel = relPath.split(/[\\/]+/).join('/');
    const key = `${root}::${cleanRel}`;
    state.fileAttributions.set(key, {
      path: cleanRel,
      status,
      agentId: actor?.agentId || 'user',
      agentName: actor?.agentName || 'Usuario',
      timestamp: new Date().toISOString(),
      summary: actor?.summary || defaultSummary,
    });
  }

  listAttributions(workspacePath?: string, ownerUid = 'local'): FileChangeAttribution[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = workspacePath
      ? this.assertPathAllowedForOwner(state, workspacePath)
      : state.activePath;
    if (!root) return [];
    const prefix = `${root}::`;
    const items: FileChangeAttribution[] = [];
    for (const [key, val] of state.fileAttributions.entries()) {
      if (key.startsWith(prefix)) {
        items.push(val);
      }
    }
    return items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  private seedDefaultWorkspaceForState(state: OwnerWorkspaceState) {
    const demoDir = path.join(state.userSandboxRoot, 'minato-demo-api');
    const srcDir = path.join(demoDir, 'src');
    const testsDir = path.join(demoDir, 'tests');

    if (!fs.existsSync(demoDir)) {
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(testsDir, { recursive: true });

      fs.writeFileSync(
        path.join(demoDir, 'README.md'),
        `# Minato Demo Project\n\nProyecto de demostración dentro del sandbox de MINATO Beta.\nPuedes editar archivos, generar diffs, ejecutar pruebas y probar el Coding Agent.\n`,
        'utf-8'
      );

      fs.writeFileSync(
        path.join(srcDir, 'calculator.py'),
        `def add(a: float, b: float) -> float:\n    return a + b\n\n\ndef subtract(a: float, b: float) -> float:\n    return a - b\n\n\ndef divide(a: float, b: float) -> float:\n    if b == 0:\n        raise ValueError("Cannot divide by zero")\n    return a / b\n`,
        'utf-8'
      );

      fs.writeFileSync(
        path.join(testsDir, 'test_calculator.py'),
        `import unittest\nfrom src.calculator import add, subtract, divide\n\n\nclass TestCalculator(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\n    def test_subtract(self):\n        self.assertEqual(subtract(10, 4), 6)\n\n    def test_divide(self):\n        self.assertEqual(divide(8, 2), 4)\n        with self.assertRaises(ValueError):\n            divide(5, 0)\n\n\nif __name__ == "__main__":\n    unittest.main()\n`,
        'utf-8'
      );
    }

    const resolvedDemo = this.validateProjectDir(demoDir);
    if (!state.projects.some((p) => p.path === resolvedDemo)) {
      state.projects.push(
        this.toProjectRecord(state, {
          name: path.basename(resolvedDemo) || 'minato-demo-api',
          path: resolvedDemo,
          description: 'Proyecto Python inicial con pruebas unitarias listas para ejecutar.',
          goal: 'Demo interactiva y sandbox seguro de MINATO Beta.',
          projectType: 'backend',
          techStack: ['Python', 'unittest'],
          status: 'En desarrollo',
        })
      );
    }
    if (!state.activePath) {
      state.activePath = resolvedDemo;
    }
  }

  private getBackupBucket(workspacePath?: string, ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const base = workspacePath || state.activePath;
    return crypto
      .createHash('sha1')
      .update(`${state.ownerUid}::${base}`)
      .digest('hex')
      .slice(0, 12);
  }

  private assertPathAllowedForOwner(
    state: OwnerWorkspaceState,
    folderPath: string
  ): string {
    const canonical = this.validateProjectDir(folderPath);
    if (state.ownerUid === 'local') {
      return canonical;
    }
    const sandboxPrefix = `${state.userSandboxRoot}${path.sep}`;
    if (
      canonical === state.userSandboxRoot ||
      canonical.startsWith(sandboxPrefix)
    ) {
      return canonical;
    }
    if (state.projects.some((p) => p.path === canonical && !p.deletedAt)) {
      return canonical;
    }
    throw new Error(
      'Acceso denegado: la ruta del proyecto no pertenece a tu espacio de trabajo autenticado.'
    );
  }

  recordOperation(
    action: string,
    target = '',
    detail = '',
    status = 'ok',
    project = '',
    ownerUid = 'local'
  ): OperationRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const entry: OperationRecord = {
      timestamp: new Date().toISOString().slice(0, 19),
      action,
      project: project || state.activePath,
      target,
      detail,
      status,
    };
    state.operations.unshift(entry);
    if (state.operations.length > 200) {
      state.operations.length = 200;
    }
    return entry;
  }

  listOperations(limit = 50, ownerUid = 'local'): OperationRecord[] {
    return this.getOrCreateOwnerState(ownerUid).operations.slice(0, limit);
  }

  getActivePath(ownerUid = 'local'): string {
    return this.getOrCreateOwnerState(ownerUid).activePath;
  }

  listProjects(ownerUid = 'local'): WorkspaceProject[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    return state.projects
      .filter((p) => !p.deletedAt && !p.archived)
      .map((p) => ({
        name: p.name,
        path: p.path,
        projectId: p.projectId,
        description: p.description,
        projectType: p.projectType,
        status: p.status,
        archived: p.archived,
        deletedAt: p.deletedAt,
        updatedAt: p.updatedAt,
      }));
  }

  listProjectRecords(
    ownerUid = 'local',
    options?: {
      includeArchived?: boolean;
      includeTrashed?: boolean;
      q?: string;
      status?: ProjectStatus | 'all';
      projectType?: ProjectType | 'all';
    }
  ): ProjectRecord[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    let items = state.projects.map((p) => ({ ...p }));
    if (!options?.includeTrashed) {
      items = items.filter((p) => !p.deletedAt);
    }
    if (!options?.includeArchived) {
      items = items.filter((p) => !p.archived);
    }
    if (options?.status && options.status !== 'all') {
      items = items.filter((p) => p.status === options.status);
    }
    if (options?.projectType && options.projectType !== 'all') {
      items = items.filter((p) => p.projectType === options.projectType);
    }
    if (options?.q?.trim()) {
      const needle = options.q.trim().toLowerCase();
      items = items.filter(
        (p) =>
          p.name.toLowerCase().includes(needle) ||
          p.description.toLowerCase().includes(needle) ||
          p.goal.toLowerCase().includes(needle) ||
          p.techStack.some((t) => t.toLowerCase().includes(needle))
      );
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getProjectRecord(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): ProjectRecord | undefined {
    const state = this.getOrCreateOwnerState(ownerUid);
    const key = String(projectIdOrPath || '').trim();
    if (!key) {
      return state.projects.find((p) => p.path === state.activePath);
    }
    const byId = state.projects.find((p) => p.projectId === key);
    if (byId) return { ...byId };
    try {
      const resolved = path.resolve(key);
      const byPath = state.projects.find((p) => p.path === resolved);
      if (byPath) return { ...byPath };
    } catch {
      // ignore invalid path resolution
    }
    return undefined;
  }

  validateProjectDir(folderPath: string, ownerUid?: string): string {
    const raw = String(folderPath || '').trim();
    if (!raw) {
      throw new Error('La carpeta seleccionada está vacía.');
    }
    if (fs.existsSync(raw) && fs.lstatSync(raw).isSymbolicLink()) {
      throw new Error('No se permiten enlaces simbólicos como proyecto.');
    }
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error('La carpeta seleccionada no existe.');
    }
    const canonical = fs.realpathSync(resolved);
    if (isForbiddenSystemPath(resolved) || isForbiddenSystemPath(canonical)) {
      throw new Error(`Ruta de sistema restringida: ${resolved}`);
    }
    if (ownerUid && ownerUid !== 'local') {
      const state = this.getOrCreateOwnerState(ownerUid);
      const allSandboxesPrefix = `${SANDBOX_ROOT}${path.sep}`;
      const ownPrefix = `${state.userSandboxRoot}${path.sep}`;
      if (
        canonical.startsWith(allSandboxesPrefix) &&
        canonical !== state.userSandboxRoot &&
        !canonical.startsWith(ownPrefix)
      ) {
        throw new Error(
          'Acceso denegado: la ruta del proyecto pertenece al sandbox privado de otro usuario.'
        );
      }
    }
    return canonical;
  }

  authorizeProject(folderPath: string, ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const resolved = this.validateProjectDir(folderPath);
    // Reject cross-user sandbox paths when running under a scoped user UID
    if (state.ownerUid !== 'local') {
      const allSandboxesPrefix = `${SANDBOX_ROOT}${path.sep}`;
      const ownPrefix = `${state.userSandboxRoot}${path.sep}`;
      if (
        resolved.startsWith(allSandboxesPrefix) &&
        resolved !== state.userSandboxRoot &&
        !resolved.startsWith(ownPrefix)
      ) {
        throw new Error(
          'Acceso denegado: no puedes abrir el sandbox privado de otro usuario.'
        );
      }
    }
    const existing = state.projects.find((p) => p.path === resolved);
    const now = new Date().toISOString();
    const record: ProjectRecord = existing
      ? {
          ...existing,
          deletedAt: null,
          updatedAt: now,
          lastActivityAt: now,
        }
      : this.toProjectRecord(state, {
          name: path.basename(resolved) || resolved,
          path: resolved,
        });

    state.projects = [
      record,
      ...state.projects.filter((p) => p.path !== resolved),
    ].slice(0, 60);
    state.activePath = resolved;
    this.saveWorkspaceState(state);
    this.recordOperation(
      'authorize_project',
      resolved,
      'Proyecto autorizado',
      'ok',
      resolved,
      state.ownerUid
    );
    return resolved;
  }

  createSandboxProject(name: string, ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const clean = String(name || '')
      .trim()
      .replace(/[^A-Za-z0-9._-]/g, '-');
    if (!clean || clean === '.' || clean === '..') {
      throw new Error('Nombre de proyecto inválido.');
    }
    const targetDir = path.join(state.userSandboxRoot, clean);
    fs.mkdirSync(targetDir, { recursive: true });
    const readme = path.join(targetDir, 'README.md');
    if (!fs.existsSync(readme)) {
      fs.writeFileSync(
        readme,
        `# ${clean}\n\nProyecto creado en el sandbox de MINATO Beta.\n`,
        'utf-8'
      );
    }
    return this.authorizeProject(targetDir, state.ownerUid);
  }

  createStructuredProject(
    input: {
      name: string;
      description?: string;
      goal?: string;
      projectType?: ProjectType;
      techStack?: string[];
      customInstructions?: string;
      instructions?: string;
      initialFiles?: Array<{ path: string; content: string }>;
    },
    ownerUid = 'local'
  ): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const displayName = String(input.name || '').trim();
    const slug = displayName
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!displayName || !slug) {
      throw new Error('El nombre del proyecto es obligatorio.');
    }

    let candidateDir = path.join(state.userSandboxRoot, slug);
    if (fs.existsSync(candidateDir)) {
      candidateDir = path.join(
        state.userSandboxRoot,
        `${slug}-${crypto.randomUUID().slice(0, 6)}`
      );
    }
    fs.mkdirSync(candidateDir, { recursive: true });

    const starterFiles =
      input.initialFiles && input.initialFiles.length > 0
        ? input.initialFiles
        : [
            {
              path: 'README.md',
              content: `# ${displayName}\n\n${input.description?.trim() || 'Proyecto creado en MINATO Beta.'}\n\n## Objetivo\n${input.goal?.trim() || 'Definir arquitectura y entregar solución verificable.'}\n`,
            },
          ];

    const resolvedDir = this.validateProjectDir(candidateDir);
    const now = new Date().toISOString();
    const projectId = `proj-${crypto.randomUUID().slice(0, 12)}`;
    const resolvedCustomInstructions =
      input.customInstructions?.trim() ?? input.instructions?.trim() ?? '';
    const record: ProjectRecord = {
      projectId,
      ownerUid: state.ownerUid,
      name: displayName,
      path: resolvedDir,
      description: input.description?.trim() || '',
      goal: input.goal?.trim() || '',
      projectType: input.projectType || 'web',
      techStack: Array.isArray(input.techStack)
        ? input.techStack.map((t) => t.trim()).filter(Boolean)
        : [],
      customInstructions: resolvedCustomInstructions,
      status: 'Nuevo',
      archived: false,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      lastSavedAt: now,
      lastActivityAt: now,
      lastAgentAction: 'Proyecto creado',
      versionCount: 0,
      errorCount: 0,
    };

    state.projects = [record, ...state.projects].slice(0, 60);
    state.activePath = resolvedDir;

    for (const f of starterFiles) {
      const target = this.safePath(f.path, resolvedDir, false, state.ownerUid);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, f.content, 'utf-8');
    }

    this.saveWorkspaceState(state);
    this.createProjectVersionSnapshot(
      record.projectId,
      {
        label: 'v1 · Inicial',
        summary: 'Versión inicial del proyecto',
        actorName: 'Sistema',
        trigger: 'initial',
      },
      state.ownerUid
    );
    this.recordOperation(
      'create_project',
      resolvedDir,
      `Proyecto "${displayName}" creado (${projectId})`,
      'ok',
      resolvedDir,
      state.ownerUid
    );
    return { ...state.projects.find((p) => p.projectId === projectId)! };
  }

  updateProjectMetadata(
    projectIdOrPath: string,
    patch: {
      name?: string;
      description?: string;
      goal?: string;
      projectType?: ProjectType;
      techStack?: string[];
      customInstructions?: string;
      instructions?: string;
      status?: ProjectStatus;
      archived?: boolean;
      lastAgentAction?: string;
      lastError?: string;
    },
    ownerUid = 'local'
  ): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!target) {
      throw new Error('Proyecto no encontrado.');
    }
    const idx = state.projects.findIndex((p) => p.projectId === target.projectId);
    const now = new Date().toISOString();
    const nextInstructions = patch.customInstructions ?? patch.instructions;
    const updated: ProjectRecord = {
      ...state.projects[idx],
      ...(patch.name !== undefined && patch.name.trim() ? { name: patch.name.trim() } : {}),
      ...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
      ...(patch.goal !== undefined ? { goal: patch.goal.trim() } : {}),
      ...(patch.projectType !== undefined ? { projectType: patch.projectType } : {}),
      ...(patch.techStack !== undefined
        ? { techStack: patch.techStack.map((t) => t.trim()).filter(Boolean) }
        : {}),
      ...(nextInstructions !== undefined
        ? { customInstructions: nextInstructions.trim() }
        : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.archived !== undefined ? { archived: Boolean(patch.archived) } : {}),
      ...(patch.archived === true ? { status: 'Archivado' } : {}),
      ...(patch.lastAgentAction !== undefined ? { lastAgentAction: patch.lastAgentAction } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      updatedAt: now,
      lastSavedAt: now,
    };
    state.projects[idx] = updated;
    if (updated.archived && state.activePath === updated.path) {
      state.activePath =
        state.projects.find((p) => !p.archived && !p.deletedAt)?.path || '';
    }
    this.saveWorkspaceState(state);
    this.recordOperation(
      'update_project',
      updated.path,
      `Metadatos actualizados (${updated.name})`,
      'ok',
      updated.path,
      state.ownerUid
    );
    return { ...updated };
  }

  duplicateProject(
    projectIdOrPath: string,
    newName?: string,
    ownerUid = 'local'
  ): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const source = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!source) {
      throw new Error('Proyecto origen no encontrado.');
    }
    const copyName = newName?.trim() || `${source.name} (Copia)`;
    const files = this.listFiles('', source.path, 500, state.ownerUid);
    const initialFiles: Array<{ path: string; content: string }> = [];
    for (const entry of files) {
      if (entry.size > 1_500_000) continue;
      try {
        initialFiles.push({
          path: entry.path,
          content: this.readFile(entry.path, source.path, state.ownerUid),
        });
      } catch {
        continue;
      }
    }
    return this.createStructuredProject(
      {
        name: copyName,
        description: source.description,
        goal: source.goal,
        projectType: source.projectType,
        techStack: source.techStack,
        customInstructions: source.customInstructions,
        initialFiles,
      },
      state.ownerUid
    );
  }

  trashProject(projectIdOrPath: string, ownerUid = 'local'): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!target) {
      throw new Error('Proyecto no encontrado.');
    }
    const idx = state.projects.findIndex((p) => p.projectId === target.projectId);
    const now = new Date().toISOString();
    state.projects[idx] = {
      ...state.projects[idx],
      deletedAt: now,
      updatedAt: now,
    };
    if (state.activePath === target.path) {
      state.activePath =
        state.projects.find((p) => !p.deletedAt && !p.archived)?.path || '';
    }
    this.saveWorkspaceState(state);
    this.recordOperation(
      'trash_project',
      target.path,
      `Movido a papelera: ${target.name}`,
      'warning',
      target.path,
      state.ownerUid
    );
    return { ...state.projects[idx] };
  }

  restoreProject(projectIdOrPath: string, ownerUid = 'local'): ProjectRecord {
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!target) {
      throw new Error('Proyecto no encontrado en la papelera.');
    }
    const idx = state.projects.findIndex((p) => p.projectId === target.projectId);
    const now = new Date().toISOString();
    state.projects[idx] = {
      ...state.projects[idx],
      deletedAt: null,
      archived: false,
      status:
        state.projects[idx].status === 'Archivado'
          ? 'En desarrollo'
          : state.projects[idx].status,
      updatedAt: now,
    };
    if (!state.activePath) {
      state.activePath = state.projects[idx].path;
    }
    this.saveWorkspaceState(state);
    this.recordOperation(
      'restore_project',
      target.path,
      `Restaurado: ${target.name}`,
      'ok',
      target.path,
      state.ownerUid
    );
    return { ...state.projects[idx] };
  }

  permanentlyDeleteProject(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): { deleted: string; nextActivePath: string } {
    const state = this.getOrCreateOwnerState(ownerUid);
    const target = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!target) {
      throw new Error('Proyecto no encontrado.');
    }
    state.projects = state.projects.filter((p) => p.projectId !== target.projectId);
    // Delete folder on disk only if inside user's sandbox root (safety against deleting external local repos)
    if (target.path.startsWith(`${state.userSandboxRoot}${path.sep}`) && fs.existsSync(target.path)) {
      fs.rmSync(target.path, { recursive: true, force: true });
    }
    if (state.activePath === target.path) {
      state.activePath =
        state.projects.find((p) => !p.deletedAt && !p.archived)?.path || '';
    }
    this.saveWorkspaceState(state);
    this.recordOperation(
      'delete_project_permanent',
      target.path,
      `Eliminado permanentemente: ${target.name}`,
      'warning',
      target.path,
      state.ownerUid
    );
    return { deleted: target.projectId, nextActivePath: state.activePath };
  }

  async exportProjectZip(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): Promise<{ filename: string; buffer: Buffer; fileCount: number }> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    const root = rec
      ? this.assertPathAllowedForOwner(state, rec.path)
      : this.activeRoot(projectIdOrPath, state.ownerUid);
    const zip = new JSZip();
    const files = this.listFiles('', root, 600, state.ownerUid);
    let added = 0;
    for (const f of files) {
      if (isSensitiveFilename(path.basename(f.path))) continue;
      if (f.size > 5_000_000) continue;
      try {
        const abs = this.safePath(f.path, root, false, state.ownerUid);
        const bytes = fs.readFileSync(abs);
        zip.file(f.path, bytes);
        added += 1;
      } catch {
        continue;
      }
    }
    const baseName = (rec?.name || path.basename(root) || 'minato-project')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-');
    const buffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    return {
      filename: `${baseName}.zip`,
      buffer,
      fileCount: added,
    };
  }

  async importProjectZip(
    buffer: Buffer,
    projectName?: string,
    options?: {
      description?: string;
      projectType?: ProjectType;
      techStack?: string[];
    },
    ownerUid = 'local'
  ): Promise<ProjectRecord> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const zip = await JSZip.loadAsync(buffer);
    const entries = Object.values(zip.files).filter((entry) => !entry.dir);
    if (entries.length === 0) {
      throw new Error('El archivo ZIP no contiene archivos válidos.');
    }
    if (entries.length > 500) {
      throw new Error('El ZIP supera el límite máximo de 500 archivos.');
    }

    // Strip common single top-level folder prefix if all files share it
    const normalizedEntries: Array<{ rel: string; entry: JSZip.JSZipObject }> = [];
    for (const entry of entries) {
      const rawEntryName =
        (entry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName ||
        entry.name;
      if (/^([A-Za-z]:|[\\/])/.test(rawEntryName) || /^([A-Za-z]:|[\\/])/.test(entry.name)) {
        throw new Error('Ruta absoluta o peligrosa (Zip-Slip) detectada en el archivo ZIP.');
      }
      const unix = rawEntryName.replace(/\\/g, '/').replace(/^\/+/, '');
      const segments = unix.split('/').filter(Boolean);
      if (segments.some((s) => s === '..')) {
        throw new Error('Ruta traversal peligrosa (Zip-Slip) detectada en el archivo ZIP.');
      }
      if (
        segments.length === 0 ||
        segments.some((s) => s === '.git') ||
        segments.some((s) => IGNORED_DIRS.has(s))
      ) {
        continue;
      }
      const base = segments[segments.length - 1];
      if (isSensitiveFilename(base)) {
        continue;
      }
      normalizedEntries.push({ rel: segments.join('/'), entry });
    }
    if (normalizedEntries.length === 0) {
      throw new Error('No se encontraron archivos seguros para importar en el ZIP.');
    }

    const firstSegs = new Set(normalizedEntries.map((e) => e.rel.split('/')[0]));
    const stripPrefix =
      firstSegs.size === 1 && normalizedEntries.every((e) => e.rel.includes('/'))
        ? `${Array.from(firstSegs)[0]}/`
        : '';

    const cleanTitle =
      projectName?.trim() ||
      (stripPrefix ? stripPrefix.slice(0, -1) : '') ||
      `proyecto-importado-${crypto.randomUUID().slice(0, 6)}`;

    const initialFiles: Array<{ path: string; content: string }> = [];
    let totalBytes = 0;
    const MAX_UNCOMPRESSED = 25 * 1024 * 1024;
    const binaryWrites: Array<{ rel: string; buf: Buffer }> = [];

    for (const item of normalizedEntries) {
      const rel = stripPrefix ? item.rel.slice(stripPrefix.length) : item.rel;
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const buf = await item.entry.async('nodebuffer');
      totalBytes += buf.length;
      if (totalBytes > MAX_UNCOMPRESSED) {
        throw new Error('El contenido descomprimido supera el límite de 25 MB.');
      }
      if (buf.length <= 1_500_000 && !buf.includes(0)) {
        initialFiles.push({ path: rel, content: buf.toString('utf-8') });
      } else {
        binaryWrites.push({ rel, buf });
      }
    }

    const record = this.createStructuredProject(
      {
        name: cleanTitle,
        description: options?.description || 'Importado desde archivo ZIP en MINATO Beta.',
        projectType: options?.projectType || 'web',
        techStack: options?.techStack || [],
        initialFiles: initialFiles.slice(0, 400),
      },
      state.ownerUid
    );
    for (const bin of binaryWrites) {
      const target = this.safePath(bin.rel, record.path, false, state.ownerUid);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bin.buf);
    }
    if (binaryWrites.length > 0) {
      this.createProjectVersionSnapshot(
        record.projectId,
        {
          label: 'ZIP Importado (completo)',
          summary: `${normalizedEntries.length} archivo(s) importados desde ZIP`,
          actorName: 'Usuario',
          trigger: 'manual',
        },
        state.ownerUid
      );
    }
    return this.getProjectRecord(record.projectId, state.ownerUid) || record;
  }

  private getProjectVersionsDir(ownerUid: string, projectId: string): string {
    return path.join(VERSIONS_ROOT, safeOwnerSlug(ownerUid), projectId);
  }

  createProjectVersionSnapshot(
    projectIdOrPath: string,
    meta?: {
      label?: string;
      summary?: string;
      actorName?: string;
      trigger?: ProjectVersionSnapshot['trigger'];
    },
    ownerUid = 'local'
  ): ProjectVersionSnapshot {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec =
      this.getProjectRecord(projectIdOrPath, state.ownerUid) ||
      this.toProjectRecord(state, { path: this.activeRoot(projectIdOrPath, state.ownerUid) });
    const root = this.assertPathAllowedForOwner(state, rec.path);
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, rec.projectId);
    fs.mkdirSync(versionsDir, { recursive: true });

    const existing = this.listProjectVersions(rec.projectId, state.ownerUid);
    const versionNumber = (existing[0]?.versionNumber || 0) + 1;
    const versionId = `v${versionNumber}-${formatTimestamp()}`;
    const snapDir = path.join(versionsDir, versionId);
    const filesDir = path.join(snapDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });

    const files = this.listFiles('', root, 400, state.ownerUid);
    const snapFiles: ProjectVersionSnapshot['files'] = [];
    for (const f of files) {
      if (f.size > 1_500_000) continue;
      try {
        const abs = this.safePath(f.path, root, false, state.ownerUid);
        const buf = fs.readFileSync(abs);
        const dest = path.join(filesDir, ...f.path.split('/'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
        snapFiles.push({
          path: f.path,
          size: buf.length,
          sha256: computeBufferSha256(buf),
        });
      } catch {
        continue;
      }
    }

    const snapshot: ProjectVersionSnapshot = {
      versionId,
      projectId: rec.projectId,
      versionNumber,
      label: meta?.label?.trim() || `Versión ${versionNumber}`,
      summary: meta?.summary?.trim() || `${snapFiles.length} archivo(s) capturados`,
      actorName: meta?.actorName || 'Usuario',
      trigger: meta?.trigger || 'manual',
      createdAt: new Date().toISOString(),
      fileCount: snapFiles.length,
      files: snapFiles,
    };
    fs.writeFileSync(
      path.join(snapDir, 'manifest.json'),
      JSON.stringify(snapshot, null, 2),
      'utf-8'
    );

    const idx = state.projects.findIndex((p) => p.projectId === rec.projectId);
    if (idx >= 0) {
      state.projects[idx] = {
        ...state.projects[idx],
        versionCount: Math.max(versionNumber, state.projects[idx].versionCount + 1),
        lastSavedAt: snapshot.createdAt,
        updatedAt: snapshot.createdAt,
      };
      this.saveWorkspaceState(state);
    }
    return snapshot;
  }

  listProjectVersions(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): ProjectVersionSnapshot[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!rec) return [];
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, rec.projectId);
    if (!fs.existsSync(versionsDir)) return [];

    const out: ProjectVersionSnapshot[] = [];
    for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(versionsDir, entry.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        out.push(
          JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as ProjectVersionSnapshot
        );
      } catch {
        continue;
      }
    }
    return out.sort((a, b) => b.versionNumber - a.versionNumber);
  }

  diffProjectVersions(
    projectIdOrPath: string,
    fromVersionId: string,
    toVersionId: string,
    ownerUid = 'local'
  ): Array<{
    path: string;
    status: 'added' | 'removed' | 'modified' | 'unchanged';
    patch: string;
  }> {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!rec) throw new Error('Proyecto no encontrado.');
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, rec.projectId);
    const fromDir = path.join(versionsDir, path.basename(fromVersionId), 'files');
    const toDir = path.join(versionsDir, path.basename(toVersionId), 'files');
    if (!fs.existsSync(fromDir) || !fs.existsSync(toDir)) {
      throw new Error('Una o ambas versiones solicitadas no existen.');
    }

    const collect = (dir: string): Map<string, string> => {
      const map = new Map<string, string>();
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) walk(full);
          else if (e.isFile()) {
            const rel = path.relative(dir, full).split(path.sep).join('/');
            const buf = fs.readFileSync(full);
            map.set(rel, buf.includes(0) ? '[archivo binario]' : buf.toString('utf-8'));
          }
        }
      };
      walk(dir);
      return map;
    };

    const aMap = collect(fromDir);
    const bMap = collect(toDir);
    const allPaths = Array.from(new Set([...aMap.keys(), ...bMap.keys()])).sort();
    const diffs: Array<{
      path: string;
      status: 'added' | 'removed' | 'modified' | 'unchanged';
      patch: string;
    }> = [];

    for (const rel of allPaths) {
      const before = aMap.get(rel);
      const after = bMap.get(rel);
      if (before === undefined && after !== undefined) {
        diffs.push({
          path: rel,
          status: 'added',
          patch: createTwoFilesPatch(rel, rel, '', after, fromVersionId, toVersionId),
        });
      } else if (before !== undefined && after === undefined) {
        diffs.push({
          path: rel,
          status: 'removed',
          patch: createTwoFilesPatch(rel, rel, before, '', fromVersionId, toVersionId),
        });
      } else if (before !== undefined && after !== undefined && before !== after) {
        diffs.push({
          path: rel,
          status: 'modified',
          patch: createTwoFilesPatch(rel, rel, before, after, fromVersionId, toVersionId),
        });
      }
    }
    return diffs;
  }

  rollbackToVersion(
    projectIdOrPath: string,
    versionId: string,
    ownerUid = 'local'
  ): {
    restoredVersion: ProjectVersionSnapshot;
    safetySnapshot: ProjectVersionSnapshot;
    restoredFiles: number;
  } {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec = this.getProjectRecord(projectIdOrPath, state.ownerUid);
    if (!rec) throw new Error('Proyecto no encontrado.');
    const root = this.assertPathAllowedForOwner(state, rec.path);
    const versionsDir = this.getProjectVersionsDir(state.ownerUid, rec.projectId);
    const safeVid = path.basename(versionId);
    const manifestPath = path.join(versionsDir, safeVid, 'manifest.json');
    const filesDir = path.join(versionsDir, safeVid, 'files');
    if (!fs.existsSync(manifestPath) || !fs.existsSync(filesDir)) {
      throw new Error(`La versión "${versionId}" no existe.`);
    }
    const restoredVersion = JSON.parse(
      fs.readFileSync(manifestPath, 'utf-8')
    ) as ProjectVersionSnapshot;

    // Automatic pre-rollback safety restore point
    const safetySnapshot = this.createProjectVersionSnapshot(
      rec.projectId,
      {
        label: `Punto de restauración antes de ${restoredVersion.label}`,
        summary: `Respaldo automático antes de revertir a ${safeVid}`,
        actorName: 'Sistema',
        trigger: 'pre_rollback',
      },
      state.ownerUid
    );

    // Clear current tracked files (excluding IGNORED_DIRS and sensitive files)
    const currentFiles = this.listFiles('', root, 600, state.ownerUid);
    const targetPaths = new Set(restoredVersion.files.map((f) => f.path));
    for (const f of currentFiles) {
      if (!targetPaths.has(f.path)) {
        try {
          const abs = this.safePath(f.path, root, false, state.ownerUid);
          if (fs.existsSync(abs)) fs.unlinkSync(abs);
        } catch {
          // skip
        }
      }
    }

    let restoredFiles = 0;
    for (const fileMeta of restoredVersion.files) {
      const src = path.join(filesDir, ...fileMeta.path.split('/'));
      if (!fs.existsSync(src)) continue;
      const dst = this.safePath(fileMeta.path, root, false, state.ownerUid);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      restoredFiles += 1;
    }

    this.recordOperation(
      'project_rollback',
      rec.path,
      `Revertido a ${restoredVersion.label} (${restoredFiles} archivos)`,
      'ok',
      rec.path,
      state.ownerUid
    );
    this.emitActivity(
      {
        type: 'backup_restored',
        agentName: 'Usuario',
        path: rec.name,
        status: 'ok',
        message: `Proyecto revertido a ${restoredVersion.label}`,
      },
      state.ownerUid
    );
    return { restoredVersion, safetySnapshot, restoredFiles };
  }

  getProjectActivitySummary(
    projectIdOrPath: string,
    ownerUid = 'local'
  ): ProjectActivitySummary {
    const state = this.getOrCreateOwnerState(ownerUid);
    const rec =
      this.getProjectRecord(projectIdOrPath, state.ownerUid) ||
      this.toProjectRecord(state, { path: this.activeRoot(projectIdOrPath, state.ownerUid) });
    const files = fs.existsSync(rec.path)
      ? this.listFiles('', rec.path, 600, state.ownerUid)
      : [];
    const versions = this.listProjectVersions(rec.projectId, state.ownerUid);
    const recentOps = state.operations.filter((o) => o.project === rec.path).slice(0, 15);
    return {
      projectId: rec.projectId,
      name: rec.name,
      path: rec.path,
      status: rec.status,
      fileCount: files.length,
      versionCount: versions.length,
      errorCount:
        rec.errorCount +
        recentOps.filter((o) => o.status === 'error').length,
      lastSavedAt: rec.lastSavedAt,
      lastActivityAt: rec.lastActivityAt,
      lastAgentAction: rec.lastAgentAction,
      lastError: rec.lastError,
      recentOperations: recentOps,
    };
  }

  switchProject(folderPath: string, ownerUid = 'local'): string {
    return this.authorizeProject(folderPath, ownerUid);
  }

  removeProject(folderPath: string, ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const targetStr = folderPath ? path.resolve(folderPath) : '';
    state.projects = state.projects.filter((p) => p.path !== targetStr);
    if (state.activePath === targetStr) {
      state.activePath =
        state.projects.find((p) => !p.deletedAt && !p.archived)?.path || '';
    }
    this.saveWorkspaceState(state);
    this.recordOperation(
      'remove_project',
      targetStr,
      'Proyecto quitado de la lista',
      'ok',
      targetStr,
      state.ownerUid
    );
    return state.activePath;
  }

  activeRoot(workspacePath?: string, ownerUid = 'local'): string {
    const state = this.getOrCreateOwnerState(ownerUid);
    const base = workspacePath || state.activePath;
    if (!base) {
      throw new Error('No hay ningún proyecto autorizado.');
    }
    return this.assertPathAllowedForOwner(state, base);
  }

  safePath(
    relativePath: string,
    workspacePath?: string,
    allowSensitive = false,
    ownerUid = 'local'
  ): string {
    const root = this.activeRoot(workspacePath, ownerUid);
    const rawRel = String(relativePath || '').trim();
    if (!rawRel) {
      throw new Error('Ruta vacía.');
    }
    if (path.isAbsolute(rawRel)) {
      throw new Error('No se permiten rutas absolutas.');
    }

    const parts = rawRel.split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0) {
      throw new Error('Ruta vacía.');
    }

    let current = root;
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') {
        throw new Error('No se permiten rutas ascendentes.');
      }
      if (part === '.git') {
        throw new Error('Acceso restringido al directorio .git.');
      }
      current = path.join(current, part);
      if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
        throw new Error('No se permiten enlaces simbólicos.');
      }
    }

    const target = path.resolve(root, ...parts);
    const relCheck = path.relative(root, target);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error('Ruta fuera del proyecto autorizado.');
    }

    if (fs.existsSync(target)) {
      const canonicalTarget = fs.realpathSync(target);
      const relReal = path.relative(root, canonicalTarget);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        throw new Error('La ruta real escapa del proyecto autorizado.');
      }
    }

    const baseName = path.basename(target);
    if (!allowSensitive && isSensitiveFilename(baseName)) {
      throw new Error(`Archivo sensible protegido: ${baseName}`);
    }

    return target;
  }

  listFiles(
    query = '',
    workspacePath?: string,
    maxFiles = 500,
    ownerUid = 'local'
  ): WorkspaceFileEntry[] {
    const root = this.activeRoot(workspacePath, ownerUid);
    const needle = query.trim().toLowerCase();
    const items: WorkspaceFileEntry[] = [];

    const walk = (dir: string) => {
      if (items.length >= maxFiles) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const entry of entries) {
        if (items.length >= maxFiles) return;
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;

        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const rel = path.relative(root, full).split(path.sep).join('/');
          if (needle && !rel.toLowerCase().includes(needle)) continue;
          try {
            const stat = fs.statSync(full);
            items.push({ path: rel, size: stat.size });
          } catch {
            continue;
          }
        }
      }
    };

    walk(root);
    return items;
  }

  readFile(
    relativePath: string,
    workspacePath?: string,
    ownerUid = 'local'
  ): string {
    const target = this.safePath(relativePath, workspacePath, false, ownerUid);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error('El archivo no existe.');
    }
    if (fs.statSync(target).size > 2_000_000) {
      throw new Error('Límite de lectura: 2 MB.');
    }
    return fs.readFileSync(target, 'utf-8');
  }

  createFile(
    relativePath: string,
    content = '',
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): string {
    if (!approved) {
      throw new Error('Creación de archivo requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    const target = this.safePath(relativePath, root, false, state.ownerUid);
    if (fs.existsSync(target)) {
      throw new Error('El archivo ya existe.');
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.minato-tmp`;
    try {
      fs.writeFileSync(tmp, content, 'utf-8');
      fs.renameSync(tmp, target);
    } catch (err) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw err;
    }
    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    this.recordOperation(
      'create_file',
      cleanRel,
      actor?.agentName ? `Creado por ${actor.agentName}` : 'Archivo creado',
      'ok',
      root,
      state.ownerUid
    );
    this.setFileAttribution(state, root, cleanRel, 'created', actor, 'Archivo creado');
    this.emitActivity(
      {
        type: 'file_created',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanRel,
        status: 'ok',
        message: actor?.summary || `Archivo creado: ${cleanRel}`,
      },
      state.ownerUid
    );
    return target;
  }

  saveFile(
    relativePath: string,
    content: string,
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): { saved: string; backup: string } {
    if (!approved) {
      throw new Error('Modificación de archivo requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    const target = this.safePath(relativePath, root, false, state.ownerUid);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error('El archivo no existe.');
    }

    const timestamp = formatTimestamp();
    const bucket = this.getBackupBucket(root, state.ownerUid);
    const backupPath = path.join(
      BACKUPS_ROOT,
      bucket,
      timestamp,
      ...relativePath.split(/[\\/]+/)
    );
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.copyFileSync(target, backupPath);

    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    const backupSize = fs.statSync(backupPath).size;
    const backupSha256 = computeFileSha256(backupPath);
    const record: BackupRecord = {
      id: `${timestamp}/${cleanRel}`,
      path: backupPath,
      relative_path: cleanRel,
      timestamp,
      size: backupSize,
      project_path: root,
    };
    writeBackupManifest(backupPath, {
      id: record.id,
      relative_path: cleanRel,
      timestamp,
      size: backupSize,
      sha256: backupSha256,
      project_path: root,
    });
    this.backupIndex.set(`${bucket}:${record.id}`, record);

    const tmp = `${target}.minato-tmp`;
    try {
      fs.writeFileSync(tmp, content, 'utf-8');
      fs.renameSync(tmp, target);
    } catch (err) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw err;
    }

    this.recordOperation(
      'save_file',
      cleanRel,
      actor?.agentName ? `Editado por ${actor.agentName} · Backup: ${timestamp}` : `Backup: ${timestamp}`,
      'ok',
      root,
      state.ownerUid
    );
    this.setFileAttribution(state, root, cleanRel, 'modified', actor, `Backup: ${timestamp}`);
    this.emitActivity(
      {
        type: 'file_modified',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanRel,
        status: 'ok',
        message: actor?.summary || `Archivo modificado: ${cleanRel}`,
      },
      state.ownerUid
    );
    return { saved: target, backup: backupPath };
  }

  createFolder(
    relativePath: string,
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): string {
    if (!approved) {
      throw new Error('Creación de carpeta requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    const target = this.safePath(relativePath, root, false, state.ownerUid);
    if (fs.existsSync(target)) {
      throw new Error('La ruta ya existe.');
    }
    fs.mkdirSync(target, { recursive: true });
    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    this.recordOperation('create_folder', cleanRel, 'Carpeta creada', 'ok', root, state.ownerUid);
    this.emitActivity(
      {
        type: 'folder_created',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanRel,
        status: 'ok',
        message: `Carpeta creada: ${cleanRel}`,
      },
      state.ownerUid
    );
    return target;
  }

  renameEntry(
    oldRelativePath: string,
    newRelativePath: string,
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): { from: string; to: string } {
    if (!approved) {
      throw new Error('Renombrar archivo o carpeta requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    const srcTarget = this.safePath(oldRelativePath, root, false, state.ownerUid);
    const dstTarget = this.safePath(newRelativePath, root, false, state.ownerUid);
    if (!fs.existsSync(srcTarget)) {
      throw new Error('El elemento origen no existe.');
    }
    if (fs.existsSync(dstTarget)) {
      throw new Error('Ya existe un archivo o carpeta con el nombre destino.');
    }
    fs.mkdirSync(path.dirname(dstTarget), { recursive: true });
    fs.renameSync(srcTarget, dstTarget);
    const cleanOld = oldRelativePath.split(/[\\/]+/).join('/');
    const cleanNew = newRelativePath.split(/[\\/]+/).join('/');
    this.recordOperation('rename_entry', cleanOld, `-> ${cleanNew}`, 'ok', root, state.ownerUid);
    this.setFileAttribution(state, root, cleanNew, 'modified', actor, `Renombrado desde ${cleanOld}`);
    this.emitActivity(
      {
        type: 'path_renamed',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanNew,
        status: 'ok',
        message: `Renombrado ${cleanOld} → ${cleanNew}`,
      },
      state.ownerUid
    );
    return { from: cleanOld, to: cleanNew };
  }

  deleteEntry(
    relativePath: string,
    approved = false,
    workspacePath?: string,
    actor?: WorkspaceActor,
    ownerUid = 'local'
  ): { deleted: string; backup: string | null } {
    if (!approved) {
      throw new Error('Eliminar archivo o carpeta requiere aprobación explícita.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    const target = this.safePath(relativePath, root, false, state.ownerUid);
    if (!fs.existsSync(target)) {
      throw new Error('El archivo o carpeta no existe.');
    }
    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    let backup: string | null = null;
    if (fs.statSync(target).isFile()) {
      backup = this.createBackupRecord(cleanRel, target, root, 'before-delete-', state.ownerUid);
      fs.unlinkSync(target);
    } else {
      fs.rmSync(target, { recursive: true, force: false });
    }
    this.recordOperation('delete_entry', cleanRel, 'Eliminado con respaldo previo', 'ok', root, state.ownerUid);
    this.setFileAttribution(state, root, cleanRel, 'deleted', actor, 'Eliminado');
    this.emitActivity(
      {
        type: 'path_deleted',
        agentId: actor?.agentId,
        agentName: actor?.agentName || 'Usuario',
        path: cleanRel,
        status: 'warning',
        message: `Eliminado: ${cleanRel}`,
      },
      state.ownerUid
    );
    return { deleted: cleanRel, backup };
  }

  searchInProject(
    query: string,
    workspacePath?: string,
    maxMatches = 120,
    ownerUid = 'local'
  ): WorkspaceSearchMatch[] {
    const clean = String(query || '').trim();
    if (!clean) return [];
    const root = this.activeRoot(workspacePath, ownerUid);
    const files = this.listFiles('', root, 400, ownerUid);
    const lowerNeedle = clean.toLowerCase();
    const matches: WorkspaceSearchMatch[] = [];

    for (const entry of files) {
      if (matches.length >= maxMatches) break;
      if (entry.size > 400_000) continue;
      const lowerPath = entry.path.toLowerCase();
      if (/\.(png|jpg|jpeg|webp|gif|ico|woff2?|ttf|pdf|zip|lock)$/i.test(lowerPath)) {
        continue;
      }
      try {
        const text = this.readFile(entry.path, root, ownerUid);
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const lineText = lines[i];
          const col = lineText.toLowerCase().indexOf(lowerNeedle);
          if (col !== -1) {
            matches.push({
              path: entry.path,
              line: i + 1,
              column: col + 1,
              preview: lineText.trim().slice(0, 200),
            });
            if (matches.length >= maxMatches) break;
          }
        }
      } catch {
        continue;
      }
    }
    return matches;
  }

  readBackupContent(
    backupId: string,
    workspacePath?: string,
    ownerUid = 'local'
  ): { relative_path: string; content: string; timestamp: string } {
    const root = this.activeRoot(workspacePath, ownerUid);
    const bucket = this.getBackupBucket(root, ownerUid);
    const bucketDir = path.resolve(BACKUPS_ROOT, bucket);
    const cleanId = String(backupId || '').trim();
    const parts = cleanId.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new Error('Identificador de backup inválido.');
    }
    const backupFile = path.resolve(bucketDir, ...parts);
    const relFromBucket = path.relative(bucketDir, backupFile);
    if (relFromBucket.startsWith('..') || path.isAbsolute(relFromBucket)) {
      throw new Error('Backup fuera del directorio autorizado.');
    }
    if (
      !fs.existsSync(backupFile) ||
      fs.lstatSync(backupFile).isSymbolicLink() ||
      !fs.statSync(backupFile).isFile()
    ) {
      throw new Error('Backup inexistente.');
    }
    return {
      relative_path: parts.slice(1).join('/'),
      timestamp: parts[0],
      content: fs.readFileSync(backupFile, 'utf-8'),
    };
  }

  createBackupRecord(
    relativePath: string,
    sourceFile: string,
    workspacePath?: string,
    prefix = '',
    ownerUid = 'local'
  ): string {
    const root = this.activeRoot(workspacePath, ownerUid);
    const timestamp = `${prefix}${formatTimestamp()}`;
    const bucket = this.getBackupBucket(root, ownerUid);
    const backupPath = path.join(
      BACKUPS_ROOT,
      bucket,
      timestamp,
      ...relativePath.split(/[\\/]+/)
    );
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.copyFileSync(sourceFile, backupPath);

    const cleanRel = relativePath.split(/[\\/]+/).join('/');
    const backupSize = fs.statSync(backupPath).size;
    const backupSha256 = computeFileSha256(backupPath);
    const record: BackupRecord = {
      id: `${timestamp}/${cleanRel}`,
      path: backupPath,
      relative_path: cleanRel,
      timestamp,
      size: backupSize,
      project_path: root,
    };
    writeBackupManifest(backupPath, {
      id: record.id,
      relative_path: cleanRel,
      timestamp,
      size: backupSize,
      sha256: backupSha256,
      project_path: root,
    });
    this.backupIndex.set(`${bucket}:${record.id}`, record);
    return backupPath;
  }

  listBackups(
    workspacePath?: string,
    includeSafety = false,
    ownerUid = 'local'
  ): BackupRecord[] {
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = workspacePath
      ? this.assertPathAllowedForOwner(state, workspacePath)
      : state.activePath;
    if (!root) return [];
    const bucket = this.getBackupBucket(root, state.ownerUid);
    const bucketDir = path.join(BACKUPS_ROOT, bucket);
    if (!fs.existsSync(bucketDir)) return [];

    const records: BackupRecord[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          if (entry.name.endsWith('.manifest.json')) continue;
          const rel = path.relative(bucketDir, full).split(path.sep);
          if (rel.length < 2) continue;
          const timestamp = rel[0];
          if (
            !includeSafety &&
            (timestamp.startsWith('before-restore-') ||
              timestamp.includes('_before_restore'))
          ) {
            continue;
          }
          const relativePath = rel.slice(1).join('/');
          records.push({
            id: `${timestamp}/${relativePath}`,
            path: full,
            relative_path: relativePath,
            timestamp,
            size: fs.statSync(full).size,
            project_path: root,
          });
        }
      }
    };

    walk(bucketDir);
    return records.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  restoreBackup(
    backupId: string,
    approved = false,
    workspacePath?: string,
    ownerUid = 'local'
  ): { restored: string; safety_backup: string } {
    if (!approved) {
      throw new Error('Restauración no autorizada.');
    }
    const state = this.getOrCreateOwnerState(ownerUid);
    const root = this.activeRoot(workspacePath, state.ownerUid);
    const bucket = this.getBackupBucket(root, state.ownerUid);
    const bucketDir = path.resolve(BACKUPS_ROOT, bucket);
    const cleanId = String(backupId || '').trim();
    const parts = cleanId.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new Error('Ruta de backup inválida.');
    }

    const backupFile = path.resolve(bucketDir, ...parts);
    const relFromBucket = path.relative(bucketDir, backupFile);
    if (relFromBucket.startsWith('..') || path.isAbsolute(relFromBucket)) {
      throw new Error('Backup fuera del directorio autorizado.');
    }
    if (
      !fs.existsSync(backupFile) ||
      fs.lstatSync(backupFile).isSymbolicLink() ||
      !fs.statSync(backupFile).isFile()
    ) {
      throw new Error('Backup inexistente.');
    }

    const manifestPath = `${backupFile}.manifest.json`;
    if (fs.existsSync(manifestPath)) {
      let manifest: BackupManifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as BackupManifest;
      } catch {
        throw new Error('Integridad de backup comprometida: manifiesto SHA-256 corrupto.');
      }
      const actualSize = fs.statSync(backupFile).size;
      const actualSha256 = computeFileSha256(backupFile);
      if (manifest.sha256 !== actualSha256 || manifest.size !== actualSize) {
        throw new Error(
          'Integridad de backup comprometida: el checksum SHA-256 o tamaño no coincide.'
        );
      }
    }

    const relTarget = parts.slice(1).join('/');
    const target = this.safePath(relTarget, root, false, state.ownerUid);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error('El archivo que se restaurará no existe.');
    }

    const safetyBackup = this.createBackupRecord(
      relTarget,
      target,
      root,
      'before-restore-',
      state.ownerUid
    );

    const tmp = `${target}.minato-restore-tmp`;
    try {
      fs.copyFileSync(backupFile, tmp);
      fs.renameSync(tmp, target);
    } catch (err) {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      throw err;
    }

    this.recordOperation('restore_backup', cleanId, target, 'ok', root, state.ownerUid);
    this.setFileAttribution(state, root, relTarget, 'restored', undefined, `Restaurado desde ${parts[0]}`);
    this.emitActivity(
      {
        type: 'backup_restored',
        agentName: 'Usuario',
        path: relTarget,
        status: 'ok',
        message: `Versión restaurada: ${relTarget} (${parts[0]})`,
      },
      state.ownerUid
    );
    return { restored: target, safety_backup: safetyBackup };
  }
}

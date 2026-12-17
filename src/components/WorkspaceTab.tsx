import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  Brain,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  FileCode2,
  Folder,
  FolderGit2,
  FolderPlus,
  GitBranch,
  GitCompare,
  Globe,
  History,
  MessageSquare,
  Network,
  Plus,
  RotateCcw,
  Save,
  Search,
  SendToBack,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  Conversation,
  OperationLog,
  ProjectActivitySummary,
  ProjectRecord,
  ProjectResearchItem,
  ProjectStatus,
  ProjectType,
  ProjectVersionSnapshot,
  WorkspaceFile,
  WorkspaceProject,
} from '../types';
import {
  apiFetch,
  fetchAuthenticatedBlobUrl,
  readJsonResponse,
  requestServerApproval,
} from '../utils/http';

interface WorkspaceTabProps {
  activePath: string;
  activeProjectId?: string;
  projects: WorkspaceProject[];
  projectRecords?: ProjectRecord[];
  conversations?: Conversation[];
  files: WorkspaceFile[];
  operations: OperationLog[];
  onRefresh: (query?: string) => Promise<void>;
  onRefreshBackups: () => Promise<void>;
  onSendSelectionToChat: (fileRef: string, snippet: string) => void;
  onOpenConversation?: (conversationId: string) => Promise<void> | void;
  onCreateConversationForProject?: (projectId: string) => Promise<void> | void;
  onOpenInGlobalChat?: (projectPath: string) => Promise<void> | void;
  onOpenInLiveStudio?: (projectPath: string) => Promise<void> | void;
  onConfirm: (
    title: string,
    message: string,
    variant?: 'info' | 'warning' | 'danger'
  ) => Promise<boolean>;
  onPrompt: (
    title: string,
    message: string,
    defaultValue?: string
  ) => Promise<string | null>;
  onAlert: (title: string, message: string) => Promise<void>;
  onStatusMessage?: (msg: string) => void;
  onOpenProjectMemory?: () => void;
  onOpenRepos?: () => void;
}

interface TreeNode {
  name: string;
  path: string;
  isFile: boolean;
  children: TreeNode[];
}

interface VersionDiffItem {
  path: string;
  status: 'added' | 'modified' | 'removed';
  beforeSize?: number;
  afterSize?: number;
}

const PROJECT_TYPES: Array<{ value: ProjectType; label: string }> = [
  { value: 'web', label: 'Web App / SPA' },
  { value: 'fullstack', label: 'Full-Stack' },
  { value: 'api', label: 'API / Servicio' },
  { value: 'backend', label: 'Backend' },
  { value: 'script', label: 'Script / CLI' },
  { value: 'agent', label: 'Agente IA' },
  { value: 'library', label: 'Librería / SDK' },
  { value: 'other', label: 'Otro' },
];

const PROJECT_STATUSES: ProjectStatus[] = [
  'Nuevo',
  'En desarrollo',
  'En ejecución',
  'Pendiente',
  'Completado',
  'Con errores',
  'Archivado',
];

function buildTree(files: WorkspaceFile[]): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, TreeNode>();

  for (const file of files) {
    const parts = file.path.split('/');
    let parentChildren = root;
    let prefix = '';

    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      let dirNode = dirMap.get(prefix);
      if (!dirNode) {
        dirNode = {
          name: parts[i],
          path: prefix,
          isFile: false,
          children: [],
        };
        dirMap.set(prefix, dirNode);
        parentChildren.push(dirNode);
      }
      parentChildren = dirNode.children;
    }

    parentChildren.push({
      name: parts[parts.length - 1],
      path: file.path,
      isFile: true,
      children: [],
    });
  }
  return root;
}

function formatDateShort(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString('es-ES', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

export function WorkspaceTab({
  activePath,
  activeProjectId = '',
  projects,
  projectRecords = [],
  conversations = [],
  files,
  operations,
  onRefresh,
  onRefreshBackups,
  onSendSelectionToChat,
  onOpenConversation,
  onCreateConversationForProject,
  onOpenInGlobalChat,
  onOpenInLiveStudio,
  onConfirm,
  onPrompt,
  onAlert,
  onStatusMessage,
  onOpenProjectMemory,
  onOpenRepos,
}: WorkspaceTabProps) {
  const [hubView, setHubView] = useState<'hub' | 'explorer' | 'manage'>('hub');
  const [filter, setFilter] = useState('');
  const [currentFile, setCurrentFile] = useState<string | null>(null);
  const [editorText, setEditorText] = useState('');
  const [savedText, setSavedText] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());

  // Proyectos Hub state
  const [allRecords, setAllRecords] = useState<ProjectRecord[]>(projectRecords);
  const [projectSearch, setProjectSearch] = useState('');
  const [scopeTab, setScopeTab] = useState<'active' | 'archived' | 'trashed'>('active');
  const [typeFilter, setTypeFilter] = useState<ProjectType | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<ProjectStatus | 'all'>('all');
  const [sortBy, setSortBy] = useState<'recent' | 'name' | 'errors'>('recent');

  // Create structured project modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<ProjectType>('web');
  const [newDesc, setNewDesc] = useState('');
  const [newGoal, setNewGoal] = useState('');
  const [newStack, setNewStack] = useState('TypeScript, React');
  const [newInstructions, setNewInstructions] = useState('');
  const [creating, setCreating] = useState(false);

  // Selected project for Manage view
  const [managedProjectId, setManagedProjectId] = useState<string>(activeProjectId);
  const [manageSubTab, setManageSubTab] = useState<
    'overview' | 'versions' | 'research' | 'chats' | 'activity'
  >('overview');
  const [versions, setVersions] = useState<ProjectVersionSnapshot[]>([]);
  const [diffFrom, setDiffFrom] = useState('');
  const [diffTo, setDiffTo] = useState('');
  const [versionDiffs, setVersionDiffs] = useState<VersionDiffItem[] | null>(null);
  const [projectResearch, setProjectResearch] = useState<ProjectResearchItem[]>([]);
  const [activitySummary, setActivitySummary] = useState<ProjectActivitySummary | null>(null);
  const [editMeta, setEditMeta] = useState<{
    name: string;
    description: string;
    goal: string;
    projectType: ProjectType;
    techStack: string;
    customInstructions: string;
    status: ProjectStatus;
  } | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const zipInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setAllRecords(projectRecords);
  }, [projectRecords]);

  useEffect(() => {
    if (activeProjectId && !managedProjectId) {
      setManagedProjectId(activeProjectId);
    }
  }, [activeProjectId, managedProjectId]);

  const fetchAllProjectRecords = useCallback(async () => {
    try {
      const res = await apiFetch(
        '/api/workspace/projects?includeArchived=true&includeTrashed=true'
      );
      if (!res.ok) return;
      const data = await readJsonResponse<{ projects?: ProjectRecord[] }>(res, '');
      if (data.projects) setAllRecords(data.projects);
    } catch {
      // ignore transient fetch errors
    }
  }, []);

  useEffect(() => {
    void fetchAllProjectRecords();
  }, [fetchAllProjectRecords, scopeTab, projects.length]);

  const managedProject = useMemo(() => {
    return (
      allRecords.find((p) => p.projectId === managedProjectId) ||
      allRecords.find((p) => p.path === activePath) ||
      allRecords[0] ||
      null
    );
  }, [allRecords, managedProjectId, activePath]);

  useEffect(() => {
    if (!managedProject) {
      setEditMeta(null);
      return;
    }
    setEditMeta({
      name: managedProject.name,
      description: managedProject.description,
      goal: managedProject.goal,
      projectType: managedProject.projectType,
      techStack: (managedProject.techStack || []).join(', '),
      customInstructions: managedProject.customInstructions || '',
      status: managedProject.status,
    });
  }, [managedProject]);

  const loadManagedDetails = useCallback(async (pid: string) => {
    if (!pid) return;
    try {
      const [vRes, rRes, aRes] = await Promise.all([
        apiFetch(`/api/workspace/projects/${encodeURIComponent(pid)}/versions`),
        apiFetch(`/api/research/projects/${encodeURIComponent(pid)}/research`),
        apiFetch(`/api/workspace/projects/${encodeURIComponent(pid)}/activity`),
      ]);
      if (vRes.ok) {
        const vData = await readJsonResponse<{ versions?: ProjectVersionSnapshot[] }>(
          vRes,
          ''
        );
        const list = vData.versions || [];
        setVersions(list);
        if (list.length >= 2) {
          setDiffFrom(list[1].versionId);
          setDiffTo(list[0].versionId);
        } else {
          setDiffFrom('');
          setDiffTo('');
        }
        setVersionDiffs(null);
      }
      if (rRes.ok) {
        const rData = await readJsonResponse<{ items?: ProjectResearchItem[] }>(
          rRes,
          ''
        );
        setProjectResearch(rData.items || []);
      }
      if (aRes.ok) {
        const aData = await readJsonResponse<{ summary?: ProjectActivitySummary }>(
          aRes,
          ''
        );
        setActivitySummary(aData.summary || null);
      }
    } catch {
      // non-blocking details load
    }
  }, []);

  useEffect(() => {
    if (hubView === 'manage' && managedProject?.projectId) {
      void loadManagedDetails(managedProject.projectId);
    }
  }, [hubView, managedProject?.projectId, loadManagedDetails]);

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    const list = allRecords.filter((p) => {
      const isTrashed = Boolean(p.deletedAt);
      const isArchived = Boolean(p.archived) && !isTrashed;
      if (scopeTab === 'trashed' && !isTrashed) return false;
      if (scopeTab === 'archived' && !isArchived) return false;
      if (scopeTab === 'active' && (isTrashed || isArchived)) return false;
      if (typeFilter !== 'all' && p.projectType !== typeFilter) return false;
      if (statusFilter !== 'all' && p.status !== statusFilter) return false;
      if (q) {
        const hay = `${p.name} ${p.description} ${p.goal} ${p.techStack.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'errors') return (b.errorCount || 0) - (a.errorCount || 0);
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    });
  }, [allRecords, projectSearch, scopeTab, typeFilter, statusFilter, sortBy]);

  const projectConversations = useMemo(() => {
    if (!managedProject) return [];
    return conversations.filter(
      (c) => !c.deletedAt && c.projectId === managedProject.projectId
    );
  }, [conversations, managedProject]);

  const tree = useMemo(() => buildTree(files), [files]);
  const isDirty = currentFile !== null && editorText !== savedText;

  const handleFilterChange = async (val: string) => {
    setFilter(val);
    await onRefresh(val);
  };

  const activateProject = async (project: ProjectRecord | { path: string; projectId?: string }) => {
    const res = await apiFetch('/api/workspace/projects/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: project.projectId || undefined,
        folderPath: project.path,
      }),
    });
    await readJsonResponse(res, 'Error activando proyecto.');
    setCurrentFile(null);
    setEditorText('');
    setSavedText('');
    await onRefresh(filter);
    await onRefreshBackups();
    await fetchAllProjectRecords();
  };

  const handleSelectProject = async (folderPath: string) => {
    if (!folderPath || folderPath === activePath) return;
    try {
      await activateProject({ path: folderPath });
    } catch (err: unknown) {
      await onAlert(
        'Proyectos',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const handleCreateStructuredProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newName.trim();
    if (!clean) {
      await onAlert('MINATO Beta', 'El nombre del proyecto es obligatorio.');
      return;
    }
    setCreating(true);
    try {
      const techStack = newStack
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await apiFetch('/api/workspace/projects/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: clean,
          description: newDesc.trim(),
          goal: newGoal.trim(),
          projectType: newType,
          techStack,
          customInstructions: newInstructions.trim(),
        }),
      });
      const data = await readJsonResponse<{ project: ProjectRecord }>(
        res,
        'No se pudo crear el proyecto.'
      );
      setCreateOpen(false);
      setNewName('');
      setNewDesc('');
      setNewGoal('');
      setNewInstructions('');
      setManagedProjectId(data.project.projectId);
      setScopeTab('active');
      await onRefresh(filter);
      await onRefreshBackups();
      await fetchAllProjectRecords();
      onStatusMessage?.(`Proyecto "${data.project.name}" creado y activado`);
    } catch (err: unknown) {
      await onAlert(
        'Crear proyecto',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setCreating(false);
    }
  };

  const handleSaveProjectMeta = async () => {
    if (!managedProject || !editMeta) return;
    setBusyAction(true);
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(managedProject.projectId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: editMeta.name.trim(),
            description: editMeta.description,
            goal: editMeta.goal,
            projectType: editMeta.projectType,
            techStack: editMeta.techStack
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
            customInstructions: editMeta.customInstructions,
            status: editMeta.status,
          }),
        }
      );
      await readJsonResponse(res, 'Error actualizando proyecto.');
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.('Metadatos del proyecto guardados');
    } catch (err: unknown) {
      await onAlert(
        'Actualizar proyecto',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setBusyAction(false);
    }
  };

  const handleDuplicateProject = async (project: ProjectRecord) => {
    const suggested = `${project.name} copia`;
    const newTitle = await onPrompt(
      'Duplicar proyecto',
      'Nombre para la copia del proyecto:',
      suggested
    );
    if (!newTitle || !newTitle.trim()) return;
    setBusyAction(true);
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/duplicate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ newName: newTitle.trim() }),
        }
      );
      const data = await readJsonResponse<{ project: ProjectRecord }>(
        res,
        'Error duplicando proyecto.'
      );
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(`Proyecto duplicado: ${data.project.name}`);
    } catch (err: unknown) {
      await onAlert(
        'Duplicar proyecto',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setBusyAction(false);
    }
  };

  const handleArchiveToggle = async (project: ProjectRecord) => {
    const nextArchived = !project.archived;
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            archived: nextArchived,
            status: nextArchived ? 'Archivado' : 'En desarrollo',
          }),
        }
      );
      await readJsonResponse(res, 'Error archivando proyecto.');
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(
        nextArchived ? 'Proyecto archivado' : 'Proyecto restaurado de archivo'
      );
    } catch (err: unknown) {
      await onAlert('Proyecto', err instanceof Error ? err.message : String(err));
    }
  };

  const handleTrashProject = async (project: ProjectRecord) => {
    const ok = await onConfirm(
      'Mover proyecto a la papelera',
      `¿Enviar "${project.name}" a la papelera? Podrás restaurarlo después.`,
      'warning'
    );
    if (!ok) return;
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/trash`,
        { method: 'POST' }
      );
      await readJsonResponse(res, 'Error moviendo a papelera.');
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(`Proyecto "${project.name}" enviado a la papelera`);
    } catch (err: unknown) {
      await onAlert('Papelera', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestoreProject = async (project: ProjectRecord) => {
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/restore`,
        { method: 'POST' }
      );
      await readJsonResponse(res, 'Error restaurando proyecto.');
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(`Proyecto "${project.name}" restaurado`);
    } catch (err: unknown) {
      await onAlert('Restaurar', err instanceof Error ? err.message : String(err));
    }
  };

  const handlePermanentDeleteProject = async (project: ProjectRecord) => {
    const ok = await onConfirm(
      'Eliminar proyecto permanentemente',
      `¿Eliminar definitivamente "${project.name}" y todos sus archivos en sandbox?\nEsta acción no se puede deshacer.`,
      'danger'
    );
    if (!ok) return;
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}`,
        { method: 'DELETE' }
      );
      await readJsonResponse(res, 'Error eliminando proyecto.');
      await onRefresh(filter);
      await fetchAllProjectRecords();
      onStatusMessage?.(`Proyecto "${project.name}" eliminado definitivamente`);
    } catch (err: unknown) {
      await onAlert('Eliminar', err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportZip = async (project: ProjectRecord) => {
    try {
      onStatusMessage?.(`Generando ZIP de ${project.name}...`);
      const url = await fetchAuthenticatedBlobUrl(
        `/api/workspace/projects/${encodeURIComponent(project.projectId)}/export`
      );
      const a = document.createElement('a');
      a.href = url;
      a.download = `${project.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'proyecto'}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      onStatusMessage?.(`ZIP exportado: ${project.name}`);
    } catch (err: unknown) {
      await onAlert(
        'Exportar ZIP',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const handleImportZip = async (file: File) => {
    setBusyAction(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const defaultName = file.name.replace(/\.zip$/i, '');
      form.append('name', defaultName);
      const res = await apiFetch('/api/workspace/projects/import-zip', {
        method: 'POST',
        body: form,
      });
      const data = await readJsonResponse<{ project: ProjectRecord }>(
        res,
        'No se pudo importar el ZIP.'
      );
      await onRefresh(filter);
      await fetchAllProjectRecords();
      setManagedProjectId(data.project.projectId);
      setScopeTab('active');
      onStatusMessage?.(`Proyecto importado desde ZIP: ${data.project.name}`);
    } catch (err: unknown) {
      await onAlert(
        'Importar ZIP',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      setBusyAction(false);
      if (zipInputRef.current) zipInputRef.current.value = '';
    }
  };

  const handleCreateSnapshot = async () => {
    if (!managedProject) return;
    const label = await onPrompt(
      'Crear instantánea de versión',
      'Etiqueta para esta versión:',
      `Snapshot manual ${new Date().toLocaleTimeString('es-ES')}`
    );
    if (label === null) return;
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(managedProject.projectId)}/versions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: label.trim() || 'Snapshot manual' }),
        }
      );
      await readJsonResponse(res, 'Error creando versión.');
      await loadManagedDetails(managedProject.projectId);
      await fetchAllProjectRecords();
      onStatusMessage?.('Versión guardada correctamente');
    } catch (err: unknown) {
      await onAlert('Versiones', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCompareVersions = async () => {
    if (!managedProject || !diffFrom || !diffTo) return;
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(managedProject.projectId)}/versions/diff?from=${encodeURIComponent(diffFrom)}&to=${encodeURIComponent(diffTo)}`
      );
      const data = await readJsonResponse<{ diffs?: VersionDiffItem[] }>(
        res,
        'Error calculando diferencias.'
      );
      setVersionDiffs(data.diffs || []);
    } catch (err: unknown) {
      await onAlert('Diff de versiones', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRollbackVersion = async (v: ProjectVersionSnapshot) => {
    if (!managedProject) return;
    const ok = await onConfirm(
      'Restaurar versión del proyecto',
      `¿Restaurar "${managedProject.name}" a v${v.versionNumber} (${v.label})?\n\nMINATO Beta creará automáticamente un respaldo preventivo (pre_rollback) antes de restaurar.`,
      'warning'
    );
    if (!ok) return;
    try {
      const res = await apiFetch(
        `/api/workspace/projects/${encodeURIComponent(managedProject.projectId)}/rollback`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ versionId: v.versionId }),
        }
      );
      await readJsonResponse(res, 'Error restaurando versión.');
      await onRefresh(filter);
      await onRefreshBackups();
      await loadManagedDetails(managedProject.projectId);
      await fetchAllProjectRecords();
      onStatusMessage?.(`Proyecto restaurado a v${v.versionNumber} (con snapshot pre_rollback)`);
    } catch (err: unknown) {
      await onAlert('Rollback', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteResearchItem = async (researchId: string) => {
    if (!managedProject) return;
    try {
      const res = await apiFetch(
        `/api/research/projects/${encodeURIComponent(managedProject.projectId)}/research/${encodeURIComponent(researchId)}`,
        { method: 'DELETE' }
      );
      await readJsonResponse(res, 'Error eliminando investigación.');
      await loadManagedDetails(managedProject.projectId);
    } catch (err: unknown) {
      await onAlert('Investigación', err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenFile = async (relPath: string) => {
    try {
      const res = await apiFetch(
        `/api/workspace/file?path=${encodeURIComponent(relPath)}`
      );
      const data = await readJsonResponse<{ content: string }>(
        res,
        'No se pudo abrir.'
      );
      setCurrentFile(relPath);
      setEditorText(data.content);
      setSavedText(data.content);
    } catch (err: unknown) {
      await onAlert(
        'Archivo',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const handleCreateFile = async () => {
    if (!activePath) {
      await onAlert('MINATO Beta', 'Selecciona o crea primero un proyecto.');
      return;
    }
    const rel = await onPrompt(
      'Nuevo archivo',
      'Ruta relativa dentro del proyecto:'
    );
    if (!rel || !rel.trim()) return;
    const cleanRel = rel.trim();
    const ok = await onConfirm(
      'Confirmar creación',
      `¿Crear el archivo?\n\n${cleanRel}`,
      'info'
    );
    if (!ok) return;

    try {
      const approvalToken = await requestServerApproval(
        'workspace_file_create',
        { path: cleanRel, content: '' }
      );
      const res = await apiFetch('/api/workspace/file/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: cleanRel, content: '', approvalToken }),
      });
      await readJsonResponse(res, 'Error creando archivo.');
      setCurrentFile(cleanRel);
      setEditorText('');
      setSavedText('');
      await onRefresh(filter);
    } catch (err: unknown) {
      await onAlert('Error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveFile = async () => {
    if (!currentFile) return;
    const ok = await onConfirm(
      'Confirmar modificación',
      `¿Crear una copia de seguridad y modificar?\n\n${currentFile}`,
      'warning'
    );
    if (!ok) return;

    try {
      const approvalToken = await requestServerApproval(
        'workspace_file_save',
        { path: currentFile, content: editorText }
      );
      const res = await apiFetch('/api/workspace/file/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: currentFile,
          content: editorText,
          approvalToken,
        }),
      });
      const data = await readJsonResponse<{ backup?: string }>(
        res,
        'Error guardando archivo.'
      );
      setSavedText(editorText);
      await onAlert('MINATO Beta', `Archivo guardado.\nBackup:\n${data.backup}`);
      await onRefresh(filter);
      await onRefreshBackups();
    } catch (err: unknown) {
      await onAlert('Error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleGit = async (cmd: string) => {
    if (!activePath) {
      await onAlert('Git', 'Selecciona o crea primero un proyecto.');
      return;
    }
    try {
      const approvalToken = await requestServerApproval('agent_command', {
        command: cmd,
      });
      const res = await apiFetch('/api/agent/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd, approvalToken }),
      });
      const data = await readJsonResponse<{ stdout?: string; stderr?: string }>(
        res,
        'Error git.'
      );
      const out = (data.stdout || data.stderr || '(sin cambios)').trim();
      await onAlert(cmd, out.slice(0, 3500));
    } catch (err: unknown) {
      await onAlert('Git', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const renderNodes = (nodes: TreeNode[], depth = 0): React.ReactNode =>
    nodes.map((node) => {
      if (!node.isFile) {
        const isCollapsed = !filter.trim() && collapsedDirs.has(node.path);
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              style={{ paddingLeft: `${10 + depth * 14}px` }}
              className="flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-[12.5px] text-slate-300 hover:bg-slate-800/50"
            >
              {isCollapsed ? (
                <ChevronRight size={13} className="shrink-0 text-slate-500" />
              ) : (
                <ChevronDown size={13} className="shrink-0 text-slate-500" />
              )}
              <Folder size={13} className="shrink-0 text-sky-400" />
              <span className="truncate">{node.name}</span>
            </button>
            {!isCollapsed && renderNodes(node.children, depth + 1)}
          </div>
        );
      }
      const selected = currentFile === node.path;
      return (
        <button
          key={node.path}
          type="button"
          onClick={() => handleOpenFile(node.path)}
          style={{ paddingLeft: `${26 + depth * 14}px` }}
          className={`flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-[12.5px] ${
            selected
              ? 'bg-indigo-500/20 font-medium text-slate-100'
              : 'text-slate-400 hover:bg-slate-800/50 hover:text-slate-200'
          }`}
        >
          <FileCode2 size={13} className="shrink-0 text-indigo-400" />
          <span className="truncate">{node.name}</span>
        </button>
      );
    });

  return (
    <div className="surface-canvas flex h-full min-h-0 flex-col">
      {/* Hidden ZIP import input */}
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleImportZip(f);
        }}
      />

      {/* Top Proyectos Hub Sub-bar */}
      <div className="surface-panel flex flex-wrap items-center justify-between gap-3 border-b px-5 py-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setHubView('hub')}
            className={`btn-base py-1.5 text-[12px] ${
              hubView === 'hub' ? 'btn-primary' : ''
            }`}
          >
            <Folder size={13} />
            Proyectos ({allRecords.filter((p) => !p.deletedAt).length})
          </button>
          <button
            type="button"
            onClick={() => setHubView('explorer')}
            className={`btn-base py-1.5 text-[12px] ${
              hubView === 'explorer' ? 'btn-primary' : ''
            }`}
          >
            <Code2 size={13} />
            Explorador y Editor
          </button>
          <button
            type="button"
            onClick={() => {
              if (!managedProjectId && activeProjectId) {
                setManagedProjectId(activeProjectId);
              }
              setHubView('manage');
            }}
            className={`btn-base py-1.5 text-[12px] ${
              hubView === 'manage' ? 'btn-primary' : ''
            }`}
          >
            <History size={13} />
            Administrar y Versiones
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busyAction}
            onClick={() => zipInputRef.current?.click()}
            className="btn-base py-1.5 text-[12px]"
          >
            <Upload size={13} />
            Importar ZIP
          </button>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="btn-base btn-primary py-1.5 text-[12px]"
          >
            <FolderPlus size={13} />
            Nuevo proyecto
          </button>
        </div>
      </div>

      {/* HUB VIEW */}
      {hubView === 'hub' && (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto max-w-6xl space-y-4">
            {/* Search, Scope Tabs & Filters */}
            <div className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {(['active', 'archived', 'trashed'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setScopeTab(tab)}
                    className={`rounded-md border px-2.5 py-1 text-[12px] font-medium transition-colors ${
                      scopeTab === tab
                        ? 'border-sky-400/40 bg-sky-500/15 text-sky-200'
                        : 'border-transparent text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                    }`}
                  >
                    {tab === 'active'
                      ? 'Activos'
                      : tab === 'archived'
                        ? 'Archivados'
                        : 'Papelera'}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search
                    size={13}
                    className="pointer-events-none absolute top-2.5 left-2.5 text-slate-500"
                  />
                  <input
                    type="text"
                    value={projectSearch}
                    onChange={(e) => setProjectSearch(e.target.value)}
                    placeholder="Buscar proyectos o stack..."
                    className="field-input w-52 py-1.5 pl-8 text-[12px]"
                  />
                </div>
                <select
                  value={typeFilter}
                  onChange={(e) =>
                    setTypeFilter(e.target.value as ProjectType | 'all')
                  }
                  aria-label="Filtrar por tipo"
                  className="field-input py-1.5 text-[12px]"
                >
                  <option value="all">Todos los tipos</option>
                  {PROJECT_TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <select
                  value={statusFilter}
                  onChange={(e) =>
                    setStatusFilter(e.target.value as ProjectStatus | 'all')
                  }
                  aria-label="Filtrar por estado"
                  className="field-input py-1.5 text-[12px]"
                >
                  <option value="all">Todos los estados</option>
                  {PROJECT_STATUSES.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
                <select
                  value={sortBy}
                  onChange={(e) =>
                    setSortBy(e.target.value as 'recent' | 'name' | 'errors')
                  }
                  aria-label="Ordenar proyectos"
                  className="field-input py-1.5 text-[12px]"
                >
                  <option value="recent">Más recientes</option>
                  <option value="name">Nombre A-Z</option>
                  <option value="errors">Con errores primero</option>
                </select>
              </div>
            </div>

            {filteredProjects.length === 0 ? (
              <div className="surface-panel flex flex-col items-center justify-center rounded-xl border border-dashed p-12 text-center">
                <Folder size={28} className="mb-3 text-slate-600" />
                <h3 className="text-[14px] font-semibold text-slate-200">
                  {scopeTab === 'active'
                    ? 'No hay proyectos que coincidan'
                    : scopeTab === 'archived'
                      ? 'Sin proyectos archivados'
                      : 'La papelera está vacía'}
                </h3>
                <p className="mt-1 max-w-md text-[12.5px] text-slate-400">
                  Crea un proyecto estructurado con plantilla, importa un ZIP o ajusta los filtros de búsqueda.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {filteredProjects.map((proj) => {
                  const isCurrent = proj.path === activePath;
                  const linkedConvCount = conversations.filter(
                    (c) => !c.deletedAt && c.projectId === proj.projectId
                  ).length;
                  return (
                    <article
                      key={proj.projectId}
                      className={`surface-panel flex flex-col justify-between gap-3 rounded-xl border p-4 transition-colors ${
                        isCurrent
                          ? 'border-sky-400/50 bg-indigo-500/5'
                          : 'hover:border-slate-700'
                      }`}
                    >
                      <div className="space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <h3 className="truncate text-[14.5px] font-semibold text-slate-100">
                                {proj.name}
                              </h3>
                              {isCurrent && (
                                <span className="shrink-0 rounded border border-sky-400/40 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300">
                                  Activo
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                              <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-slate-300">
                                {proj.projectType}
                              </span>
                              <span>{proj.status}</span>
                              <span>· v{proj.versionCount || 1}</span>
                              {linkedConvCount > 0 && (
                                <span>· {linkedConvCount} chat(s)</span>
                              )}
                            </div>
                          </div>

                          <span className="shrink-0 font-mono text-[10.5px] text-slate-500">
                            {formatDateShort(proj.updatedAt)}
                          </span>
                        </div>

                        {proj.description && (
                          <p className="line-clamp-2 text-[12.5px] text-slate-300">
                            {proj.description}
                          </p>
                        )}
                        {proj.goal && (
                          <p className="line-clamp-1 text-[11.5px] text-slate-400">
                            Objetivo: {proj.goal}
                          </p>
                        )}
                        {proj.techStack.length > 0 && (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {proj.techStack.slice(0, 6).map((tag) => (
                              <span
                                key={tag}
                                className="rounded border border-slate-800 bg-slate-900/80 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-400"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Quick Actions */}
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-hairline)] pt-3">
                        {!proj.deletedAt ? (
                          <>
                            <button
                              type="button"
                              onClick={async () => {
                                await activateProject(proj);
                                await onOpenInGlobalChat?.(proj.path);
                              }}
                              className="btn-base btn-primary px-2.5 py-1 text-[11.5px]"
                            >
                              <Network size={12} />
                              Abrir en Chat Global
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                await activateProject(proj);
                                await onOpenInLiveStudio?.(proj.path);
                              }}
                              className="btn-base px-2.5 py-1 text-[11.5px] text-sky-300"
                            >
                              <Code2 size={12} />
                              Abrir en Live Studio
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                await activateProject(proj);
                                setHubView('explorer');
                              }}
                              className="btn-base px-2.5 py-1 text-[11.5px]"
                            >
                              Ver
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setManagedProjectId(proj.projectId);
                                setHubView('manage');
                              }}
                              className="btn-base px-2.5 py-1 text-[11.5px]"
                            >
                              Administrar
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDuplicateProject(proj)}
                              title="Duplicar proyecto"
                              className="btn-base btn-ghost p-1.5 text-slate-400 hover:text-slate-200"
                            >
                              <Copy size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleExportZip(proj)}
                              title="Exportar ZIP"
                              className="btn-base btn-ghost p-1.5 text-slate-400 hover:text-sky-300"
                            >
                              <Download size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleArchiveToggle(proj)}
                              title={proj.archived ? 'Desarchivar' : 'Archivar'}
                              className="btn-base btn-ghost p-1.5 text-slate-400 hover:text-amber-300"
                            >
                              <Archive size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleTrashProject(proj)}
                              title="Mover a papelera"
                              className="btn-base btn-ghost p-1.5 text-slate-400 hover:text-rose-400"
                            >
                              <Trash2 size={13} />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => handleRestoreProject(proj)}
                              className="btn-base px-2.5 py-1 text-[11.5px] text-emerald-300"
                            >
                              <RotateCcw size={12} />
                              Restaurar
                            </button>
                            <button
                              type="button"
                              onClick={() => handlePermanentDeleteProject(proj)}
                              className="btn-base btn-danger px-2.5 py-1 text-[11.5px]"
                            >
                              <Trash2 size={12} />
                              Eliminar definitivo
                            </button>
                          </>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* MANAGE / VERSIONS / RESEARCH / ACTIVITY VIEW */}
      {hubView === 'manage' && (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {!managedProject ? (
            <div className="mx-auto max-w-2xl rounded-xl border border-dashed border-slate-800 p-8 text-center text-[13px] text-slate-400">
              Selecciona o crea un proyecto para administrar su historial, versiones, chats e investigaciones.
            </div>
          ) : (
            <div className="mx-auto max-w-5xl space-y-5">
              <div className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-[16px] font-bold text-slate-100">
                      {managedProject.name}
                    </h2>
                    <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-sky-300">
                      {managedProject.projectType}
                    </span>
                    <span className="text-[12px] text-slate-400">
                      {managedProject.status}
                    </span>
                  </div>
                  <p className="mt-0.5 font-mono text-[11.5px] text-slate-500">
                    {managedProject.path}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={managedProject.projectId}
                    onChange={(e) => setManagedProjectId(e.target.value)}
                    aria-label="Cambiar proyecto administrado"
                    className="field-input py-1.5 text-[12px]"
                  >
                    {allRecords
                      .filter((p) => !p.deletedAt)
                      .map((p) => (
                        <option key={p.projectId} value={p.projectId}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    onClick={async () => {
                      await activateProject(managedProject);
                      await onOpenInGlobalChat?.(managedProject.path);
                    }}
                    className="btn-base btn-primary py-1.5 text-[12px]"
                  >
                    <Network size={13} />
                    Chat Global
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await activateProject(managedProject);
                      await onOpenInLiveStudio?.(managedProject.path);
                    }}
                    className="btn-base py-1.5 text-[12px] text-sky-300"
                  >
                    <Code2 size={13} />
                    Live Studio
                  </button>
                  {onOpenProjectMemory && (
                    <button
                      type="button"
                      onClick={async () => {
                        await activateProject(managedProject);
                        onOpenProjectMemory();
                      }}
                      className="btn-base py-1.5 text-[12px]"
                    >
                      <Brain size={13} />
                      Memoria
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] pb-2">
                {(
                  [
                    { id: 'overview', label: 'Configuración y Metadatos', icon: Edit3 },
                    { id: 'versions', label: `Versiones (${versions.length})`, icon: GitCompare },
                    {
                      id: 'research',
                      label: `Información Universal (${projectResearch.length})`,
                      icon: Globe,
                    },
                    {
                      id: 'chats',
                      label: `Conversaciones (${projectConversations.length})`,
                      icon: MessageSquare,
                    },
                    { id: 'activity', label: 'Panel de Actividad', icon: Activity },
                  ] as const
                ).map((sub) => {
                  const Icon = sub.icon;
                  return (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => setManageSubTab(sub.id)}
                      className={`btn-base py-1.5 text-[12px] ${
                        manageSubTab === sub.id ? 'btn-primary' : ''
                      }`}
                    >
                      <Icon size={13} />
                      {sub.label}
                    </button>
                  );
                })}
              </div>

              {manageSubTab === 'overview' && editMeta && (
                <div className="surface-panel space-y-4 rounded-xl border p-5">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="text-[12px] font-medium text-slate-300">
                        Nombre
                      </label>
                      <input
                        type="text"
                        value={editMeta.name}
                        onChange={(e) =>
                          setEditMeta({ ...editMeta, name: e.target.value })
                        }
                        className="field-input w-full text-[13px]"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label className="text-[12px] font-medium text-slate-300">
                          Tipo
                        </label>
                        <select
                          value={editMeta.projectType}
                          onChange={(e) =>
                            setEditMeta({
                              ...editMeta,
                              projectType: e.target.value as ProjectType,
                            })
                          }
                          className="field-input w-full text-[12.5px]"
                        >
                          {PROJECT_TYPES.map((t) => (
                            <option key={t.value} value={t.value}>
                              {t.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label className="text-[12px] font-medium text-slate-300">
                          Estado
                        </label>
                        <select
                          value={editMeta.status}
                          onChange={(e) =>
                            setEditMeta({
                              ...editMeta,
                              status: e.target.value as ProjectStatus,
                            })
                          }
                          className="field-input w-full text-[12.5px]"
                        >
                          {PROJECT_STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {s}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[12px] font-medium text-slate-300">
                      Descripción
                    </label>
                    <textarea
                      rows={2}
                      value={editMeta.description}
                      onChange={(e) =>
                        setEditMeta({ ...editMeta, description: e.target.value })
                      }
                      className="field-input w-full text-[12.5px]"
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="text-[12px] font-medium text-slate-300">
                        Objetivo técnico / producto
                      </label>
                      <input
                        type="text"
                        value={editMeta.goal}
                        onChange={(e) =>
                          setEditMeta({ ...editMeta, goal: e.target.value })
                        }
                        className="field-input w-full text-[12.5px]"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[12px] font-medium text-slate-300">
                        Stack tecnológico (separado por comas)
                      </label>
                      <input
                        type="text"
                        value={editMeta.techStack}
                        onChange={(e) =>
                          setEditMeta({ ...editMeta, techStack: e.target.value })
                        }
                        className="field-input w-full text-[12.5px]"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[12px] font-medium text-slate-300">
                      Instrucciones personalizadas del proyecto
                    </label>
                    <textarea
                      rows={3}
                      value={editMeta.customInstructions}
                      onChange={(e) =>
                        setEditMeta({
                          ...editMeta,
                          customInstructions: e.target.value,
                        })
                      }
                      placeholder="Reglas arquitectónicas, convenciones o contexto que los agentes deben respetar en este proyecto..."
                      className="field-input w-full text-[12.5px]"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleDuplicateProject(managedProject)}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <Copy size={13} />
                        Duplicar
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportZip(managedProject)}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <Download size={13} />
                        Exportar ZIP
                      </button>
                    </div>
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={handleSaveProjectMeta}
                      className="btn-base btn-primary py-1.5 text-[12.5px]"
                    >
                      <Save size={13} />
                      Guardar cambios del proyecto
                    </button>
                  </div>
                </div>
              )}

              {manageSubTab === 'versions' && (
                <div className="space-y-4">
                  <div className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={diffFrom}
                        onChange={(e) => setDiffFrom(e.target.value)}
                        aria-label="Versión base"
                        className="field-input py-1.5 text-[12px]"
                      >
                        <option value="">Base...</option>
                        {versions.map((v) => (
                          <option key={v.versionId} value={v.versionId}>
                            v{v.versionNumber} · {v.label}
                          </option>
                        ))}
                      </select>
                      <span className="text-[12px] text-slate-500">→</span>
                      <select
                        value={diffTo}
                        onChange={(e) => setDiffTo(e.target.value)}
                        aria-label="Versión destino"
                        className="field-input py-1.5 text-[12px]"
                      >
                        <option value="">Destino...</option>
                        {versions.map((v) => (
                          <option key={v.versionId} value={v.versionId}>
                            v{v.versionNumber} · {v.label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={!diffFrom || !diffTo}
                        onClick={handleCompareVersions}
                        className="btn-base py-1.5 text-[12px]"
                      >
                        <GitCompare size={13} />
                        Comparar
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={handleCreateSnapshot}
                      className="btn-base btn-primary py-1.5 text-[12px]"
                    >
                      <Plus size={13} />
                      Crear snapshot manual
                    </button>
                  </div>

                  {versionDiffs && (
                    <div className="surface-panel rounded-xl border p-4">
                      <div className="mb-2 flex items-center justify-between">
                        <h4 className="text-[12.5px] font-semibold text-sky-300">
                          Diferencias entre versiones ({versionDiffs.length} cambio(s))
                        </h4>
                        <button
                          type="button"
                          onClick={() => setVersionDiffs(null)}
                          className="text-[11.5px] text-slate-400 hover:text-slate-200"
                        >
                          Cerrar
                        </button>
                      </div>
                      {versionDiffs.length === 0 ? (
                        <p className="text-[12px] text-slate-400">
                          Sin diferencias de archivos entre estas versiones.
                        </p>
                      ) : (
                        <ul className="space-y-1 font-mono text-[11.5px]">
                          {versionDiffs.map((d) => (
                            <li key={d.path} className="flex items-center gap-2">
                              <span
                                className={
                                  d.status === 'added'
                                    ? 'text-emerald-400'
                                    : d.status === 'removed'
                                      ? 'text-rose-400'
                                      : 'text-amber-300'
                                }
                              >
                                [{d.status}]
                              </span>
                              <span className="text-slate-200">{d.path}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  <div className="space-y-2">
                    {versions.length === 0 ? (
                      <div className="surface-panel rounded-xl border p-6 text-center text-[12.5px] text-slate-400">
                        Sin instantáneas de versión registradas todavía.
                      </div>
                    ) : (
                      versions.map((v) => (
                        <div
                          key={v.versionId}
                          className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-indigo-300">
                                v{v.versionNumber}
                              </span>
                              <span className="font-medium text-slate-100">
                                {v.label}
                              </span>
                              <span className="rounded border border-slate-700 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                                {v.trigger}
                              </span>
                            </div>
                            <div className="mt-1 text-[11.5px] text-slate-400">
                              {v.summary} · {v.fileCount} archivo(s) · {v.actorName} ·{' '}
                              {formatDateShort(v.createdAt)}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRollbackVersion(v)}
                            className="btn-base py-1.5 text-[12px] text-amber-300"
                          >
                            <RotateCcw size={12} />
                            Restaurar versión
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {manageSubTab === 'research' && (
                <div className="space-y-3">
                  {projectResearch.length === 0 ? (
                    <div className="surface-panel rounded-xl border p-8 text-center text-[13px] text-slate-400">
                      No hay investigaciones de Información Universal guardadas en este proyecto. Usa &quot;Guardar en proyecto&quot; desde Chat IA.
                    </div>
                  ) : (
                    projectResearch.map((item) => (
                      <article
                        key={item.id}
                        className="surface-panel space-y-2 rounded-xl border p-4"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <h4 className="text-[13.5px] font-semibold text-sky-300">
                              {item.query}
                            </h4>
                            <div className="mt-0.5 text-[11px] text-slate-400">
                              {formatDateShort(item.createdAt)} · Motores:{' '}
                              {item.enginesUsed.join(', ') || 'universal'} ·{' '}
                              {item.citations.length} fuente(s)
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleDeleteResearchItem(item.id)}
                            className="btn-base btn-ghost p-1 text-slate-400 hover:text-rose-400"
                            title="Eliminar investigación"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                        <p className="line-clamp-4 whitespace-pre-wrap text-[12px] text-slate-300">
                          {item.findingsMarkdown}
                        </p>
                        {item.citations.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-1">
                            {item.citations.slice(0, 6).map((c) =>
                              /^https?:\/\//i.test(c.url) ? (
                                <a
                                  key={c.id}
                                  href={c.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-0.5 text-[11px] text-sky-300 hover:border-sky-400"
                                >
                                  <span className="max-w-[180px] truncate">
                                    {c.title || c.url}
                                  </span>
                                  <ExternalLink size={10} />
                                </a>
                              ) : null
                            )}
                          </div>
                        )}
                      </article>
                    ))
                  )}
                </div>
              )}

              {manageSubTab === 'chats' && (
                <div className="surface-panel space-y-3 rounded-xl border p-4">
                  <div className="flex items-center justify-between">
                    <h4 className="text-[13px] font-semibold text-slate-200">
                      Conversaciones asociadas al proyecto
                    </h4>
                    {onCreateConversationForProject && (
                      <button
                        type="button"
                        onClick={() =>
                          onCreateConversationForProject(managedProject.projectId)
                        }
                        className="btn-base btn-primary py-1.5 text-[12px]"
                      >
                        <Plus size={12} />
                        Nuevo chat en este proyecto
                      </button>
                    )}
                  </div>
                  {projectConversations.length === 0 ? (
                    <p className="text-[12.5px] text-slate-400">
                      Aún no hay conversaciones vinculadas a este proyecto.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {projectConversations.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => onOpenConversation?.(c.id)}
                          className="flex w-full items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] px-3 py-2 text-left text-[12.5px] hover:border-sky-500/40"
                        >
                          <span className="truncate font-medium text-slate-200">
                            {c.title}
                          </span>
                          <span className="shrink-0 font-mono text-[11px] text-slate-400">
                            {c.message_count} msg · {formatDateShort(c.updated_at)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {manageSubTab === 'activity' && (
                <div className="surface-panel space-y-4 rounded-xl border p-4">
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                      <div className="text-[11px] text-slate-400">Archivos</div>
                      <div className="mt-1 font-mono text-[16px] font-bold text-slate-100">
                        {activitySummary?.fileCount ?? files.length}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                      <div className="text-[11px] text-slate-400">Versiones</div>
                      <div className="mt-1 font-mono text-[16px] font-bold text-sky-300">
                        {activitySummary?.versionCount ?? versions.length}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                      <div className="text-[11px] text-slate-400">Errores</div>
                      <div className="mt-1 font-mono text-[16px] font-bold text-amber-300">
                        {activitySummary?.errorCount ?? managedProject.errorCount}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-input)] p-3">
                      <div className="text-[11px] text-slate-400">Último guardado</div>
                      <div className="mt-1 font-mono text-[11.5px] text-slate-200">
                        {formatDateShort(
                          activitySummary?.lastSavedAt || managedProject.lastSavedAt
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="space-y-1 font-mono text-[11.5px] text-slate-400">
                    {(activitySummary?.recentOperations || operations).map((op, i) => (
                      <div key={i} className="truncate">
                        <span className="text-slate-500">{op.timestamp}</span> ·{' '}
                        <span className="text-slate-200">{op.action}</span> ·{' '}
                        {op.target} · {op.detail}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* EXPLORER & CODE EDITOR VIEW */}
      {hubView === 'explorer' && (
        <div className="flex min-h-0 flex-1">
          {/* Left Explorer */}
          <aside className="surface-panel flex w-72 shrink-0 flex-col border-r">
            <div className="space-y-2.5 border-b border-slate-800/80 p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-semibold text-slate-300">
                  Explorador de proyecto
                </span>
                <button
                  type="button"
                  onClick={() => setCreateOpen(true)}
                  title="Nuevo proyecto"
                  aria-label="Nuevo proyecto"
                  className="btn-base btn-ghost p-1.5 text-sky-400"
                >
                  <FolderPlus size={14} />
                </button>
              </div>

              <select
                value={activePath}
                onChange={(e) => handleSelectProject(e.target.value)}
                aria-label="Seleccionar proyecto autorizado"
                className="field-input w-full py-1.5 text-[12.5px]"
              >
                {projects.length === 0 ? (
                  <option value="">Ningún proyecto activo</option>
                ) : (
                  projects.map((p) => (
                    <option key={p.path} value={p.path}>
                      {p.name}
                    </option>
                  ))
                )}
              </select>

              <input
                type="text"
                value={filter}
                onChange={(e) => handleFilterChange(e.target.value)}
                placeholder="Filtrar archivos..."
                className="field-input w-full py-1.5 text-[12.5px]"
              />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {tree.length === 0 ? (
                <p className="p-3 text-[12.5px] text-slate-500">Sin archivos.</p>
              ) : (
                renderNodes(tree)
              )}
            </div>

            <div className="space-y-2 border-t border-slate-800/80 p-3">
              <button
                type="button"
                onClick={handleCreateFile}
                className="btn-base w-full py-1.5 text-[12px]"
              >
                <Plus size={13} />
                Nuevo archivo
              </button>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => handleGit('git status')}
                  className="btn-base min-w-0 justify-center px-2.5 py-1.5 text-[12px]"
                >
                  <GitBranch size={12} className="shrink-0" />
                  <span className="truncate">Git status</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleGit('git diff')}
                  className="btn-base min-w-0 justify-center px-2.5 py-1.5 text-[12px]"
                >
                  <GitBranch size={12} className="shrink-0" />
                  <span className="truncate">Git diff</span>
                </button>
              </div>
            </div>
          </aside>

          {/* Right Code Editor + Operations Log */}
          <div className="surface-canvas flex min-w-0 flex-1 flex-col">
            <div className="surface-panel flex min-h-12 flex-wrap items-center justify-between gap-3 border-b px-5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-mono text-[13px] font-medium text-sky-300">
                  {currentFile || 'Sin archivo abierto'}
                </span>
                {isDirty && (
                  <>
                    <span className="text-slate-600" aria-hidden="true">
                      ·
                    </span>
                    <span className="shrink-0 text-[12px] font-medium text-amber-400">
                      Sin guardar
                    </span>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onOpenProjectMemory && (
                  <button
                    type="button"
                    onClick={onOpenProjectMemory}
                    className="btn-base py-1.5 text-[12px] text-sky-300"
                  >
                    <Brain size={13} />
                    Memoria proyecto
                  </button>
                )}
                {onOpenRepos && (
                  <button
                    type="button"
                    onClick={onOpenRepos}
                    className="btn-base py-1.5 text-[12px]"
                  >
                    <FolderGit2 size={13} />
                    Repositorios
                  </button>
                )}
                <button
                  type="button"
                  disabled={!editorText.trim()}
                  onClick={() =>
                    onSendSelectionToChat(
                      currentFile || 'fragmento',
                      editorText.trim()
                    )
                  }
                  className="btn-base py-1.5 text-[12px]"
                >
                  <SendToBack size={13} />
                  Enviar al chat
                </button>
                <button
                  type="button"
                  disabled={!currentFile}
                  onClick={handleSaveFile}
                  className="btn-base btn-primary py-1.5 text-[12px]"
                >
                  <Save size={13} />
                  Guardar cambios
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-[3] p-4">
              {currentFile ? (
                <textarea
                  value={editorText}
                  onChange={(e) => setEditorText(e.target.value)}
                  spellCheck={false}
                  className="field-input h-full w-full resize-none bg-[#070a11] p-4 font-mono text-[13px] leading-relaxed [tab-size:2]"
                />
              ) : (
                <div className="flex h-full flex-col items-center justify-center rounded-lg border border-dashed border-slate-800/80 bg-[#070a11]/60 px-6 text-center">
                  <FileCode2 size={24} className="mb-3 text-slate-600" />
                  <h3 className="text-[14px] font-semibold text-slate-300">
                    Ningún archivo abierto
                  </h3>
                  <p className="mt-1.5 max-w-sm text-[13px] text-slate-500">
                    Selecciona cualquier archivo del explorador lateral para inspeccionarlo, editarlo o enviarlo al chat.
                  </p>
                </div>
              )}
            </div>

            <div className="surface-panel border-t px-5 py-3">
              <div className="mb-1.5 text-[12px] font-semibold text-slate-400">
                Registro de operaciones
              </div>
              <div className="h-24 overflow-y-auto font-mono text-[11.5px] leading-relaxed text-slate-400">
                {operations.length === 0 ? (
                  <span className="text-slate-600">
                    Sin operaciones registradas.
                  </span>
                ) : (
                  operations.map((op, i) => (
                    <div key={i} className="truncate">
                      <span className="tabular-nums text-slate-500">
                        {op.timestamp}
                      </span>{' '}
                      · <span className="text-slate-300">{op.action}</span> ·{' '}
                      {op.target} · {op.detail}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* STRUCTURED PROJECT CREATION MODAL */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={handleCreateStructuredProject}
            className="surface-panel w-full max-w-lg space-y-4 rounded-xl border border-slate-700 p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] pb-3">
              <h3 className="text-[15px] font-bold text-slate-100">
                Crear nuevo proyecto en MINATO Beta
              </h3>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="btn-base btn-ghost p-1 text-slate-400"
              >
                <X size={15} />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Nombre del proyecto *
                </label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="mi-app-minato"
                  className="field-input w-full text-[13px]"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Plantilla / Tipo
                </label>
                <select
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as ProjectType)}
                  className="field-input w-full text-[12.5px]"
                >
                  {PROJECT_TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-slate-300">
                Descripción
              </label>
              <input
                type="text"
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Resumen breve de lo que construirá este proyecto"
                className="field-input w-full text-[12.5px]"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Objetivo
                </label>
                <input
                  type="text"
                  value={newGoal}
                  onChange={(e) => setNewGoal(e.target.value)}
                  placeholder="MVP funcional listo para preview"
                  className="field-input w-full text-[12.5px]"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-slate-300">
                  Stack tecnológico
                </label>
                <input
                  type="text"
                  value={newStack}
                  onChange={(e) => setNewStack(e.target.value)}
                  placeholder="TypeScript, React, Express"
                  className="field-input w-full text-[12.5px]"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-slate-300">
                Instrucciones personalizadas (opcional)
              </label>
              <textarea
                rows={2}
                value={newInstructions}
                onChange={(e) => setNewInstructions(e.target.value)}
                placeholder="Convenciones de código, arquitectura o restricciones para los agentes"
                className="field-input w-full text-[12.5px]"
              />
            </div>

            <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] pt-3">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="btn-base py-1.5 text-[12px]"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={creating}
                className="btn-base btn-primary py-1.5 text-[12.5px]"
              >
                <FolderPlus size={13} />
                {creating ? 'Creando...' : 'Crear y activar'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

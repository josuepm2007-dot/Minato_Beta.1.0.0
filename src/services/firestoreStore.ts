import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import type {
  BackupKeyEntry,
  ChatMessage,
  Conversation,
  ProjectRecord,
  ProjectResearchItem,
  ProjectVersionSnapshot,
  ProviderType,
  ResearchCitation,
  ResearchUserMode,
  StudioSettings,
  TaskRecord,
  UploadedAttachment,
} from '../types';
import {
  MAX_BACKUP_KEYS_PER_PROVIDER,
  sanitizeBackupKeys,
  sanitizeClientApiKey,
} from '../utils/providerStorage';

export interface StoredFirestoreProvider {
  id: string;
  name: string;
  type: ProviderType;
  url: string;
  model: string;
  key: string;
  backupKeys: BackupKeyEntry[];
  enabled: boolean;
  priority: number;
}

export interface UserWorkspaceInitProfile {
  selectedProvider: string;
  lastActiveProjectId: string;
  lastActiveProjectPath: string;
  settings: Partial<StudioSettings>;
  isNewUser: boolean;
}

function toIsoString(ts: unknown): string {
  if (ts instanceof Timestamp) {
    return ts.toDate().toISOString();
  }
  if (
    ts &&
    typeof ts === 'object' &&
    'toDate' in ts &&
    typeof (ts as { toDate: () => Date }).toDate === 'function'
  ) {
    return (ts as { toDate: () => Date }).toDate().toISOString();
  }
  if (typeof ts === 'string' && ts.trim()) {
    return ts;
  }
  return new Date().toISOString();
}

function sanitizeFirestoreId(raw: string, fallbackPrefix = 'doc'): string {
  const clean = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_\-]+/g, '_')
    .slice(0, 128);
  return clean || `${fallbackPrefix}_${Date.now()}`;
}

function makeDocId(prefix: string): string {
  const ts = String(Date.now()).padStart(14, '0');
  const rand =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
  return `${prefix}_${ts}_${rand}`;
}

export function providerDocId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return slug || 'custom_provider';
}

export async function ensureUserWorkspaceInitialized(
  user: User
): Promise<UserWorkspaceInitProfile> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      const initialSettings: Partial<StudioSettings> = {
        freeModeOnly: true,
        researchModeDefault: 'auto',
        autoSaveEnabled: true,
        autoSaveDelayMs: 1200,
      };
      await setDoc(ref, {
        ownerId: user.uid,
        email: (user.email || '').slice(0, 254),
        displayName: (user.displayName || '').slice(0, 120),
        selectedProvider: '',
        lastActiveProjectId: '',
        lastActiveProjectPath: '',
        settings: initialSettings,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return {
        selectedProvider: '',
        lastActiveProjectId: '',
        lastActiveProjectPath: '',
        settings: initialSettings,
        isNewUser: true,
      };
    }
    const data = snap.data() || {};
    return {
      selectedProvider:
        typeof data.selectedProvider === 'string' ? data.selectedProvider : '',
      lastActiveProjectId:
        typeof data.lastActiveProjectId === 'string' ? data.lastActiveProjectId : '',
      lastActiveProjectPath:
        typeof data.lastActiveProjectPath === 'string' ? data.lastActiveProjectPath : '',
      settings:
        data.settings && typeof data.settings === 'object'
          ? (data.settings as Partial<StudioSettings>)
          : {},
      isNewUser: false,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function ensureUserProfile(
  user: User
): Promise<{ selectedProvider: string }> {
  const init = await ensureUserWorkspaceInitialized(user);
  return { selectedProvider: init.selectedProvider };
}

export async function saveSelectedProviderPref(
  uid: string,
  selectedProvider: string
): Promise<void> {
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      selectedProvider: selectedProvider.slice(0, 80),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function saveUserWorkspacePrefs(
  uid: string,
  patch: {
    selectedProvider?: string;
    lastActiveProjectId?: string;
    lastActiveProjectPath?: string;
    settings?: Partial<StudioSettings>;
  }
): Promise<void> {
  const path = `users/${uid}`;
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (patch.selectedProvider !== undefined) {
    payload.selectedProvider = patch.selectedProvider.slice(0, 80);
  }
  if (patch.lastActiveProjectId !== undefined) {
    payload.lastActiveProjectId = patch.lastActiveProjectId.slice(0, 128);
  }
  if (patch.lastActiveProjectPath !== undefined) {
    payload.lastActiveProjectPath = patch.lastActiveProjectPath.slice(0, 500);
  }
  if (patch.settings !== undefined) {
    const cleanSettings: Record<string, unknown> = {};
    if (typeof patch.settings.freeModeOnly === 'boolean') {
      cleanSettings.freeModeOnly = patch.settings.freeModeOnly;
    }
    if (typeof patch.settings.defaultMaxRounds === 'number') {
      cleanSettings.defaultMaxRounds = Math.max(1, Math.min(5, Math.round(patch.settings.defaultMaxRounds)));
    }
    if (typeof patch.settings.defaultMaxConcurrentAgents === 'number') {
      cleanSettings.defaultMaxConcurrentAgents = Math.max(1, Math.min(32, Math.round(patch.settings.defaultMaxConcurrentAgents)));
    }
    if (typeof patch.settings.defaultAgentTimeoutSec === 'number') {
      cleanSettings.defaultAgentTimeoutSec = Math.max(15, Math.min(180, Math.round(patch.settings.defaultAgentTimeoutSec)));
    }
    if (typeof patch.settings.maxCallsPerRun === 'number') {
      cleanSettings.maxCallsPerRun = Math.max(2, Math.min(250, Math.round(patch.settings.maxCallsPerRun)));
    }
    if (patch.settings.researchModeDefault) {
      cleanSettings.researchModeDefault = patch.settings.researchModeDefault;
    }
    if (typeof patch.settings.autoSaveEnabled === 'boolean') {
      cleanSettings.autoSaveEnabled = patch.settings.autoSaveEnabled;
    }
    if (typeof patch.settings.autoSaveDelayMs === 'number') {
      cleanSettings.autoSaveDelayMs = Math.max(1000, Math.min(30000, Math.round(patch.settings.autoSaveDelayMs)));
    }
    if (Array.isArray(patch.settings.favoriteModels)) {
      cleanSettings.favoriteModels = patch.settings.favoriteModels
        .slice(0, 100)
        .map((m) => String(m).slice(0, 240));
    }
    payload.settings = cleanSettings;
  }
  try {
    await updateDoc(doc(db, 'users', uid), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function listUserConversations(
  uid: string
): Promise<Conversation[]> {
  const path = `users/${uid}/conversations`;
  try {
    const q = query(
      collection(db, 'users', uid, 'conversations'),
      where('ownerId', '==', uid),
      limit(200)
    );
    const snap = await getDocs(q);
    const items: Conversation[] = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        title: String(data.title || 'Nueva conversación'),
        ...(typeof data.projectId === 'string' && data.projectId
          ? { projectId: data.projectId }
          : {}),
        ...(typeof data.customInstructions === 'string' && data.customInstructions
          ? { customInstructions: data.customInstructions }
          : {}),
        ...(typeof data.summary === 'string' && data.summary
          ? { summary: data.summary }
          : {}),
        archived: Boolean(data.archived),
        deletedAt: typeof data.deletedAt === 'string' ? data.deletedAt : null,
        created_at: toIsoString(data.createdAt),
        updated_at: toIsoString(data.updatedAt),
        message_count: Number(data.messageCount || 0),
      };
    });
    return items.sort((a, b) => {
      const cmp = b.updated_at.localeCompare(a.updated_at);
      return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function createUserConversation(
  uid: string,
  title = 'Nueva conversación',
  options?: { projectId?: string; customInstructions?: string }
): Promise<Conversation> {
  const id = makeDocId('conv');
  const path = `users/${uid}/conversations/${id}`;
  const cleanTitle = (title || 'Nueva conversación').trim().slice(0, 120);
  try {
    await setDoc(doc(db, 'users', uid, 'conversations', id), {
      ownerId: uid,
      title: cleanTitle || 'Nueva conversación',
      ...(options?.projectId ? { projectId: options.projectId.slice(0, 128) } : {}),
      ...(options?.customInstructions
        ? { customInstructions: options.customInstructions.slice(0, 8000) }
        : {}),
      archived: false,
      deletedAt: null,
      messageCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    const now = new Date().toISOString();
    return {
      id,
      title: cleanTitle || 'Nueva conversación',
      ...(options?.projectId ? { projectId: options.projectId } : {}),
      ...(options?.customInstructions
        ? { customInstructions: options.customInstructions }
        : {}),
      archived: false,
      deletedAt: null,
      created_at: now,
      updated_at: now,
      message_count: 0,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function renameUserConversation(
  uid: string,
  conversationId: string,
  newTitle: string
): Promise<void> {
  const cleanTitle = newTitle.trim().slice(0, 120);
  if (!cleanTitle) {
    throw new Error('El título de la conversación no puede estar vacío.');
  }
  const path = `users/${uid}/conversations/${conversationId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'conversations', conversationId), {
      title: cleanTitle,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateUserConversation(
  uid: string,
  conversationId: string,
  patch: {
    title?: string;
    projectId?: string;
    customInstructions?: string;
    summary?: string;
    archived?: boolean;
    deletedAt?: string | null;
  }
): Promise<void> {
  const path = `users/${uid}/conversations/${conversationId}`;
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (patch.title !== undefined && patch.title.trim()) {
    payload.title = patch.title.trim().slice(0, 120);
  }
  if (patch.projectId !== undefined) {
    payload.projectId = patch.projectId.slice(0, 128);
  }
  if (patch.customInstructions !== undefined) {
    payload.customInstructions = patch.customInstructions.slice(0, 8000);
  }
  if (patch.summary !== undefined) {
    payload.summary = patch.summary.slice(0, 12000);
  }
  if (patch.archived !== undefined) {
    payload.archived = Boolean(patch.archived);
  }
  if (patch.deletedAt !== undefined) {
    payload.deletedAt = patch.deletedAt ? patch.deletedAt.slice(0, 64) : null;
  }
  try {
    await updateDoc(doc(db, 'users', uid, 'conversations', conversationId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteUserConversation(
  uid: string,
  conversationId: string
): Promise<void> {
  const msgsPath = `users/${uid}/conversations/${conversationId}/messages`;
  try {
    while (true) {
      const q = query(
        collection(db, 'users', uid, 'conversations', conversationId, 'messages'),
        where('ownerId', '==', uid),
        limit(200)
      );
      const snap = await getDocs(q);
      if (snap.empty) break;
      const batch = writeBatch(db);
      for (const m of snap.docs) {
        batch.delete(m.ref);
      }
      await batch.commit();
      if (snap.size < 200) break;
    }
    await deleteDoc(doc(db, 'users', uid, 'conversations', conversationId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, msgsPath);
  }
}

export async function listConversationMessages(
  uid: string,
  conversationId: string
): Promise<ChatMessage[]> {
  const path = `users/${uid}/conversations/${conversationId}/messages`;
  try {
    const q = query(
      collection(db, 'users', uid, 'conversations', conversationId, 'messages'),
      where('ownerId', '==', uid),
      limit(500)
    );
    const snap = await getDocs(q);
    const list: ChatMessage[] = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        conversation_id: conversationId,
        role: data.role === 'assistant' ? 'assistant' : 'user',
        content: String(data.content || ''),
        provider: String(data.provider || ''),
        model: String(data.model || ''),
        created_at: toIsoString(data.createdAt),
        ...(Array.isArray(data.attachments) && data.attachments.length > 0
          ? { attachments: data.attachments as UploadedAttachment[] }
          : {}),
        ...(Array.isArray(data.citations) && data.citations.length > 0
          ? { citations: data.citations as ResearchCitation[] }
          : {}),
        ...(typeof data.researchPlan === 'string' && data.researchPlan
          ? { researchPlan: data.researchPlan }
          : {}),
        ...(typeof data.researchMode === 'string'
          ? { researchMode: data.researchMode as ResearchUserMode }
          : {}),
      };
    });
    return list.sort((a, b) => a.id.localeCompare(b.id));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

function compactAttachmentsForFirestore(
  attachments?: UploadedAttachment[]
): UploadedAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.slice(0, 10).map((a) => ({
    id: String(a.id).slice(0, 80),
    filename: String(a.filename).slice(0, 200),
    size: Number(a.size || 0),
    sha256: String(a.sha256 || '').slice(0, 64),
    formatId: String(a.formatId || 'unknown').slice(0, 64),
    formatName: String(a.formatName || '').slice(0, 120),
    category: String(a.category || 'other').slice(0, 64),
    categoryName: String(a.categoryName || '').slice(0, 120),
    mimeType: String(a.mimeType || '').slice(0, 120),
    detectionMethod: a.detectionMethod,
    supportedLevel: a.supportedLevel,
    validationStatus: a.validationStatus,
    warnings: (a.warnings || []).slice(0, 5).map((w) => String(w).slice(0, 200)),
    errors: (a.errors || []).slice(0, 5).map((e) => String(e).slice(0, 200)),
    metadata: {},
    extractedPreview: String(a.extractedPreview || '').slice(0, 600),
    extractedLength: Number(a.extractedLength || 0),
    hasInlineImage: Boolean(a.hasInlineImage),
  }));
}

function compactCitationsForFirestore(
  citations?: ResearchCitation[]
): Array<Record<string, unknown>> | undefined {
  if (!citations || citations.length === 0) return undefined;
  return citations.slice(0, 25).map((c, idx) => ({
    id: String(c.id || `S${idx + 1}`).slice(0, 32),
    title: String(c.title || c.url || 'Fuente').slice(0, 200),
    url: String(c.url || '').slice(0, 500),
    engine: String(c.engine || 'web').slice(0, 40),
    fetchedAt: String(c.fetchedAt || new Date().toISOString()).slice(0, 64),
    snippet: String(c.snippet || '').slice(0, 400),
    ...(c.publishedAt ? { publishedAt: String(c.publishedAt).slice(0, 64) } : {}),
    ...(c.domain ? { domain: String(c.domain).slice(0, 120) } : {}),
    authoritative: Boolean(c.authoritative),
    isStale: Boolean(c.isStale),
  }));
}

export async function addUserMessage(
  uid: string,
  conversationId: string,
  input: {
    role: 'user' | 'assistant';
    content: string;
    provider?: string;
    model?: string;
    attachments?: UploadedAttachment[];
    citations?: ResearchCitation[];
    researchPlan?: string;
    researchMode?: ResearchUserMode;
  },
  autoTitle?: string
): Promise<ChatMessage> {
  const msgId = makeDocId('msg');
  const path = `users/${uid}/conversations/${conversationId}/messages/${msgId}`;
  const compactAttachments = compactAttachmentsForFirestore(input.attachments);
  const compactCitations = compactCitationsForFirestore(input.citations);
  try {
    const batch = writeBatch(db);
    const msgRef = doc(
      db,
      'users',
      uid,
      'conversations',
      conversationId,
      'messages',
      msgId
    );
    batch.set(msgRef, {
      ownerId: uid,
      conversationId,
      role: input.role,
      content: input.content.slice(0, 200000),
      provider: (input.provider || '').slice(0, 80),
      model: (input.model || '').slice(0, 160),
      ...(compactAttachments ? { attachments: compactAttachments } : {}),
      ...(compactCitations ? { citations: compactCitations } : {}),
      ...(input.researchPlan
        ? { researchPlan: String(input.researchPlan).slice(0, 120) }
        : {}),
      ...(input.researchMode ? { researchMode: input.researchMode } : {}),
      createdAt: serverTimestamp(),
    });

    const convRef = doc(db, 'users', uid, 'conversations', conversationId);
    batch.update(convRef, {
      messageCount: increment(1),
      updatedAt: serverTimestamp(),
      ...(autoTitle ? { title: autoTitle.slice(0, 120) } : {}),
    });

    await batch.commit();
    return {
      id: msgId,
      conversation_id: conversationId,
      role: input.role,
      content: input.content,
      provider: input.provider || '',
      model: input.model || '',
      created_at: new Date().toISOString(),
      ...(compactAttachments ? { attachments: compactAttachments } : {}),
      ...(input.citations ? { citations: input.citations } : {}),
      ...(input.researchPlan ? { researchPlan: input.researchPlan } : {}),
      ...(input.researchMode ? { researchMode: input.researchMode } : {}),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function listUserProjects(uid: string): Promise<ProjectRecord[]> {
  const path = `users/${uid}/projects`;
  try {
    const q = query(
      collection(db, 'users', uid, 'projects'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        projectId: String(data.projectId || d.id),
        ownerUid: uid,
        name: String(data.name || d.id),
        path: String(data.path || ''),
        description: String(data.description || ''),
        goal: String(data.goal || ''),
        projectType: (data.projectType || 'web') as ProjectRecord['projectType'],
        techStack: Array.isArray(data.techStack) ? data.techStack.map(String) : [],
        customInstructions: String(data.customInstructions || ''),
        status: (data.status || 'Nuevo') as ProjectRecord['status'],
        archived: Boolean(data.archived),
        deletedAt: typeof data.deletedAt === 'string' ? data.deletedAt : null,
        createdAt: toIsoString(data.createdAt),
        updatedAt: toIsoString(data.updatedAt),
        lastActivityAt: toIsoString(data.updatedAt),
        lastSavedAt: toIsoString(data.updatedAt),
        versionCount: Number(data.versionCount || 0),
        errorCount: Number(data.errorCount || 0),
        ...(typeof data.lastAgentAction === 'string'
          ? { lastAgentAction: data.lastAgentAction }
          : {}),
        ...(typeof data.lastError === 'string' ? { lastError: data.lastError } : {}),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function upsertUserProject(
  uid: string,
  project: ProjectRecord
): Promise<void> {
  const projectId = sanitizeFirestoreId(project.projectId, 'proj');
  const path = `users/${uid}/projects/${projectId}`;
  const ref = doc(db, 'users', uid, 'projects', projectId);
  try {
    const snap = await getDoc(ref);
    const techStack = (project.techStack || [])
      .slice(0, 20)
      .map((t) => String(t).slice(0, 40));
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        projectId,
        name: (project.name || 'Proyecto').slice(0, 120),
        path: (project.path || '').slice(0, 500),
        description: (project.description || '').slice(0, 2000),
        goal: (project.goal || '').slice(0, 2000),
        projectType: project.projectType || 'web',
        techStack,
        customInstructions: (project.customInstructions || '').slice(0, 12000),
        status: project.status || 'Nuevo',
        archived: Boolean(project.archived),
        deletedAt: project.deletedAt ? String(project.deletedAt).slice(0, 64) : null,
        versionCount: Math.max(0, Math.min(10000, Math.round(project.versionCount || 0))),
        errorCount: Math.max(0, Math.min(100000, Math.round(project.errorCount || 0))),
        ...(project.lastAgentAction
          ? { lastAgentAction: project.lastAgentAction.slice(0, 240) }
          : {}),
        ...(project.lastError
          ? { lastError: project.lastError.slice(0, 500) }
          : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        name: (project.name || 'Proyecto').slice(0, 120),
        description: (project.description || '').slice(0, 2000),
        goal: (project.goal || '').slice(0, 2000),
        projectType: project.projectType || 'web',
        techStack,
        customInstructions: (project.customInstructions || '').slice(0, 12000),
        status: project.status || 'Nuevo',
        archived: Boolean(project.archived),
        deletedAt: project.deletedAt ? String(project.deletedAt).slice(0, 64) : null,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function recordUserProjectVersion(
  uid: string,
  version: ProjectVersionSnapshot
): Promise<void> {
  const projectId = sanitizeFirestoreId(version.projectId, 'proj');
  const versionId = sanitizeFirestoreId(version.versionId, 'ver');
  const path = `users/${uid}/projects/${projectId}/versions/${versionId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'projects', projectId, 'versions', versionId), {
      ownerId: uid,
      projectId,
      versionId,
      versionNumber: Math.max(1, Math.min(10000, Math.round(version.versionNumber || 1))),
      label: (version.label || `v${version.versionNumber}`).slice(0, 160),
      summary: (version.summary || '').slice(0, 600),
      actorName: (version.actorName || 'Usuario').slice(0, 120),
      trigger: version.trigger || 'manual',
      fileCount: Math.max(0, Math.min(5000, Math.round(version.fileCount || 0))),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function saveUserProjectResearch(
  uid: string,
  item: ProjectResearchItem
): Promise<void> {
  const projectId = sanitizeFirestoreId(item.projectId, 'proj');
  const researchId = sanitizeFirestoreId(item.id, 'res');
  const path = `users/${uid}/projects/${projectId}/research/${researchId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'projects', projectId, 'research', researchId), {
      ownerId: uid,
      projectId,
      query: (item.query || 'Investigación').slice(0, 2000),
      plan: (item.plan || 'quick_web').slice(0, 64),
      enginesUsed: (item.enginesUsed || []).slice(0, 15).map((e) => String(e).slice(0, 40)),
      findingsMarkdown: (item.findingsMarkdown || '').slice(0, 100000),
      citations: compactCitationsForFirestore(item.citations) || [],
      staleWarnings: (item.staleWarnings || []).slice(0, 20).map((w) => String(w).slice(0, 500)),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function listUserTasks(uid: string): Promise<TaskRecord[]> {
  const path = `users/${uid}/tasks`;
  try {
    const q = query(
      collection(db, 'users', uid, 'tasks'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        type: 'agent_task',
        title: String(data.title || 'Tarea'),
        status: (data.status || 'completed') as TaskRecord['status'],
        progress: Number(data.progress || 0),
        agentIds: [],
        dependsOn: [],
        startedAt: toIsoString(data.createdAt),
        finishedAt: toIsoString(data.updatedAt),
        resultSummary:
          typeof data.resultSummary === 'string' ? data.resultSummary : undefined,
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveUserTask(
  uid: string,
  task: Pick<TaskRecord, 'id' | 'title' | 'status' | 'progress' | 'resultSummary'> & {
    projectId?: string;
  }
): Promise<void> {
  const taskId = sanitizeFirestoreId(task.id, 'task');
  const path = `users/${uid}/tasks/${taskId}`;
  const ref = doc(db, 'users', uid, 'tasks', taskId);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        ...(task.projectId ? { projectId: sanitizeFirestoreId(task.projectId, 'proj') } : {}),
        title: (task.title || 'Tarea').slice(0, 200),
        status: task.status || 'queued',
        progress: Math.max(0, Math.min(100, Math.round(task.progress || 0))),
        ...(task.resultSummary
          ? { resultSummary: task.resultSummary.slice(0, 4000) }
          : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        status: task.status || 'queued',
        progress: Math.max(0, Math.min(100, Math.round(task.progress || 0))),
        ...(task.resultSummary
          ? { resultSummary: task.resultSummary.slice(0, 4000) }
          : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function listUserProviders(
  uid: string
): Promise<StoredFirestoreProvider[]> {
  const path = `users/${uid}/providers`;
  try {
    const q = query(
      collection(db, 'users', uid, 'providers'),
      where('ownerId', '==', uid),
      limit(50)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      const activeKey = sanitizeClientApiKey(String(data.key || ''));
      const rawBackups = Array.isArray(data.backupKeys)
        ? (data.backupKeys as BackupKeyEntry[])
        : [];
      return {
        id: d.id,
        name: String(data.name || ''),
        type: (data.type || 'auto') as ProviderType,
        url: String(data.url || ''),
        model: String(data.model || ''),
        key: activeKey,
        backupKeys: sanitizeBackupKeys(rawBackups, activeKey),
        enabled: data.enabled !== false,
        priority: Number(data.priority || 100),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveUserProvider(
  uid: string,
  input: {
    name: string;
    oldName?: string;
    type: ProviderType;
    url: string;
    model: string;
    key?: string;
    backupKeys?: BackupKeyEntry[];
    keepExistingKey?: boolean;
    enabled: boolean;
    priority: number;
  }
): Promise<void> {
  const newId = providerDocId(input.name);
  const oldId = input.oldName ? providerDocId(input.oldName) : null;
  const path = `users/${uid}/providers/${newId}`;
  try {
    let existingKey = '';
    let existingUrl = '';
    let existingBackupKeys: BackupKeyEntry[] = [];
    if (oldId && oldId !== newId) {
      const oldRef = doc(db, 'users', uid, 'providers', oldId);
      const oldSnap = await getDoc(oldRef);
      if (oldSnap.exists()) {
        existingUrl = String(oldSnap.data()?.url || '');
        existingKey = sanitizeClientApiKey(String(oldSnap.data()?.key || ''));
        if (Array.isArray(oldSnap.data()?.backupKeys)) {
          existingBackupKeys = oldSnap.data()?.backupKeys as BackupKeyEntry[];
        }
        await deleteDoc(oldRef);
      }
    }

    const ref = doc(db, 'users', uid, 'providers', newId);
    const snap = await getDoc(ref);
    if (snap.exists()) {
      if (!existingUrl) {
        existingUrl = String(snap.data()?.url || '');
      }
      if (!existingKey) {
        existingKey = sanitizeClientApiKey(String(snap.data()?.key || ''));
      }
      if (existingBackupKeys.length === 0 && Array.isArray(snap.data()?.backupKeys)) {
        existingBackupKeys = snap.data()?.backupKeys as BackupKeyEntry[];
      }
    }

    const getOrigin = (raw: string) => {
      try {
        return new URL(raw.trim()).origin.toLowerCase();
      } catch {
        return '';
      }
    };
    const domainChanged = Boolean(
      existingUrl && getOrigin(existingUrl) !== getOrigin(input.url)
    );
    const cleanInputKey = sanitizeClientApiKey(input.key || '');
    const resolvedKey = domainChanged
      ? cleanInputKey
      : input.keepExistingKey && !cleanInputKey
        ? existingKey
        : cleanInputKey || (input.key === undefined ? existingKey : '');

    const rawBackups = domainChanged
      ? input.backupKeys
      : input.backupKeys !== undefined
        ? input.backupKeys
        : existingBackupKeys;
    const cleanBackups = sanitizeBackupKeys(rawBackups, resolvedKey).slice(
      0,
      MAX_BACKUP_KEYS_PER_PROVIDER
    );

    const buildPayload = (backupsToWrite: BackupKeyEntry[]) => ({
      name: input.name.trim().slice(0, 80),
      type: input.type,
      url: input.url.trim().slice(0, 500),
      model: input.model.trim().slice(0, 160),
      key: resolvedKey.slice(0, 500),
      backupKeys: backupsToWrite,
      enabled: Boolean(input.enabled),
      priority: Math.max(1, Math.min(999, Math.round(Number(input.priority) || 100))),
      updatedAt: serverTimestamp(),
    });

    const writeDoc = async (backupsToWrite: BackupKeyEntry[]) => {
      const payload = buildPayload(backupsToWrite);
      if (snap.exists()) {
        const snapData = snap.data();
        if (!snapData?.ownerId || !snapData?.createdAt) {
          await deleteDoc(ref);
          await setDoc(ref, {
            ownerId: uid,
            ...payload,
            createdAt: serverTimestamp(),
          });
        } else {
          await updateDoc(ref, payload);
        }
      } else {
        await setDoc(ref, {
          ownerId: uid,
          ...payload,
          createdAt: serverTimestamp(),
        });
      }
    };

    try {
      await writeDoc(cleanBackups);
    } catch (writeErr: unknown) {
      const msg =
        writeErr instanceof Error ? writeErr.message : String(writeErr);
      const hasExtendedMeta = cleanBackups.some(
        (b) =>
          b.id !== undefined ||
          b.enabled !== undefined ||
          b.priority !== undefined ||
          b.weight !== undefined
      );
      if (
        (msg.includes('permission-denied') ||
          msg.includes('Missing or insufficient permissions')) &&
        (hasExtendedMeta || cleanBackups.length > 10)
      ) {
        const minimalBackups = cleanBackups.slice(0, 10).map((b) => ({
          label: b.label,
          key: b.key,
          exhausted: Boolean(b.exhausted),
        }));
        await writeDoc(minimalBackups);
      } else {
        throw writeErr;
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteUserProvider(
  uid: string,
  name: string
): Promise<void> {
  const id = providerDocId(name);
  const path = `users/${uid}/providers/${id}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'providers', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

import { Router } from 'express';
import multer from 'multer';
import { hashPayload, resolveOwnerUid, verifyApprovalToken } from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import type { ProjectStatus, ProjectType } from '../types.ts';
import {
  backupRestoreSchema,
  parseWithSchema,
  projectCreateSchema,
  projectDuplicateSchema,
  projectRollbackSchema,
  projectUpdateSchema,
  workspaceAuthorizeSchema,
  workspaceFileCreateSchema,
  workspaceFileSaveSchema,
} from '../validation.ts';
import type { WorkspaceManager } from '../workspace.ts';

export function createWorkspaceRouter(
  workspace: WorkspaceManager,
  studioStore?: StudioStore
): Router {
  const router = Router();
  const zipUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  });

  router.get('/workspace', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const active = workspace.getActivePath(ownerUid);
    const files = active ? workspace.listFiles('', active, 500, ownerUid) : [];
    const activeProject = active
      ? workspace.getProjectRecord(active, ownerUid)
      : undefined;
    res.json({
      activePath: active,
      activeProjectId: activeProject?.projectId,
      activeProject,
      projects: workspace.listProjects(ownerUid),
      projectRecords: workspace.listProjectRecords(ownerUid, {
        includeArchived: true,
        includeTrashed: false,
      }),
      files,
      operations: workspace.listOperations(50, ownerUid),
    });
  });

  router.get('/workspace/files', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const q = String(req.query.q || '');
      const projectPath =
        typeof req.query.projectPath === 'string' && req.query.projectPath.trim()
          ? req.query.projectPath.trim()
          : undefined;
      const active = projectPath || workspace.getActivePath(ownerUid);
      const files = active ? workspace.listFiles(q, active, 500, ownerUid) : [];
      res.json({ files });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/workspace/file', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const rel = String(req.query.path || '');
      const projectPath =
        typeof req.query.projectPath === 'string' && req.query.projectPath.trim()
          ? req.query.projectPath.trim()
          : undefined;
      const content = workspace.readFile(rel, projectPath, ownerUid);
      res.json({ path: rel, content });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/workspace/projects', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const includeArchived = req.query.includeArchived !== 'false';
      const includeTrashed = req.query.includeTrashed === 'true';
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const status =
        typeof req.query.status === 'string'
          ? (req.query.status as ProjectStatus | 'all')
          : 'all';
      const projectType =
        typeof req.query.projectType === 'string'
          ? (req.query.projectType as ProjectType | 'all')
          : 'all';
      const records = workspace.listProjectRecords(ownerUid, {
        includeArchived,
        includeTrashed,
        q,
        status,
        projectType,
      });
      res.json({
        activePath: workspace.getActivePath(ownerUid),
        projects: records,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/create', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectCreateSchema, req.body || {});
      const project = workspace.createStructuredProject(parsed, ownerUid);
      studioStore?.updateSettings(
        {
          lastActiveProjectId: project.projectId,
          lastActiveProjectPath: project.path,
        },
        ownerUid
      );
      res.json({
        project,
        activePath: project.path,
        activeProjectId: project.projectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
        files: workspace.listFiles('', project.path, 500, ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/active', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const projectId =
        typeof req.body?.projectId === 'string' ? req.body.projectId.trim() : '';
      const folderPath =
        typeof req.body?.folderPath === 'string' ? req.body.folderPath.trim() : '';
      const record = projectId
        ? workspace.getProjectRecord(projectId, ownerUid)
        : folderPath
          ? workspace.getProjectRecord(folderPath, ownerUid)
          : undefined;
      const targetPath = record?.path || folderPath;
      if (!targetPath) {
        res.status(404).json({ error: 'Proyecto no encontrado.' });
        return;
      }
      const active = workspace.authorizeProject(targetPath, ownerUid);
      const activeRec = workspace.getProjectRecord(active, ownerUid);
      if (activeRec) {
        studioStore?.updateSettings(
          {
            lastActiveProjectId: activeRec.projectId,
            lastActiveProjectPath: activeRec.path,
          },
          ownerUid
        );
      }
      res.json({
        activePath: active,
        activeProjectId: activeRec?.projectId,
        project: activeRec,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
        files: workspace.listFiles('', active, 500, ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.patch('/workspace/projects/:projectId', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectUpdateSchema, req.body || {});
      const project = workspace.updateProjectMetadata(
        req.params.projectId,
        parsed,
        ownerUid
      );
      res.json({
        project,
        activePath: workspace.getActivePath(ownerUid),
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/:projectId/duplicate', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectDuplicateSchema, req.body || {});
      const project = workspace.duplicateProject(
        req.params.projectId,
        parsed.newName || parsed.name,
        ownerUid
      );
      res.json({
        project,
        activePath: workspace.getActivePath(ownerUid),
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
        files: workspace.listFiles('', project.path, 500, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/:projectId/trash', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const project = workspace.trashProject(req.params.projectId, ownerUid);
      res.json({
        project,
        activePath: workspace.getActivePath(ownerUid),
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/:projectId/restore', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const project = workspace.restoreProject(req.params.projectId, ownerUid);
      res.json({
        project,
        activePath: workspace.getActivePath(ownerUid),
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.delete('/workspace/projects/:projectId', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const result = workspace.permanentlyDeleteProject(req.params.projectId, ownerUid);
      res.json({
        ...result,
        activePath: result.nextActivePath,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, {
          includeArchived: true,
          includeTrashed: true,
        }),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/workspace/projects/:projectId/export', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const exported = await workspace.exportProjectZip(req.params.projectId, ownerUid);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${exported.filename}"`
      );
      res.send(exported.buffer);
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/import-zip', (req, res) => {
    zipUpload.single('file')(req, res, async (uploadErr: unknown) => {
      if (uploadErr) {
        res.status(400).json({
          error:
            uploadErr instanceof Error ? uploadErr.message : String(uploadErr),
        });
        return;
      }
      const ownerUid = resolveOwnerUid(req);
      const file = req.file;
      if (!file?.buffer) {
        res.status(400).json({ error: 'Adjunta un archivo ZIP válido.' });
        return;
      }
      try {
        const project = await workspace.importProjectZip(
          file.buffer,
          typeof req.body?.name === 'string' ? req.body.name : undefined,
          {
            description:
              typeof req.body?.description === 'string'
                ? req.body.description
                : undefined,
            projectType:
              typeof req.body?.projectType === 'string'
                ? (req.body.projectType as ProjectType)
                : undefined,
          },
          ownerUid
        );
        res.json({
          project,
          activePath: project.path,
          activeProjectId: project.projectId,
          projects: workspace.listProjects(ownerUid),
          projectRecords: workspace.listProjectRecords(ownerUid, {
            includeArchived: true,
          }),
          files: workspace.listFiles('', project.path, 500, ownerUid),
        });
      } catch (err: unknown) {
        res.status(400).json({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  });

  router.get('/workspace/projects/:projectId/versions', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      res.json({
        versions: workspace.listProjectVersions(req.params.projectId, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/:projectId/versions', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const snapshot = workspace.createProjectVersionSnapshot(
        req.params.projectId,
        {
          label: typeof req.body?.label === 'string' ? req.body.label : undefined,
          summary: typeof req.body?.summary === 'string' ? req.body.summary : undefined,
          actorName: 'Usuario',
          trigger: 'manual',
        },
        ownerUid
      );
      res.json({
        snapshot,
        versions: workspace.listProjectVersions(req.params.projectId, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/workspace/projects/:projectId/versions/diff', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const from = String(req.query.from || '').trim();
      const to = String(req.query.to || '').trim();
      if (!from || !to) {
        res.status(400).json({ error: 'Indica las versiones "from" y "to".' });
        return;
      }
      const diffs = workspace.diffProjectVersions(
        req.params.projectId,
        from,
        to,
        ownerUid
      );
      res.json({ diffs });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/:projectId/rollback', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(projectRollbackSchema, req.body || {});
      const result = workspace.rollbackToVersion(
        req.params.projectId,
        parsed.versionId,
        ownerUid
      );
      res.json({
        ...result,
        versions: workspace.listProjectVersions(req.params.projectId, ownerUid),
        files: workspace.listFiles('', undefined, 500, ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/workspace/projects/:projectId/activity', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      res.json({
        summary: workspace.getProjectActivitySummary(req.params.projectId, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/authorize', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const { folderPath, sandboxName } = parseWithSchema(
        workspaceAuthorizeSchema,
        req.body || {}
      );
      const active = sandboxName
        ? workspace.createSandboxProject(sandboxName, ownerUid)
        : workspace.authorizeProject(folderPath || '', ownerUid);
      const activeRec = workspace.getProjectRecord(active, ownerUid);
      if (activeRec) {
        studioStore?.updateSettings(
          {
            lastActiveProjectId: activeRec.projectId,
            lastActiveProjectPath: activeRec.path,
          },
          ownerUid
        );
      }
      res.json({
        activePath: active,
        activeProjectId: activeRec?.projectId,
        projects: workspace.listProjects(ownerUid),
        projectRecords: workspace.listProjectRecords(ownerUid, { includeArchived: true }),
        files: workspace.listFiles('', active, 500, ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/projects/remove', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const active = workspace.removeProject(
      String(req.body?.folderPath || ''),
      ownerUid
    );
    res.json({
      activePath: active,
      projects: workspace.listProjects(ownerUid),
      files: active ? workspace.listFiles('', active, 500, ownerUid) : [],
      operations: workspace.listOperations(50, ownerUid),
    });
  });

  router.post('/workspace/file/create', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceFileCreateSchema, req.body || {});
      const expectedDigest = hashPayload({
        path: parsed.path,
        content: parsed.content,
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_file_create',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para crear archivo.',
        });
        return;
      }
      workspace.createFile(parsed.path, parsed.content, true, undefined, undefined, ownerUid);
      const activeRec = workspace.getProjectRecord('', ownerUid);
      if (activeRec) {
        workspace.createProjectVersionSnapshot(
          activeRec.projectId,
          {
            label: `Archivo creado: ${parsed.path}`,
            summary: `Archivo creado: ${parsed.path}`,
            actorName: 'Usuario',
            trigger: 'file_edit',
          },
          ownerUid
        );
      }
      res.json({
        ok: true,
        files: workspace.listFiles('', undefined, 500, ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/workspace/file/save', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceFileSaveSchema, req.body || {});
      const expectedDigest = hashPayload({
        path: parsed.path,
        content: parsed.content,
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_file_save',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para guardar archivo.',
        });
        return;
      }
      const result = workspace.saveFile(
        parsed.path,
        parsed.content,
        true,
        undefined,
        undefined,
        ownerUid
      );
      const activeRec = workspace.getProjectRecord('', ownerUid);
      if (activeRec) {
        workspace.createProjectVersionSnapshot(
          activeRec.projectId,
          {
            label: `Editado: ${parsed.path}`,
            summary: `Modificación de archivo ${parsed.path}`,
            actorName: 'Usuario',
            trigger: 'file_edit',
          },
          ownerUid
        );
      }
      res.json({
        ...result,
        files: workspace.listFiles('', undefined, 500, ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/backups', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      res.json({ backups: workspace.listBackups(undefined, false, ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/backups/restore', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(backupRestoreSchema, req.body || {});
      const expectedDigest = hashPayload({ backupId: parsed.backupId });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'backup_restore',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para restaurar backup.',
        });
        return;
      }
      const result = workspace.restoreBackup(parsed.backupId, true, undefined, ownerUid);
      res.json({
        ...result,
        backups: workspace.listBackups(undefined, false, ownerUid),
        files: workspace.listFiles('', undefined, 500, ownerUid),
        operations: workspace.listOperations(50, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return router;
}

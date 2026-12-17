import { Router } from 'express';
import type { CommunityQuotaManager } from '../community/quotaManager.ts';
import type { SpecializedAgentRole } from '../engineering/types.ts';
import {
  buildStructuredExecutionPlan,
  selectAutonomousTeam,
} from '../orchestrator/autonomousDirector.ts';
import type { GlobalOrchestrator } from '../orchestrator.ts';
import type { ProviderRegistry } from '../providers.ts';
import { hashPayload, resolveOwnerUid, verifyApprovalToken } from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import {
  agentProfileUpsertSchema,
  globalChatApplyRunSchema,
  globalChatCancelSchema,
  globalChatLiveNoteSchema,
  globalChatResumeSchema,
  globalChatRunSchema,
  globalSessionUpsertSchema,
  parseWithSchema,
} from '../validation.ts';
import { applyClientProviderConfigsSafe } from './providers.ts';

export function createGlobalChatRouter(
  studioStore: StudioStore,
  providers: ProviderRegistry,
  orchestrator: GlobalOrchestrator,
  communityQuota?: CommunityQuotaManager
): Router {
  const router = Router();

  // --- Agents CRUD ---
  router.get('/agents', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ agents: studioStore.listAgents(ownerUid) });
  });

  router.post('/agents', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(agentProfileUpsertSchema, req.body || {});
      const agent = studioStore.upsertAgent(
        {
          ...parsed,
          specializedRole: parsed.specializedRole as SpecializedAgentRole | undefined,
        },
        ownerUid
      );
      res.json({ agent, agents: studioStore.listAgents(ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.delete('/agents/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const ok = studioStore.deleteAgent(req.params.id, ownerUid);
    if (!ok) {
      res.status(404).json({ error: 'Agente no encontrado.' });
      return;
    }
    res.json({ ok: true, agents: studioStore.listAgents(ownerUid) });
  });

  // --- Global Sessions CRUD ---
  router.get('/global-sessions', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.json({ sessions: studioStore.listGlobalSessions(ownerUid) });
  });

  router.post('/global-sessions', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(globalSessionUpsertSchema, req.body || {});
      const session = studioStore.upsertGlobalSession({ ...parsed, ownerUid });
      res.json({ session, sessions: studioStore.listGlobalSessions(ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.delete('/global-sessions/:id', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const ok = studioStore.deleteGlobalSession(req.params.id, ownerUid);
    if (!ok) {
      res.status(404).json({ error: 'Sesión global no encontrada.' });
      return;
    }
    res.json({ ok: true, sessions: studioStore.listGlobalSessions(ownerUid) });
  });

  // --- Global Chat Live Execution ---
  router.post('/global-chat/stream', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    let parsed: ReturnType<
      typeof parseWithSchema<
        typeof globalChatRunSchema extends import('zod').ZodType<infer T> ? T : never
      >
    >;
    try {
      parsed = parseWithSchema(globalChatRunSchema, req.body || {});
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (
      parsed.coordinationMode === 'manual' &&
      parsed.agentIds.length === 0
    ) {
      res.status(400).json({
        error: 'En modo manual selecciona al menos un agente.',
      });
      return;
    }

    if (Array.isArray(parsed.providerConfigs)) {
      applyClientProviderConfigsSafe(providers, parsed.providerConfigs, ownerUid);
    }

    if (communityQuota) {
      const actorKey = communityQuota.resolveActorKey(req);
      const quotaRes = communityQuota.checkAndConsume(
        actorKey,
        parsed.orchestratorProvider || providers.availableProviders(ownerUid)[0],
        providers,
        1
      );
      if (!quotaRes.allowed) {
        res.status(429).json({
          error: quotaRes.reason || 'Cuota comunitaria temporal alcanzada.',
          communityQuota: quotaRes,
        });
        return;
      }
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const abortController = new AbortController();
    const cancelStream = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    const cancelOnIncompleteReq = () => {
      if (!req.complete) cancelStream();
    };
    req.on('close', cancelOnIncompleteReq);
    req.on('aborted', cancelStream);
    res.on('close', cancelStream);

    const sendEvent = (payload: unknown) => {
      if (res.writableEnded || abortController.signal.aborted) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      for await (const ev of orchestrator.runStream(
        {
          sessionId: parsed.sessionId,
          instruction: parsed.instruction,
          agentIds: parsed.agentIds,
          mode: parsed.mode,
          coordinationMode: parsed.coordinationMode,
          selectionScope: parsed.selectionScope,
          routingProfile: parsed.routingProfile,
          allowWorkspaceWrite: parsed.allowWorkspaceWrite,
          autoSelectAgents: parsed.autoSelectAgents,
          manualOverrides: parsed.manualOverrides,
          maxRounds: parsed.maxRounds,
          orchestratorProvider: parsed.orchestratorProvider,
          orchestratorModel: parsed.orchestratorModel,
          allowPaid: parsed.allowPaid,
          attachmentIds: parsed.attachmentIds,
          documentIds: parsed.documentIds,
          projectPath: parsed.projectPath,
          memoryScopes: parsed.memoryScopes,
          reducedContext: parsed.reducedContext,
          ownerUid,
        },
        abortController.signal
      )) {
        sendEvent(ev);
      }
    } catch (err: unknown) {
      if (!abortController.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        const { isContextOverflowError, diagnoseOverflowComponent } = await import('../contextBudgetManager.ts');
        const overflow = isContextOverflowError(err);
        const diag = overflow ? diagnoseOverflowComponent() : null;
        sendEvent({
          event: 'error',
          error: overflow
            ? `El contexto enviado superó el límite del modelo seleccionado (${diag?.componentLabel}). Puedes continuar con una versión reducida del contexto.`
            : msg,
          contextOverflow: overflow,
          overflowComponent: diag?.componentLabel,
          canRetryReduced: overflow,
        });
      }
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  router.post('/global-chat/routing-preview', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const body = (req.body || {}) as Record<string, unknown>;
      if (Array.isArray(body.providerConfigs)) {
        applyClientProviderConfigsSafe(providers, body.providerConfigs, ownerUid);
      }
      const parsed = parseWithSchema(globalChatRunSchema, {
        ...body,
        instruction:
          typeof body.instruction === 'string' && body.instruction.trim()
            ? body.instruction
            : 'Previsualización de asignación multiagente',
      });
      const allAgents = studioStore.listAgents(ownerUid);
      const requestedAgents = parsed.agentIds
        .map((id) => allAgents.find((a) => a.id === id))
        .filter((a): a is NonNullable<typeof a> => Boolean(a));
      const selectionScope: 'catalog' | 'selected' =
        parsed.selectionScope ||
        (parsed.agentIds.length === 0 ||
        (parsed.coordinationMode === 'auto' && parsed.agentIds.length >= 4)
          ? 'catalog'
          : 'selected');

      const selection = selectAutonomousTeam({
        allAgents,
        instruction: parsed.instruction,
        allowWorkspaceWrite: Boolean(parsed.allowWorkspaceWrite),
        hasAttachments: (parsed.attachmentIds?.length || 0) > 0,
        hasDocuments: (parsed.documentIds?.length || 0) > 0,
        explicitPool: requestedAgents.length > 0 ? requestedAgents : undefined,
        selectionScope,
        coordinationMode:
          parsed.autoSelectAgents === false ? 'manual' : parsed.coordinationMode,
      });

      const routerInstance = orchestrator.getSmartRouter();
      const complexity = {
        level: selection.analysis.complexityLevel,
        recommendedRoles: Array.from(
          new Set(selection.selectedAgents.map((a) => a.role))
        ),
        rationale: selection.analysis.rationale,
      };
      const freeModeOnly = studioStore.getSettings(ownerUid).freeModeOnly;
      const assignments = routerInstance.assignModelsForRun({
        agents: selection.selectedAgents,
        instruction: parsed.instruction,
        coordinationMode: parsed.coordinationMode,
        routingProfile: parsed.routingProfile,
        estimatedContextChars: parsed.instruction.length,
        freeModeOnly,
        allowPaid: Boolean(parsed.allowPaid),
        fallbackProvider:
          parsed.orchestratorProvider ||
          providers.availableProviders(ownerUid)[0] ||
          'Pollinations',
        manualOverrides: parsed.manualOverrides,
        ownerUid,
      });
      const structuredPlan = buildStructuredExecutionPlan({
        instruction: parsed.instruction,
        selection,
      });
      res.json({
        complexity,
        assignments,
        structuredPlan,
        totalCatalogAgents: allAgents.length,
        selectionScope,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/cancel', (req, res) => {
    try {
      const parsed = parseWithSchema(globalChatCancelSchema, req.body || {});
      const cancelled = orchestrator.cancelRun(parsed.runId, parsed.agentId, true);
      res.json({ ok: cancelled });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/pause', (req, res) => {
    try {
      const parsed = parseWithSchema(globalChatCancelSchema, req.body || {});
      const ok = orchestrator.pauseRun(parsed.runId);
      res.json({ ok, paused: ok });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/resume-live', (req, res) => {
    try {
      const parsed = parseWithSchema(globalChatCancelSchema, req.body || {});
      const ok = orchestrator.resumePausedRun(parsed.runId);
      res.json({ ok, paused: false });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/global-chat/runs/:runId/bus', (req, res) => {
    const runId = String(req.params.runId || '').trim();
    const core = orchestrator.getEngineeringCore();
    const structured = core ? core.bus.listForRun(runId) : [];
    const legacy = orchestrator.getMessageBus().listForRun(runId);
    res.json({ runId, messages: structured, legacyMessages: legacy });
  });

  router.get('/global-chat/runs/:runId/report', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const runId = String(req.params.runId || '').trim();
      const formatRaw = String(req.query.format || 'markdown').toLowerCase();
      const format =
        formatRaw === 'json' || formatRaw === 'html' ? formatRaw : 'markdown';
      const report = orchestrator.generateExecutionReport(runId, format, ownerUid);
      res.json({ ok: true, ...report });
    } catch (err: unknown) {
      res.status(404).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/global-chat/runs/:runId/telemetry', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    const runId = String(req.params.runId || '').trim();
    const telemetry = orchestrator.getRunTelemetry(runId, ownerUid);
    if (!telemetry) {
      res.status(404).json({ error: `No existe telemetría para la ejecución ${runId}.` });
      return;
    }
    res.json({ ok: true, telemetry });
  });

  router.get('/global-chat/telemetry/history', (req, res) => {
    const limitRaw = Number(req.query.limit);
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(60, Math.floor(limitRaw))
        : 30;
    res.json({ ok: true, runs: orchestrator.listTelemetryHistory(limit) });
  });

  router.get('/global-chat/telemetry/compare', (req, res) => {
    const currentRunId = String(req.query.currentRunId || '').trim();
    const baselineRunId = String(req.query.baselineRunId || '').trim();
    if (!currentRunId || !baselineRunId) {
      res.status(400).json({
        error: 'Se requieren los parámetros currentRunId y baselineRunId.',
      });
      return;
    }
    try {
      const delta = orchestrator.compareTelemetry(currentRunId, baselineRunId);
      res.json({ ok: true, delta });
    } catch (err: unknown) {
      res.status(404).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/runs/:runId/decision', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const runId = String(req.params.runId || '').trim();
      const decision = String((req.body as { decision?: unknown })?.decision || '').trim();
      if (decision !== 'approved' && decision !== 'rejected') {
        res.status(400).json({ error: 'Decisión inválida: usa approved o rejected.' });
        return;
      }
      const run = orchestrator.findRun(runId, ownerUid);
      if (!run) {
        res.status(404).json({ error: 'Ejecución no encontrada.' });
        return;
      }
      const typedDecision: 'approved' | 'rejected' = decision;
      const updated = {
        ...run,
        engineering: {
          phasesCompleted: run.engineering?.phasesCompleted || ['PLAN'],
          currentPhase: run.engineering?.currentPhase || 'VERIFY',
          ...run.engineering,
          approvalState: typedDecision,
        },
      };
      studioStore.saveGlobalSessionRun(run.sessionId, updated, ownerUid);
      res.json({ ok: true, run: updated });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/resume', async (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    let parsed: ReturnType<
      typeof parseWithSchema<
        typeof globalChatResumeSchema extends import('zod').ZodType<infer T> ? T : never
      >
    >;
    try {
      parsed = parseWithSchema(globalChatResumeSchema, req.body || {});
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (Array.isArray(parsed.providerConfigs)) {
      applyClientProviderConfigsSafe(providers, parsed.providerConfigs, ownerUid);
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const abortController = new AbortController();
    const cancelStream = () => {
      if (!res.writableEnded) abortController.abort();
    };
    const cancelOnIncompleteReq = () => {
      if (!req.complete) cancelStream();
    };
    req.on('close', cancelOnIncompleteReq);
    req.on('aborted', cancelStream);
    res.on('close', cancelStream);

    const sendEvent = (payload: unknown) => {
      if (res.writableEnded || abortController.signal.aborted) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      for await (const ev of orchestrator.resumeFromCheckpoint(
        parsed.runId,
        {
          forceManualResume: parsed.forceManualResume,
          allowPaid: parsed.allowPaid,
          ownerUid,
        },
        abortController.signal
      )) {
        sendEvent(ev);
      }
    } catch (err: unknown) {
      if (!abortController.signal.aborted) {
        sendEvent({
          event: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  router.post('/global-chat/live-note', (req, res) => {
    try {
      const parsed = parseWithSchema(globalChatLiveNoteSchema, req.body || {});
      const note = orchestrator.addLiveNote(parsed.runId, parsed.content);
      if (!note) {
        res.status(404).json({
          error: 'No hay una ejecución activa con ese identificador.',
        });
        return;
      }
      res.json({ ok: true, note });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/global-chat/apply-run', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(globalChatApplyRunSchema, req.body || {});
      const expectedDigest = hashPayload({
        runId: parsed.runId,
        sessionId: parsed.sessionId || '',
        projectPath: parsed.projectPath || '',
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'agent_apply_all',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para aplicar el código.',
        });
        return;
      }
      const result = orchestrator.applyRunCodeToWorkspace({
        runId: parsed.runId,
        sessionId: parsed.sessionId,
        projectPath: parsed.projectPath,
        ownerUid,
      });
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return router;
}

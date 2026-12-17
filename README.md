# MINATO Beta (v3.1.1)

Entorno web multi-proveedor y multi-agente en **TypeScript, React, Vite y Express** para orquestar equipos de agentes de IA en paralelo, gestionar **Proyectos** persistentes, editar y previsualizar código en tiempo real desde **Live Studio**, obtener **Información Universal** en vivo e interactuar con garantías estrictas de aislamiento multiusuario y seguridad.

## Novedades clave en MINATO Beta (v3.1.1)

- **Inicio de sesión inmediato con Google e inicialización idempotente:** al autenticar con Firebase Auth, MINATO Beta intercambia el ID Token RS256 por una sesión HMAC vinculada al UID (`POST /api/auth/firebase`), crea o recupera el perfil, habilita la infraestructura central de proveedores compartidos sin pedir API Keys manuales y restaura el último proyecto activo sin duplicar registros.
- **Persistencia global y guardado automático con indicador de sincronización:** `PersistenceSyncManager` gestiona guardado automático con debounce (`>= 1000 ms`), cola offline en `localStorage` con reintento automático al reconectar y estados reales (`Guardado`, `Guardando...`, `Sin conexión`, `Sincronización pendiente`, `Error al guardar`).
- **Proyectos inteligentes y continuidad Chat Global ↔ Live Studio:** creación estructurada por plantillas, historial de versiones con diff visual, respaldo preventivo `pre_rollback` antes de restaurar, importación/exportación ZIP con validación anti zip-slip, investigaciones guardadas por proyecto y continuidad en vivo del mismo proyecto activo entre Chat Global, Live Studio y Proyectos.
- **Información Universal integrada:** modo dedicado (`Modo IA tradicional` vs `Modo Información Universal`) con TTLs conscientes del tema, revalidación en vivo (`bypassCache`), detección de contradicciones y obsolescencia, citas persistidas y síntesis de respaldo independiente del proveedor sobre la evidencia ya recopilada.
- **Seguridad reforzada:** servidor vinculado a `127.0.0.1` por defecto, validación anti-spoofing de `X-Minato-Uid` / `ownerUid` contra el UID de sesión verificado, reglas Firestore con denegación predeterminada y aislamiento estricto por usuario, protección SSRF/DNS-rebinding (`server/netGuard.ts`), cifrado AES-256-GCM y sandbox estricto en vistas previas de Live Studio.
- **Ecosistema Universal de Proveedores y Rotación Inteligente (`KeyPoolManager`):** infraestructura central compartida + soporte BYOK, hasta 100 claves de respaldo por proveedor, LRU, circuit breakers y cuotas comunitarias justas (`server/community/quotaManager.ts`).
- **Memoria en 3 niveles + Recuperación semántica BM25:** niveles `short_term`, `project` y `long_term` con búsqueda BM25 ponderada por etiquetas, fijado y frescura (`/api/memory/search`).
- **Observabilidad visual y carga diferida:** gráficos SVG integrados, polling consciente de visibilidad de pestaña (`document.hidden`) y carga diferida con `React.lazy` + `Suspense`.

## Arquitectura del proyecto

```text
├── server.ts                         # Entrada Express (127.0.0.1 por defecto, helmet, CSP, /live-preview)
├── server/
│   ├── routes/
│   │   ├── chat.ts                   # Conversaciones, archivos, cuotas comunitarias y /api/chat/stream (SSE)
│   │   ├── globalChat.ts             # Orquestación multiagente universal en Chat Global
│   │   ├── liveStudio.ts             # Estado Live Studio, tokens de preview aislado y diff backups
│   │   ├── providers.ts              # Alta, prueba, health-check batch, reset-health y rotación multi-clave
│   │   ├── studio.ts                 # Settings, comunidad (/api/studio/community-quota), memoria BM25 y scorecards
│   │   ├── engineering.ts            # Workflows, skills, learning, quality gates, worktrees y /extensions
│   │   ├── workspace.ts              # Explorador, lectura/escritura atómica y restauración SHA-256
│   │   └── agent.ts                  # Coding Agent 2.0, terminal controlada y /api/agent/audit
│   ├── community/
│   │   └── quotaManager.ts           # Gestión justa de acceso comunitario vs BYOK y local
│   ├── capabilities/
│   │   ├── webResearch.ts            # Búsqueda por fragmentos en documentos + web_fetch SSRF-safe
│   │   └── toolRegistry.ts           # Capacidades extensibles y preflightchecks
│   ├── engineering/
│   │   └── extensions/registry.ts    # Registro formal de extensiones con manifiestos Zod y SHA-256
│   ├── resilience/
│   │   └── keyEngine.ts              # KeyPoolManager (LRU, pesos, circuit breakers, Retry-After)
│   ├── providers/
│   │   └── adapters.ts               # Adaptadores formales por proveedor + scorecards
│   ├── orchestrator/
│   │   ├── messageBus.ts             # Bus inter-agente y ordenación DAG
│   │   └── contradictions.ts         # Detección de contradicciones técnicas entre agentes
│   ├── providers.ts                  # Registro multi-proveedor (28+ presets), catálogo y cifrado en reposo
│   ├── cryptoVault.ts                # Cifrado AES-256-GCM para secretos almacenados
│   ├── netGuard.ts                   # Guardia SSRF, DNS rebinding, TLS y validación de redirecciones
│   ├── security.ts                   # Sesiones HMAC con TTL, validación Origin/Host y aprobaciones
│   ├── memoryEngine.ts               # Motor de 3 niveles y ranking BM25
│   ├── codeGraph.ts                  # Grafo de dependencias de código (imports 1-hop)
│   ├── usageTracker.ts               # Tokens, latencia, disponibilidad %, coste USD y benchmarks por rol
│   ├── orchestrator.ts               # Supervisor multi-agente paralelo y síntesis central
│   ├── agent.ts                      # Coding Agent y AgentTools con auditoría estructurada
│   ├── workspace.ts                  # WorkspaceManager con aislamiento, symlinks y backups SHA-256
│   ├── media.ts & repos.ts           # Generación multimedia e importación segura de repositorios
│   └── validation.ts                 # Esquemas Zod para validación estricta HTTP
├── src/
│   ├── App.tsx                       # Shell principal, Google Auth, React.lazy + Suspense
│   ├── components/
│   │   ├── DashboardTab.tsx          # Panel principal, acceso comunitario/BYOK y observabilidad
│   │   ├── EngineeringTab.tsx        # Workflows, skills, learning, gates, worktrees y extensiones
│   │   ├── LiveStudioTab.tsx         # Editor + vista previa aislada (+ live-studio/codeUtils.tsx)
│   │   ├── GlobalChatTab.tsx         # Orquestación multiagente (+ global-chat/AgentExecutionCard.tsx)
│   │   ├── ProvidersTab.tsx          # Gestión de proveedores (+ providers/BackupKeysSection.tsx)
│   │   ├── UsageResourcesPanel.tsx   # Gráficos SVG de disponibilidad, latencia, tokens y roles
│   │   ├── MemoryManagerModal.tsx    # Gestor de memoria 3 niveles + búsqueda semántica BM25
│   │   └── ModelsTab.tsx             # Catálogo unificado con favoritos (★) y filtros por tier
│   └── services/firestoreStore.ts    # Persistencia Firestore aislada por UID con reglas estrictas
├── tests/                            # Suites Vitest (seguridad, Firestore, resiliencia, evolución universal)
├── CONTRIBUTING.md                   # Guía para colaboradores, presets y manifiestos de extensión
├── firestore.rules                   # Reglas Firestore validadas por UID, email verificado y schema
├── firebase-blueprint.json           # Esquema declarativo Firestore
└── security_spec.md                  # Especificación de seguridad, fronteras de confianza y Dirty Dozen
```

## Variables de entorno relevantes (`.env.example`)

- `MINATO_ALLOW_EXTERNAL=false`: mantiene el servidor escuchando únicamente en `127.0.0.1` salvo activación explícita.
- `MINATO_ADMIN_SECRET`: secreto administrativo requerido para rutas sensibles cuando se habilita acceso externo o protección administrativa adicional.
- `MINATO_VAULT_SECRET`: clave maestra opcional para cifrado AES-256-GCM de credenciales locales.
- `MINATO_PREVIEW_ORIGIN`: origen dedicado opcional para aislar las vistas previas de Live Studio.
- `MINATO_COMMUNITY_DAILY_LIMIT` / `MINATO_COMMUNITY_RPM`: límites diarios y por minuto aplicables a recursos comunitarios compartidos (no afectan claves BYOK propias ni modelos locales).
- `MINATO_DATA_DIR`: ruta personalizada para almacenamiento local persistente (por defecto `~/.minato`).

## Requisitos y ejecución

```bash
npm install
cp .env.example .env   # opcional
npm run dev            # Inicia Express + Vite en http://127.0.0.1:3000
```

## Verificación, linting y pruebas

```bash
npm test               # Suite completa (seguridad, reglas Firestore, resiliencia y evolución universal)
npm run typecheck      # Verificación TypeScript estricta (tsc --noEmit)
npm run lint:eslint    # ESLint + plugin eslint-plugin-security-rules para firestore.rules
npm run build          # Compilación de producción con chunks lazy (Vite)
```


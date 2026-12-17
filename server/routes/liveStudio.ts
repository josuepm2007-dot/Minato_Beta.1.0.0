import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import express, { Router } from 'express';
import { AgentTools } from '../agent.ts';
import {
  type AuthenticatedRequest,
  extractValidatedHost,
  hashPayload,
  isHttpsRequest,
  issuePreviewToken,
  resolveOwnerUid,
  verifyApprovalToken,
  verifyPreviewToken,
} from '../security.ts';
import type { StudioStore } from '../studioStore.ts';
import type { LiveStudioProjectType, WorkspaceFileEntry } from '../types.ts';
import {
  bundlePreviewModuleWithEsbuild,
  detectProjectRuntime,
  findImplicitPreviewScriptEntry,
  resolveLocalPreviewFile,
  runLiveStudioWorkspaceValidation,
} from '../capabilities/livePreviewValidator.ts';
import {
  liveStudioExecSchema,
  parseWithSchema,
  workspaceAuthorizeSchema,
  workspaceDeleteSchema,
  workspaceFolderCreateSchema,
  workspaceRenameSchema,
} from '../validation.ts';
import type { WorkspaceManager } from '../workspace.ts';

function resolveAuthorizedLiveStudioTarget(
  workspace: WorkspaceManager,
  requestedProjectPath?: unknown,
  ownerUid = 'local'
): string {
  const raw =
    typeof requestedProjectPath === 'string' ? requestedProjectPath.trim() : '';
  if (!raw) {
    return workspace.getActivePath(ownerUid);
  }
  const validated = workspace.validateProjectDir(raw);
  const isKnownProject = workspace
    .listProjects(ownerUid)
    .some((p) => p.path === validated);
  if (!isKnownProject && workspace.getActivePath(ownerUid) !== validated) {
    throw new Error('Proyecto no autorizado para Live Studio.');
  }
  if (workspace.getActivePath(ownerUid) !== validated) {
    workspace.authorizeProject(validated, ownerUid);
  }
  return validated;
}

function buildStateSnapshot(workspace: WorkspaceManager, ownerUid = 'local') {
  const activePath = workspace.getActivePath(ownerUid);
  const files = activePath ? workspace.listFiles('', activePath, 500, ownerUid) : [];
  const runtime = detectProjectRuntime(activePath, files);
  return {
    activePath,
    projectName: activePath ? path.basename(activePath) : '',
    ...runtime,
    projects: workspace.listProjects(ownerUid),
    files,
    attributions: workspace.listAttributions(activePath, ownerUid),
    backups: workspace.listBackups(activePath, false, ownerUid),
    operations: workspace.listOperations(60, ownerUid),
    activityLog: workspace.listActivity(80, ownerUid),
  };
}

function buildPreviewBridgeScript(bridgeNonce: string): string {
  const safeNonceJson = JSON.stringify(String(bridgeNonce || ''));
  return `
<script>
(function () {
  if (window.__minatoPreviewBridgeLoaded) return;
  window.__minatoPreviewBridgeLoaded = true;
  var MINATO_BRIDGE_NONCE = ${safeNonceJson};
  var capturedErrors = [];
  function send(kind, message, detail) {
    try {
      window.parent.postMessage({
        type: 'minato-preview-event',
        nonce: MINATO_BRIDGE_NONCE,
        kind: kind,
        message: String(message || ''),
        detail: detail ? String(detail) : '',
        timestamp: new Date().toISOString()
      }, '*');
    } catch (_e) {}
  }
  function isPageBlank() {
    if (!document.body) return true;
    var hasMediaOrCanvas = document.querySelector('canvas, svg, img, video, iframe');
    if (hasMediaOrCanvas) return false;
    var text = (document.body.innerText || '').trim();
    return text.length === 0;
  }
  function renderErrorOverlay(title, detail) {
    capturedErrors.push({ title: String(title || 'Error'), detail: String(detail || '') });
    var mount = function () {
      if (!document.body) return;
      if (!isPageBlank() && document.getElementById('minato-preview-error-overlay') === null && capturedErrors.length < 2) {
        // Still allow rendering if explicitly fatal and root is empty
        var rootEl = document.getElementById('root') || document.getElementById('app');
        if (rootEl && rootEl.childElementCount > 0) return;
      }
      var existing = document.getElementById('minato-preview-error-overlay');
      if (!existing) {
        existing = document.createElement('div');
        existing.id = 'minato-preview-error-overlay';
        existing.setAttribute('style', [
          'position:fixed',
          'inset:16px',
          'z-index:2147483647',
          'max-width:720px',
          'max-height:calc(100vh - 32px)',
          'margin:auto',
          'overflow:auto',
          'background:#0b1120',
          'color:#e2e8f0',
          'border:1px solid rgba(244,63,94,0.45)',
          'border-radius:12px',
          'padding:16px 18px',
          'font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace',
          'font-size:12px',
          'line-height:1.5',
          'box-shadow:0 20px 50px rgba(0,0,0,0.6)'
        ].join(';'));
        document.body.appendChild(existing);
      }
      var itemsHtml = capturedErrors.slice(0, 6).map(function (item) {
        var t = item.title.replace(/[<>&]/g, function (c) { return ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]); });
        var d = item.detail.replace(/[<>&]/g, function (c) { return ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]); });
        return '<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:rgba(244,63,94,0.12);border:1px solid rgba(244,63,94,0.28)"><div style="color:#fda4af;font-weight:600">' + t + '</div>' + (d ? '<div style="color:#cbd5e1;margin-top:4px;word-break:break-word">' + d + '</div>' : '') + '</div>';
      }).join('');
      existing.innerHTML = '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px"><strong style="color:#fb7185;font-size:13px">Error al iniciar la vista previa</strong><button type="button" id="minato-err-close" style="background:#1e293b;color:#cbd5e1;border:1px solid #334155;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:11px">Ocultar</button></div>' + itemsHtml;
      var btn = document.getElementById('minato-err-close');
      if (btn) btn.onclick = function () { existing.remove(); };
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mount, { once: true });
    } else {
      mount();
    }
  }
  window.__minatoShowPreviewError = function (title, detail) {
    send('error', title + (detail ? ': ' + detail : ''), 'preview-runtime');
    renderErrorOverlay(title, detail);
  };
  window.addEventListener('error', function (ev) {
    if (ev && ev.target && ev.target !== window) {
      var target = ev.target;
      var src = target.src || target.href || '';
      if (src) {
        var msg = 'No se pudo cargar recurso: ' + src;
        send('error', msg, target.tagName || 'resource');
        if (target.tagName === 'SCRIPT') renderErrorOverlay('Error cargando script', src);
        return;
      }
    }
    var errMsg = ev.message || 'Error en tiempo de ejecución';
    var errLoc = (ev.filename || '') + (ev.lineno ? ':' + ev.lineno : '');
    send('error', errMsg, errLoc);
    renderErrorOverlay(errMsg, errLoc);
  }, true);
  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev.reason && ev.reason.message ? ev.reason.message : String(ev.reason || 'Promise rechazada');
    send('error', 'Unhandled Rejection: ' + reason, '');
    renderErrorOverlay('Promesa rechazada sin capturar', reason);
  });
  var origErr = console.error;
  console.error = function () {
    try {
      var args = Array.prototype.slice.call(arguments).map(function (a) {
        if (a instanceof Error) return a.message;
        return typeof a === 'object' ? JSON.stringify(a) : String(a);
      }).join(' ');
      send('error', args, 'console.error');
    } catch (_e) {}
    return origErr.apply(console, arguments);
  };
  var origWarn = console.warn;
  console.warn = function () {
    try {
      var args = Array.prototype.slice.call(arguments).map(function (a) {
        return typeof a === 'object' ? JSON.stringify(a) : String(a);
      }).join(' ');
      send('warn', args, 'console.warn');
    } catch (_e) {}
    return origWarn.apply(console, arguments);
  };
  window.addEventListener('load', function () {
    setTimeout(function () {
      try {
        if (isPageBlank() && capturedErrors.length === 0) {
          send(
            'warn',
            'La vista previa cargó sin contenido visible (#root vacío). Revisa el entrypoint HTML o los errores de consola.',
            'preview-blank'
          );
        }
      } catch (_e) {}
    }, 1500);
  });
})();
</script>
`;
}

function extractRootPackageName(specifier: string): string {
  const clean = specifier.trim();
  if (!clean || clean.startsWith('.') || clean.startsWith('/') || /^(?:https?:|data:|blob:)/i.test(clean)) {
    return '';
  }
  if (clean.startsWith('@')) {
    const parts = clean.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : clean;
  }
  return clean.split('/')[0] || '';
}

function discoverBarePackagesFromCode(codes: string[]): string[] {
  const found = new Set<string>();
  const importRe = /(?:^|[;\n}])\s*(?:import|export)\s*(?:[^"'`;\n]*?\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/gm;
  for (const code of codes) {
    if (!code) continue;
    let m: RegExpExecArray | null;
    while ((m = importRe.exec(code)) !== null) {
      const spec = m[1] || m[2] || '';
      const rootPkg = extractRootPackageName(spec);
      if (rootPkg) found.add(rootPkg);
    }
  }
  return Array.from(found);
}

function buildImportMapTag(
  activeRoot: string,
  html: string,
  fallbackProjectRoot?: string,
  bundledCodes: string[] = []
): string {
  if (/<script[^>]+type\s*=\s*["']importmap["']/i.test(html)) {
    return '';
  }

  let pkgDeps: Record<string, string> = {};
  for (const candidateRoot of [activeRoot, fallbackProjectRoot].filter(Boolean) as string[]) {
    const pkgPath = path.join(candidateRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        dependencies?: Record<string, string>;
      };
      if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
        pkgDeps = { ...pkg.dependencies };
        break;
      }
    } catch {
      // try next root
    }
  }

  const discovered = discoverBarePackagesFromCode(bundledCodes);
  const usesR3f =
    Boolean(pkgDeps['@react-three/fiber'] || pkgDeps['@react-three/drei']) ||
    discovered.includes('@react-three/fiber') ||
    discovered.includes('@react-three/drei');

  const defaultVersions: Record<string, string> = {
    react: usesR3f ? '18.3.1' : '19.0.0',
    'react-dom': usesR3f ? '18.3.1' : '19.0.0',
    three: '0.170.0',
    '@react-three/fiber': '8.17.10',
    '@react-three/drei': '9.117.3',
    'framer-motion': '11.11.17',
    'lucide-react': '0.460.0',
  };

  const deps: Record<string, string> = { ...pkgDeps };
  for (const pkgName of discovered) {
    if (!deps[pkgName]) {
      deps[pkgName] = defaultVersions[pkgName] || 'latest';
    }
  }
  if (deps['react-dom'] && !deps['react']) {
    deps['react'] = deps['react-dom'];
  }
  if (deps['@react-three/fiber'] && !deps['three']) {
    deps['three'] = defaultVersions.three;
  }

  if (Object.keys(deps).length === 0) {
    return '';
  }

  try {
    const imports: Record<string, string> = {};
    const cleanVer = (raw: string | undefined, fallback: string) =>
      (raw || fallback).replace(/^[\^~>=<\s]+/, '') || fallback;

    const reactVer = deps.react ? cleanVer(deps.react, usesR3f ? '18.3.1' : '18.2.0') : '';
    const threeVer = deps.three ? cleanVer(deps.three, '0.158.0') : '';

    if (deps.react) {
      imports['react'] = `https://esm.sh/react@${reactVer}`;
      imports['react/jsx-runtime'] = `https://esm.sh/react@${reactVer}/jsx-runtime`;
      imports['react/jsx-dev-runtime'] = `https://esm.sh/react@${reactVer}/jsx-dev-runtime`;
    }
    if (deps['react-dom']) {
      const rdVer = cleanVer(deps['react-dom'], reactVer || '18.2.0');
      const rdExt = deps.react ? '?external=react' : '';
      imports['react-dom'] = `https://esm.sh/react-dom@${rdVer}${rdExt}`;
      imports['react-dom/client'] = `https://esm.sh/react-dom@${rdVer}/client${rdExt}`;
    }
    if (deps.three) {
      imports['three'] = `https://esm.sh/three@${threeVer}`;
      imports['three/addons/'] = `https://esm.sh/three@${threeVer}/examples/jsm/`;
      imports['three/examples/jsm/'] = `https://esm.sh/three@${threeVer}/examples/jsm/`;
    }
    const allDepNames = Object.keys(deps);
    for (const [name, rawVer] of Object.entries(deps)) {
      if (imports[name]) continue;
      const ver = cleanVer(rawVer, 'latest');
      const externals = allDepNames.filter((depName) => depName !== name);
      const extSuffix = externals.length > 0 ? `?external=${externals.join(',')}` : '';
      imports[name] = `https://esm.sh/${name}@${ver}${extSuffix}`;
    }
    if (Object.keys(imports).length === 0) return '';
    return `<script type="importmap">\n${JSON.stringify({ imports }, null, 2)}\n</script>`;
  } catch {
    return '';
  }
}



function buildEmbeddedScriptLoader(
  codeText: string,
  sourceLabel: string,
  isModule: boolean,
  isDeferred: boolean
): string {
  const b64 = Buffer.from(codeText, 'utf-8').toString('base64');
  const safeLabel = String(sourceLabel || '').replace(/"/g, '&quot;');
  const deferMode = isModule || isDeferred;
  return `<script data-minato-src="${safeLabel}">
(function () {
  try {
    var b64 = ${JSON.stringify(b64)};
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var code = new TextDecoder('utf-8').decode(bytes);
    var executed = false;
    var run = function () {
      if (executed) return;
      executed = true;
      var s = document.createElement('script');
      ${isModule ? "s.type = 'module';" : ''}
      s.setAttribute('data-minato-origin-src', ${JSON.stringify(sourceLabel)});
      s.textContent = code;
      (document.head || document.documentElement).appendChild(s);
    };
    ${
      deferMode
        ? `if (document.readyState === 'loading') {
      document.addEventListener('readystatechange', function onReady() {
        if (document.readyState !== 'loading') {
          document.removeEventListener('readystatechange', onReady);
          run();
        }
      });
      document.addEventListener('DOMContentLoaded', run, { once: true });
    } else {
      run();
    }`
        : 'run();'
    }
  } catch (err) {
    var msg = err && err.message ? err.message : String(err);
    if (window.__minatoShowPreviewError) window.__minatoShowPreviewError('Error cargando script embebido', msg);
    console.error(err);
  }
})();
</script>`;
}

async function rewriteHtmlForPreview(
  workspace: WorkspaceManager,
  rawHtml: string,
  encodedToken: string,
  relDir: string,
  encodedDir: string,
  bridgeNonce: string,
  activeRoot: string,
  isDistEntry: boolean,
  normalizedHtmlRel = '',
  ownerUid = 'local'
): Promise<string> {
  const tokenPrefix = `/live-preview/p/${encodedToken}/`;
  let effectiveProjectRoot = activeRoot;
  if (relDir && relDir !== '.' && relDir !== 'public' && relDir !== 'dist') {
    try {
      const candidateDir = workspace.safePath(relDir, activeRoot, false, ownerUid);
      if (
        fs.existsSync(path.join(candidateDir, 'package.json')) ||
        fs.existsSync(path.join(candidateDir, 'node_modules')) ||
        fs.existsSync(path.join(candidateDir, 'src'))
      ) {
        effectiveProjectRoot = candidateDir;
      }
    } catch {
      // keep activeRoot
    }
  }
  const hasNodeModules = fs.existsSync(path.join(effectiveProjectRoot, 'node_modules'));

  let html = rawHtml.replace(/<base\b[^>]*>/gi, '');

  // Rewrite root-relative src="/..." / href="/..." / poster="/..." so they stay inside the token sandbox
  html = html.replace(
    /(\b(?:src|href|poster)\s*=\s*)(["'])\/(?!\/|live-preview\/)([^"']*)\2/gi,
    (_m, attr, quote, rel) => `${attr}${quote}${tokenPrefix}${rel}${quote}`
  );

  // Strip local modulepreload hints (bundled/embedded directly below, avoids unauthenticated CORS proxy requests)
  html = html.replace(
    /<link\b[^>]*\brel\s*=\s*["']modulepreload["'][^>]*>/gi,
    (tag) => {
      const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      if (hrefMatch && !/^https?:\/\//i.test(hrefMatch[1])) return '';
      return tag;
    }
  );

  // Inline local CSS <link rel="stylesheet"> tags so opaque-origin sandbox iframes never fail crossorigin auth proxies
  let needsTailwindCdn = false;
  html = html.replace(
    /<link\b([^>]*)\brel\s*=\s*["'][^"']*\bstylesheet\b[^"']*["']([^>]*)>/gi,
    (fullTag) => {
      const hrefMatch = fullTag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      if (!hrefMatch) return fullTag;
      const resolved = resolveLocalPreviewFile(
        workspace,
        activeRoot,
        hrefMatch[1],
        relDir,
        encodedToken,
        isDistEntry
      );
      if (!resolved) return fullTag;
      try {
        let cssText = fs
          .readFileSync(resolved.absPath, 'utf-8')
          .replace(/<\/(style)/gi, '\\3c /$1');
        if (/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))/i.test(cssText) && !isDistEntry) {
          needsTailwindCdn = true;
          cssText = cssText.replace(/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))\s*;?/gi, '');
        }
        const safeRel = resolved.relPath.replace(/"/g, '&quot;');
        return `<style data-minato-href="${safeRel}">${cssText}</style>`;
      } catch {
        return fullTag;
      }
    }
  );

  const bundledCodes: string[] = [];
  let mountedLocalScripts = 0;

  // Inline local <script src="..."> tags (with esbuild bundling for local TS/React/CSS modules)
  const scriptMatches = Array.from(
    html.matchAll(/<script\b([^>]*)\bsrc\s*=\s*(["'])([^"']+)\2([^>]*)>\s*<\/script>/gi)
  );
  for (const match of scriptMatches) {
    const fullTag = match[0];
    const attrs = `${match[1] || ''} ${match[4] || ''}`;
    const rawSrc = match[3] || '';
    const isModule = /\btype\s*=\s*["']module["']/i.test(attrs);
    const isDeferred = /\bdefer\b/i.test(attrs);
    const resolved = resolveLocalPreviewFile(
      workspace,
      activeRoot,
      rawSrc,
      relDir,
      encodedToken,
      isDistEntry
    );
    if (!resolved) continue;

    try {
      const scriptExt = path.extname(resolved.absPath).toLowerCase();
      let codeText = fs.readFileSync(resolved.absPath, 'utf-8');
      const hasRelativeImports =
        /(?:^|[;\n}])\s*import\s*(?:[^"'`;\n]+\s+from\s+)?["']\.\.?\//m.test(
          codeText
        ) || /\bimport\s*\(\s*["']\.\.?\//.test(codeText);
      const shouldBundleLocal =
        !isDistEntry || scriptExt !== '.js' || hasRelativeImports;
      if (shouldBundleLocal) {
        const bundled = await bundlePreviewModuleWithEsbuild(
          resolved.absPath,
          effectiveProjectRoot,
          !hasNodeModules
        );
        codeText = bundled.code;
        if (bundled.usesTailwindDirectives) {
          needsTailwindCdn = true;
        }
      }
      bundledCodes.push(codeText);
      mountedLocalScripts += 1;
      const embedded = buildEmbeddedScriptLoader(
        codeText,
        resolved.relPath,
        isModule,
        isDeferred
      );
      html = html.replace(fullTag, () => embedded);
    } catch (err: unknown) {
      mountedLocalScripts += 1;
      const errMsg = err instanceof Error ? err.message : String(err);
      const errFallback = `<script>if(window.__minatoShowPreviewError)window.__minatoShowPreviewError('Error compilando módulo de vista previa',${JSON.stringify(errMsg)});console.error(${JSON.stringify(errMsg)});</script>`;
      html = html.replace(fullTag, () => errFallback);
    }
  }

  // Fallback for HTML shells (e.g. public/index.html with <div id="root"></div> and no <script> tag)
  if (mountedLocalScripts === 0 && !isDistEntry) {
    const implicitEntry = findImplicitPreviewScriptEntry(
      workspace,
      activeRoot,
      normalizedHtmlRel
    );
    if (implicitEntry) {
      const entryRootCandidate = implicitEntry.relPath.includes('/src/')
        ? path.join(activeRoot, implicitEntry.relPath.split('/src/')[0])
        : effectiveProjectRoot;
      const hasEntryNm = fs.existsSync(path.join(entryRootCandidate, 'node_modules'));
      try {
        const bundled = await bundlePreviewModuleWithEsbuild(
          implicitEntry.absPath,
          entryRootCandidate,
          !hasEntryNm
        );
        bundledCodes.push(bundled.code);
        if (bundled.usesTailwindDirectives) {
          needsTailwindCdn = true;
        }
        const embedded = buildEmbeddedScriptLoader(
          bundled.code,
          implicitEntry.relPath,
          true,
          true
        );
        if (/<\/body>/i.test(html)) {
          html = html.replace(/<\/body>/i, () => `${embedded}\n</body>`);
        } else {
          html = `${html}\n${embedded}`;
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errFallback = `<script>if(window.__minatoShowPreviewError)window.__minatoShowPreviewError('Error compilando módulo de vista previa',${JSON.stringify(errMsg)});console.error(${JSON.stringify(errMsg)});</script>`;
        if (/<\/body>/i.test(html)) {
          html = html.replace(/<\/body>/i, () => `${errFallback}\n</body>`);
        } else {
          html = `${html}\n${errFallback}`;
        }
      }
    }
  }

  const importMapTag =
    !isDistEntry && !hasNodeModules
      ? buildImportMapTag(effectiveProjectRoot, html, activeRoot, bundledCodes)
      : '';

  const baseTag = `<base href="${tokenPrefix}${encodedDir}" />`;
  const bridgeScript = buildPreviewBridgeScript(bridgeNonce);
  const tailwindTag =
    needsTailwindCdn && !/cdn\.tailwindcss\.com/i.test(html)
      ? '<script src="https://cdn.tailwindcss.com"></script>'
      : '';
  const headInjection = [baseTag, bridgeScript, importMapTag, tailwindTag]
    .filter(Boolean)
    .join('\n');

  if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head([^>]*)>/i, `<head$1>\n${headInjection}`);
  } else {
    html = `${headInjection}\n${html}`;
  }
  return html;
}


const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.ts': 'application/javascript; charset=utf-8',
  '.tsx': 'application/javascript; charset=utf-8',
  '.jsx': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

export function createLiveStudioRouter(
  workspace: WorkspaceManager,
  _studioStore?: StudioStore
): Router {
  const router = Router();

  router.get('/state', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      res.json(buildStateSnapshot(workspace, ownerUid));
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/events', (req, res) => {
    const ownerUid = resolveOwnerUid(req);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const sendEvent = (payload: unknown) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    sendEvent({ event: 'ready', activePath: workspace.getActivePath(ownerUid) });

    const unsubscribe = workspace.subscribeActivity((ev) => {
      sendEvent({ event: 'activity', activity: ev });
    }, ownerUid);

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 25_000);

    const cleanup = () => {
      clearInterval(keepalive);
      unsubscribe();
      if (!res.writableEnded) {
        res.end();
      }
    };

    req.on('close', cleanup);
    req.on('aborted', cleanup);
  });

  router.get('/search', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const q = String(req.query.q || '');
      const matches = workspace.searchInProject(q, undefined, 120, ownerUid);
      res.json({ query: q, matches });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/diff', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const relPath = String(req.query.path || '').trim();
      const backupId = String(req.query.backupId || '').trim();
      if (!relPath || !backupId) {
        res.status(400).json({ error: 'Se requieren los parámetros path y backupId.' });
        return;
      }
      const backup = workspace.readBackupContent(backupId, undefined, ownerUid);
      let currentContent = '';
      try {
        currentContent = workspace.readFile(relPath, undefined, ownerUid);
      } catch {
        currentContent = '';
      }
      const patch = createTwoFilesPatch(
        `backup:${backup.timestamp}/${backup.relative_path}`,
        `actual:${relPath}`,
        backup.content,
        currentContent
      );
      res.json({
        path: relPath,
        backupId,
        backupTimestamp: backup.timestamp,
        backupContent: backup.content,
        currentContent,
        patch,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/folder/create', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceFolderCreateSchema, req.body || {});
      const expectedDigest = hashPayload({ path: parsed.path });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_folder_create',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para crear carpeta.',
        });
        return;
      }
      const created = workspace.createFolder(parsed.path, true, undefined, undefined, ownerUid);
      res.json({ ok: true, created, ...buildStateSnapshot(workspace, ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/rename', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceRenameSchema, req.body || {});
      const expectedDigest = hashPayload({
        oldPath: parsed.oldPath,
        newPath: parsed.newPath,
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_rename',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para renombrar.',
        });
        return;
      }
      const renamed = workspace.renameEntry(
        parsed.oldPath,
        parsed.newPath,
        true,
        undefined,
        undefined,
        ownerUid
      );
      res.json({ ok: true, ...renamed, ...buildStateSnapshot(workspace, ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/delete', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceDeleteSchema, req.body || {});
      const expectedDigest = hashPayload({ path: parsed.path });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'workspace_delete',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para eliminar.',
        });
        return;
      }
      const deleted = workspace.deleteEntry(parsed.path, true, undefined, undefined, ownerUid);
      res.json({ ok: true, ...deleted, ...buildStateSnapshot(workspace, ownerUid) });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/exec', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(liveStudioExecSchema, req.body || {});
      const expectedDigest = hashPayload({
        action: parsed.action,
        target: parsed.target || '',
      });
      if (
        !verifyApprovalToken(
          parsed.approvalToken,
          'live_studio_exec',
          expectedDigest
        )
      ) {
        res.status(403).json({
          error: 'Aprobación de servidor inválida o expirada para ejecutar en Live Studio.',
        });
        return;
      }

      const activeRoot = workspace.activeRoot(undefined, ownerUid);
      const tools = new AgentTools(activeRoot);
      const result = await tools.runControlledAction(
        parsed.action,
        true,
        parsed.target
      );
      const diag =
        parsed.action === 'diagnostics' ? await tools.analyzeCode(workspace, ownerUid) : null;

      workspace.emitActivity(
        {
          type:
            parsed.action === 'build' || parsed.action === 'typecheck'
              ? 'build'
              : parsed.action === 'tests'
                ? 'tests'
                : 'diagnostics',
          agentName: 'Live Studio',
          status: result.ok ? 'ok' : 'error',
          message: `${parsed.action.toUpperCase()} (${result.ok ? 'OK' : `exit ${result.returncode}`}): ${(result.stderr || result.stdout || '').slice(0, 140)}`,
        },
        ownerUid
      );

      res.json({
        ...result,
        issues: diag?.issues || [],
        snapshot: buildStateSnapshot(workspace, ownerUid),
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/template/web', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const parsed = parseWithSchema(workspaceAuthorizeSchema, req.body || {});
      const name =
        (parsed.sandboxName || '').trim() ||
        `minato-web-${Date.now().toString().slice(-4)}`;
      const projectRoot = workspace.createSandboxProject(name, ownerUid);
      const htmlPath = path.join(projectRoot, 'index.html');
      if (!fs.existsSync(htmlPath)) {
        workspace.createFile(
          'index.html',
          `<!DOCTYPE html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name} · MINATO Beta Live Studio</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body>
    <main class="shell">
      <header class="hero">
        <span class="badge">MINATO Beta · LIVE STUDIO SANDBOX</span>
        <h1>${name}</h1>
        <p>Aplicación web interactiva lista para editar y previsualizar en tiempo real.</p>
      </header>

      <section class="grid">
        <article class="card">
          <h2>Estado interactivo</h2>
          <p class="metric" id="counterValue">0</p>
          <div class="actions">
            <button id="decrementBtn" type="button">-1</button>
            <button id="incrementBtn" type="button" class="primary">+1 Incrementar</button>
          </div>
        </article>

        <article class="card">
          <h2>Registro rápido</h2>
          <form id="noteForm" class="form">
            <input id="noteInput" type="text" placeholder="Escribe una tarea o nota..." required />
            <button type="submit" class="primary">Agregar</button>
          </form>
          <ul id="noteList" class="notes"></ul>
        </article>
      </section>
    </main>
    <script src="./app.js"></script>
  </body>
</html>
`,
          true,
          projectRoot,
          { agentId: 'live-studio', agentName: 'Live Studio', summary: 'Plantilla web inicial' },
          ownerUid
        );
        workspace.createFile(
          'styles.css',
          `:root {
  color-scheme: dark;
  --bg: #080b14;
  --surface: #111827;
  --border: rgba(148, 163, 184, 0.18);
  --accent: #38bdf8;
  --text: #f1f5f9;
  --muted: #94a3b8;
}

* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  font-family: system-ui, -apple-system, sans-serif;
  background: radial-gradient(circle at top, #131b31, var(--bg) 55%);
  color: var(--text);
  padding: 2rem 1.25rem;
}
.shell { max-width: 920px; margin: 0 auto; }
.hero { margin-bottom: 1.5rem; }
.badge {
  display: inline-block;
  padding: 0.25rem 0.6rem;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.06em;
  background: rgba(56, 189, 248, 0.12);
  color: var(--accent);
  border: 1px solid rgba(56, 189, 248, 0.3);
}
h1 { margin: 0.65rem 0 0.35rem; font-size: 1.8rem; }
p { color: var(--muted); line-height: 1.5; }
.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
.card {
  background: rgba(17, 24, 39, 0.88);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 1.25rem;
}
.metric { font-size: 2.5rem; font-weight: 700; color: var(--accent); margin: 0.5rem 0 1rem; }
.actions { display: flex; gap: 0.5rem; }
button {
  cursor: pointer;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: #1e293b;
  color: var(--text);
  padding: 0.5rem 0.9rem;
  font-weight: 600;
}
button.primary {
  background: linear-gradient(135deg, #0284c7, #6366f1);
  border-color: transparent;
}
.form { display: flex; gap: 0.5rem; margin-bottom: 0.85rem; }
input {
  flex: 1;
  min-width: 0;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: #090d18;
  color: var(--text);
  padding: 0.5rem 0.7rem;
}
.notes { list-style: none; padding: 0; margin: 0; display: grid; gap: 0.45rem; }
.notes li {
  background: #0c1222;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.45rem 0.7rem;
  font-size: 0.9rem;
}
`,
          true,
          projectRoot,
          { agentId: 'live-studio', agentName: 'Live Studio', summary: 'Estilos base' },
          ownerUid
        );
        workspace.createFile(
          'app.js',
          `let count = 0;
const counterEl = document.getElementById('counterValue');
document.getElementById('incrementBtn')?.addEventListener('click', () => {
  count += 1;
  if (counterEl) counterEl.textContent = String(count);
});
document.getElementById('decrementBtn')?.addEventListener('click', () => {
  count -= 1;
  if (counterEl) counterEl.textContent = String(count);
});

const noteForm = document.getElementById('noteForm');
const noteInput = document.getElementById('noteInput');
const noteList = document.getElementById('noteList');
noteForm?.addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (!noteInput || !noteList) return;
  const text = noteInput.value.trim();
  if (!text) return;
  const li = document.createElement('li');
  li.textContent = text;
  noteList.prepend(li);
  noteInput.value = '';
});
`,
          true,
          projectRoot,
          { agentId: 'live-studio', agentName: 'Live Studio', summary: 'Lógica cliente' },
          ownerUid
        );
      }
      res.json(buildStateSnapshot(workspace, ownerUid));
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/preview-token', (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const activeRoot = resolveAuthorizedLiveStudioTarget(
        workspace,
        req.body?.projectPath,
        ownerUid
      );
      if (!activeRoot) {
        res.status(404).json({ error: 'No hay proyecto activo para previsualizar.' });
        return;
      }
      const reqEntry =
        typeof req.body?.entry === 'string'
          ? req.body.entry.trim().replace(/^\/+/, '')
          : '';
      const sid = (req as AuthenticatedRequest).minatoSession?.sid || 'session';
      const issued = issuePreviewToken(activeRoot, sid, { ownerUid });
      const files = workspace.listFiles('', activeRoot, 500, ownerUid);
      const runtime = detectProjectRuntime(activeRoot, files);
      const entry = reqEntry || runtime.previewEntry || '';
      const encodedEntry = entry
        ? entry
            .split('/')
            .map((seg: string) => encodeURIComponent(seg))
            .join('/')
        : '';
      const previewOrigin = process.env.MINATO_PREVIEW_ORIGIN?.trim().replace(/\/+$/, '') || '';
      const previewPath = `/live-preview/p/${encodeURIComponent(issued.previewToken)}/${encodedEntry}`;
      const previewUrl = previewOrigin ? `${previewOrigin}${previewPath}` : previewPath;
      res.json({
        previewToken: issued.previewToken,
        bridgeNonce: issued.bridgeNonce,
        expiresAt: issued.expiresAt,
        previewUrl,
        previewEntry: entry,
        projectPath: activeRoot,
        isolatedOrigin: previewOrigin || 'opaque-sandbox',
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/validate', async (req, res) => {
    try {
      const ownerUid = resolveOwnerUid(req);
      const activeRoot = resolveAuthorizedLiveStudioTarget(
        workspace,
        req.body?.projectPath,
        ownerUid
      );
      if (!activeRoot) {
        res.status(404).json({ error: 'No hay proyecto activo para validar.' });
        return;
      }
      const report = await runLiveStudioWorkspaceValidation(workspace, activeRoot);
      res.json({
        ...report,
        projectPath: activeRoot,
      });
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return router;
}

export function createLivePreviewMiddleware(
  workspace: WorkspaceManager
): express.RequestHandler {
  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).send('Método no permitido en vista previa.');
      return;
    }

    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    const secFetchMode = String(req.headers['sec-fetch-mode'] || '').toLowerCase();
    const reqOrigin = String(req.headers.origin || '').trim();
    if (
      secFetchSite === 'cross-site' &&
      secFetchMode === 'cors' &&
      reqOrigin !== 'null'
    ) {
      res.status(403).send('Acceso cross-site bloqueado.');
      return;
    }

    const tokenMatch = String(req.path || '').match(/^\/p\/([^/]+)(\/.*)?$/);
    if (!tokenMatch) {
      res
        .status(401)
        .type('text/plain')
        .send('Se requiere un token de vista previa autenticado.');
      return;
    }

    let rawToken = '';
    try {
      rawToken = decodeURIComponent(tokenMatch[1]);
    } catch {
      res.status(403).type('text/plain').send('Token de vista previa malformado.');
      return;
    }
    const tokenPayloadCheck = verifyPreviewToken(rawToken);
    if (!tokenPayloadCheck.valid || !tokenPayloadCheck.bridgeNonce) {
      res
        .status(403)
        .type('text/plain')
        .send('Token de vista previa inválido, expirado o perteneciente a otro proyecto.');
      return;
    }

    const previewOwnerUid = tokenPayloadCheck.ownerUid || 'local';
    const activeRoot = workspace.getActivePath(previewOwnerUid);
    if (!activeRoot) {
      res.status(404).send('No hay proyecto activo para previsualizar.');
      return;
    }

    const tokenCheck = verifyPreviewToken(rawToken, activeRoot);
    if (!tokenCheck.valid || !tokenCheck.bridgeNonce) {
      res
        .status(403)
        .type('text/plain')
        .send('Token de vista previa inválido, expirado o perteneciente a otro proyecto.');
      return;
    }

    const previewSubPath = tokenMatch[2] || '/';
    const files = workspace.listFiles('', activeRoot, 500, previewOwnerUid);
    const runtime = detectProjectRuntime(activeRoot, files);
    const entryOverride =
      typeof req.query.entry === 'string' ? req.query.entry.trim().replace(/^\/+/, '') : '';
    let reqPath = String(previewSubPath || '/').replace(/^\/+/, '');
    if (!reqPath) {
      if (entryOverride) {
        reqPath = entryOverride;
      } else if (runtime.previewEntry) {
        reqPath = runtime.previewEntry;
      } else {
        res.status(404).type('text/plain').send('El proyecto activo no tiene index.html.');
        return;
      }
    } else if (entryOverride && reqPath === 'index.html') {
      reqPath = entryOverride;
    }

    const isExplicitHtmlRequest = /\.html?$/i.test(reqPath);
    const tryPaths = [reqPath];
    if (
      !isExplicitHtmlRequest &&
      runtime.previewEntry &&
      runtime.previewEntry.includes('/')
    ) {
      const entryDir = path.posix.dirname(runtime.previewEntry);
      if (entryDir && entryDir !== '.' && !reqPath.startsWith(`${entryDir}/`)) {
        tryPaths.push(`${entryDir}/${reqPath}`);
      }
    }
    if (
      !isExplicitHtmlRequest &&
      fs.existsSync(path.join(activeRoot, 'dist', 'index.html')) &&
      !reqPath.startsWith('dist/')
    ) {
      tryPaths.push(`dist/${reqPath}`);
    }
    if (!isExplicitHtmlRequest && !reqPath.startsWith('public/')) {
      tryPaths.push(`public/${reqPath}`);
    }
    if (/\.(ts|tsx|jsx|js)$/i.test(reqPath) === false && !path.extname(reqPath)) {
      tryPaths.push(`${reqPath}.tsx`, `${reqPath}.ts`, `${reqPath}.jsx`, `${reqPath}.js`);
    }

    let resolvedTarget: string | null = null;
    let resolvedRelPath = reqPath;
    for (const candidate of tryPaths) {
      try {
        const candidatePath = workspace.safePath(
          candidate,
          activeRoot,
          false,
          previewOwnerUid
        );
        if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
          resolvedTarget = candidatePath;
          resolvedRelPath = candidate;
          break;
        }
      } catch {
        continue;
      }
    }

    if (!resolvedTarget) {
      res.status(404).type('text/plain').send(`Archivo no encontrado en vista previa: ${reqPath}`);
      return;
    }

    const ext = path.extname(resolvedTarget).toLowerCase();
    const mime = MIME_MAP[ext] || 'application/octet-stream';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const frameAncestorsList = ["'self'"];
    if (process.env.K_SERVICE || process.env.APP_URL?.includes('.run.app')) {
      frameAncestorsList.push(
        'https://aistudio.google.com',
        'https://makersuite.google.com',
        'https://*.corp.google.com',
        'https://*.usercontent.goog',
        'https://*.googleusercontent.com'
      );
    }
    const extraAncestors = process.env.MINATO_FRAME_ANCESTORS?.trim();
    if (extraAncestors) {
      frameAncestorsList.push(extraAncestors);
    }

    const reqHost = extractValidatedHost(
      req.headers['x-forwarded-host'] || req.headers.host
    );
    const appUrlOrigin = (() => {
      const raw = process.env.APP_URL?.trim();
      if (!raw) return '';
      try {
        return new URL(raw).origin;
      } catch {
        return '';
      }
    })();
    const proto =
      isHttpsRequest(req) ||
      (reqHost && appUrlOrigin.startsWith('https://') && appUrlOrigin.includes(reqHost))
        ? 'https'
        : 'http';
    const previewOriginEnv = process.env.MINATO_PREVIEW_ORIGIN?.trim().replace(/\/+$/, '') || '';
    const previewBaseOrigin =
      previewOriginEnv || (reqHost ? `${proto}://${reqHost}` : '');
    const previewScopedSrc = previewBaseOrigin
      ? `${previewBaseOrigin}/live-preview/`
      : '';

    const defaultSources = [
      "'self'",
      previewScopedSrc,
      "'unsafe-inline'",
      "'unsafe-eval'",
      'data:',
      'blob:',
    ].filter(Boolean);
    const scriptSources = [
      "'self'",
      previewScopedSrc,
      "'unsafe-inline'",
      "'unsafe-eval'",
      'data:',
      'blob:',
      'https://cdn.tailwindcss.com',
      'https://unpkg.com',
      'https://cdn.jsdelivr.net',
      'https://esm.sh',
      'https://cdnjs.cloudflare.com',
    ].filter(Boolean);
    const styleSources = [
      "'self'",
      previewScopedSrc,
      "'unsafe-inline'",
      'https:',
    ].filter(Boolean);
    const fontSources = ["'self'", previewScopedSrc, 'data:', 'https:'].filter(
      Boolean
    );
    const connectSources = [
      "'self'",
      previewScopedSrc,
      'data:',
      'blob:',
      'https://esm.sh',
      'https://unpkg.com',
      'https://cdn.jsdelivr.net',
      'https://cdnjs.cloudflare.com',
    ].filter(Boolean);
    const baseUriSources = ["'self'", previewScopedSrc].filter(Boolean);

    res.setHeader(
      'Content-Security-Policy',
      `default-src ${defaultSources.join(' ')}; script-src ${scriptSources.join(' ')}; style-src ${styleSources.join(' ')}; img-src * data: blob:; font-src ${fontSources.join(' ')}; connect-src ${connectSources.join(' ')}; frame-ancestors ${frameAncestorsList.join(' ')}; object-src 'none'; base-uri ${baseUriSources.join(' ')}`
    );

    if (previewOriginEnv) {
      res.setHeader('Access-Control-Allow-Origin', previewOriginEnv);
      res.setHeader('Vary', 'Origin');
    } else if (reqOrigin === 'null') {
      res.setHeader('Access-Control-Allow-Origin', 'null');
      res.setHeader('Vary', 'Origin');
    }

    if (ext === '.html' || ext === '.htm') {
      const rawHtml = fs.readFileSync(resolvedTarget, 'utf-8');
      const normalizedRel = resolvedRelPath.split(path.sep).join('/');
      const relDir = path.posix.dirname(normalizedRel);
      const encodedDir =
        relDir && relDir !== '.'
          ? `${relDir
              .split('/')
              .map((seg) => encodeURIComponent(seg))
              .join('/')}/`
          : '';
      const isDistEntry = normalizedRel === 'dist/index.html' || normalizedRel.startsWith('dist/');
      const html = await rewriteHtmlForPreview(
        workspace,
        rawHtml,
        encodeURIComponent(rawToken),
        relDir,
        encodedDir,
        tokenCheck.bridgeNonce,
        activeRoot,
        isDistEntry,
        normalizedRel,
        previewOwnerUid
      );
      res.type('text/html; charset=utf-8').send(html);
      return;
    }

    if (ext === '.css' && req.headers['sec-fetch-dest'] === 'script') {
      const cssText = fs.readFileSync(resolvedTarget, 'utf-8');
      const jsCssModule = `(function(){var s=document.createElement('style');s.setAttribute('data-minato-css',${JSON.stringify(resolvedRelPath)});s.textContent=${JSON.stringify(cssText)};document.head.appendChild(s);})();export default true;\n`;
      res.type('application/javascript; charset=utf-8').send(jsCssModule);
      return;
    }

    if (ext === '.ts' || ext === '.tsx' || ext === '.jsx' || (ext === '.js' && req.query.bundle === '1')) {
      if (req.query.bundle === '1' && fs.existsSync(path.join(activeRoot, 'node_modules'))) {
        try {
          const bundled = await bundlePreviewModuleWithEsbuild(resolvedTarget, activeRoot);
          res.type('application/javascript; charset=utf-8').send(bundled.code);
          return;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          res
            .status(200)
            .type('application/javascript; charset=utf-8')
            .send(
              `if (window.__minatoShowPreviewError) window.__minatoShowPreviewError('Error compilando módulo de vista previa', ${JSON.stringify(msg)}); console.error(${JSON.stringify(msg)});`
            );
          return;
        }
      }

      try {
        const tsModule = await import('typescript');
        const ts = tsModule.default || tsModule;
        const raw = fs.readFileSync(resolvedTarget, 'utf-8');
        const transpiled = ts.transpileModule(raw, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            jsx: ts.JsxEmit.ReactJSX,
            sourceMap: false,
          },
          reportDiagnostics: true,
          fileName: path.basename(resolvedTarget),
        });
        const firstDiag = transpiled.diagnostics?.[0];
        if (firstDiag) {
          const msg = ts.flattenDiagnosticMessageText(firstDiag.messageText, ' ');
          res
            .status(200)
            .type('application/javascript; charset=utf-8')
            .send(
              `if (window.__minatoShowPreviewError) window.__minatoShowPreviewError(${JSON.stringify(`Error TypeScript en ${resolvedRelPath}`)}, ${JSON.stringify(msg)}); console.error(${JSON.stringify(msg)});`
            );
          return;
        }
        res.type('application/javascript; charset=utf-8').send(transpiled.outputText);
        return;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        res
          .status(200)
          .type('application/javascript; charset=utf-8')
          .send(
            `if (window.__minatoShowPreviewError) window.__minatoShowPreviewError('Error transpilando TypeScript', ${JSON.stringify(msg)}); console.error(${JSON.stringify(msg)});`
          );
        return;
      }
    }

    res.type(mime);
    res.sendFile(resolvedTarget);
  };
}

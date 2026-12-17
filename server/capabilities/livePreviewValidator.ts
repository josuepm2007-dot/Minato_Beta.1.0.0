import fs from 'node:fs';
import path from 'node:path';
import type { LiveStudioProjectType, WorkspaceFileEntry } from '../types.ts';
import type { WorkspaceManager } from '../workspace.ts';
import {
  inspectFileCompleteness,
  verifyCrossModuleCompatibility,
} from '../engineering/incrementalBuilder.ts';
import { inspectProjectDependencies } from './dependencyInspector.ts';
import { validateThreeJsProjectStatic } from './toolRegistry.ts';

export interface ProjectRuntimeDetection {
  projectType: LiveStudioProjectType;
  hasIndexHtml: boolean;
  hasDistIndex: boolean;
  previewEntry: string;
  htmlEntries: string[];
}

export function detectProjectRuntime(
  activeRoot: string,
  files: WorkspaceFileEntry[]
): ProjectRuntimeDetection {
  if (!activeRoot) {
    return {
      projectType: 'empty',
      hasIndexHtml: false,
      hasDistIndex: false,
      previewEntry: '',
      htmlEntries: [],
    };
  }
  const hasDistIndex = fs.existsSync(path.join(activeRoot, 'dist', 'index.html'));
  const hasRootIndex = fs.existsSync(path.join(activeRoot, 'index.html'));
  const hasPublicIndex = fs.existsSync(path.join(activeRoot, 'public', 'index.html'));

  const htmlEntries = files
    .map((f) => f.path)
    .filter((p) => /\.html?$/i.test(p))
    .sort((a, b) => {
      const aIdx = /(?:^|\/)index\.html?$/i.test(a) ? 0 : 1;
      const bIdx = /(?:^|\/)index\.html?$/i.test(b) ? 0 : 1;
      if (aIdx !== bIdx) return aIdx - bIdx;
      const aDepth = a.split('/').length;
      const bDepth = b.split('/').length;
      if (aDepth !== bDepth) return aDepth - bDepth;
      try {
        const aMtime = fs.statSync(path.join(activeRoot, a)).mtimeMs;
        const bMtime = fs.statSync(path.join(activeRoot, b)).mtimeMs;
        if (bMtime !== aMtime) return bMtime - aMtime;
      } catch {
        // ignore stat errors
      }
      return a.localeCompare(b);
    });

  let previewEntry = hasDistIndex
    ? 'dist/index.html'
    : hasRootIndex
      ? 'index.html'
      : hasPublicIndex
        ? 'public/index.html'
        : '';

  if (!previewEntry && htmlEntries.length > 0) {
    const indexCandidates = htmlEntries.filter((p) =>
      /(?:^|\/)index\.html?$/i.test(p)
    );
    const pool = indexCandidates.length > 0 ? indexCandidates : htmlEntries;
    let best = pool[0];
    let bestMtime = 0;
    for (const candidate of pool) {
      try {
        const mtime = fs.statSync(path.join(activeRoot, candidate)).mtimeMs;
        if (mtime > bestMtime) {
          bestMtime = mtime;
          best = candidate;
        }
      } catch {
        // ignore
      }
    }
    previewEntry = best;
  }

  const hasIndexHtml = Boolean(previewEntry);

  if (hasDistIndex) {
    return {
      projectType: 'web-dist',
      hasIndexHtml,
      hasDistIndex,
      previewEntry,
      htmlEntries,
    };
  }

  const hasPkgJson = files.some((f) => f.path === 'package.json');
  const hasTsOrJsx = files.some((f) => /\.(tsx|jsx|ts)$/i.test(f.path));
  if (hasRootIndex && (hasPkgJson || hasTsOrJsx)) {
    return {
      projectType: 'web-vite-ts',
      hasIndexHtml,
      hasDistIndex,
      previewEntry,
      htmlEntries,
    };
  }
  if (hasIndexHtml) {
    return {
      projectType: 'web-static',
      hasIndexHtml,
      hasDistIndex,
      previewEntry,
      htmlEntries,
    };
  }
  if (files.some((f) => f.path.endsWith('.py'))) {
    return {
      projectType: 'python',
      hasIndexHtml: false,
      hasDistIndex: false,
      previewEntry: '',
      htmlEntries: [],
    };
  }
  if (hasPkgJson || files.some((f) => /\.(ts|tsx|js|mjs|cjs)$/i.test(f.path))) {
    return {
      projectType: 'node',
      hasIndexHtml: false,
      hasDistIndex: false,
      previewEntry: '',
      htmlEntries: [],
    };
  }
  return {
    projectType: 'empty',
    hasIndexHtml: false,
    hasDistIndex: false,
    previewEntry: '',
    htmlEntries: [],
  };
}

export function resolveLocalPreviewFile(
  workspace: WorkspaceManager,
  activeRoot: string,
  rawUrl: string,
  htmlRelDir: string,
  encodedToken: string,
  isDistEntry: boolean
): { absPath: string; relPath: string } | null {
  const cleaned = String(rawUrl || '').trim().split('#')[0].split('?')[0].trim();
  if (
    !cleaned ||
    /^(?:https?:|data:|blob:|mailto:|tel:|javascript:)/i.test(cleaned) ||
    cleaned.startsWith('//')
  ) {
    return null;
  }

  const tokenPrefix = `/live-preview/p/${encodedToken}/`;
  let relCandidate = cleaned;
  let hadRootSlash = false;

  if (relCandidate.startsWith(tokenPrefix)) {
    relCandidate = relCandidate.slice(tokenPrefix.length);
    hadRootSlash = true;
  } else if (relCandidate.startsWith('/live-preview/p/')) {
    const rest = relCandidate.slice('/live-preview/p/'.length);
    const slashIdx = rest.indexOf('/');
    relCandidate = slashIdx >= 0 ? rest.slice(slashIdx + 1) : '';
    hadRootSlash = true;
  } else if (relCandidate.startsWith('/')) {
    relCandidate = relCandidate.replace(/^\/+/, '');
    hadRootSlash = true;
  }

  try {
    relCandidate = decodeURIComponent(relCandidate);
  } catch {
    // keep raw
  }

  const normalizedDir =
    htmlRelDir && htmlRelDir !== '.'
      ? htmlRelDir.split(path.sep).join('/').replace(/^\/+|\/+$/g, '')
      : '';

  const tryPaths: string[] = [];
  if (!hadRootSlash && normalizedDir) {
    tryPaths.push(path.posix.normalize(`${normalizedDir}/${relCandidate}`));
  }
  const normalizedRaw = path.posix.normalize(relCandidate).replace(/^\.\//, '');
  if (normalizedRaw && !tryPaths.includes(normalizedRaw)) {
    tryPaths.push(normalizedRaw);
  }
  if (hadRootSlash && normalizedDir && normalizedRaw) {
    const nestedCandidate = path.posix.normalize(`${normalizedDir}/${normalizedRaw}`);
    if (!tryPaths.includes(nestedCandidate)) {
      tryPaths.push(nestedCandidate);
    }
  }
  if (
    (isDistEntry || fs.existsSync(path.join(activeRoot, 'dist', 'index.html'))) &&
    normalizedRaw &&
    !normalizedRaw.startsWith('dist/')
  ) {
    tryPaths.push(`dist/${normalizedRaw}`);
  }
  if (normalizedDir && normalizedRaw && !normalizedRaw.startsWith('dist/')) {
    tryPaths.push(`${normalizedDir}/dist/${normalizedRaw}`);
  }
  if (normalizedRaw && !normalizedRaw.startsWith('public/')) {
    tryPaths.push(`public/${normalizedRaw}`);
  }
  if (normalizedDir && normalizedRaw && !normalizedRaw.startsWith('public/')) {
    tryPaths.push(`${normalizedDir}/public/${normalizedRaw}`);
  }
  if (normalizedRaw && !path.extname(normalizedRaw)) {
    tryPaths.push(
      `${normalizedRaw}.tsx`,
      `${normalizedRaw}.ts`,
      `${normalizedRaw}.jsx`,
      `${normalizedRaw}.js`,
      `${normalizedRaw}/index.tsx`,
      `${normalizedRaw}/index.ts`,
      `${normalizedRaw}/index.jsx`,
      `${normalizedRaw}/index.js`
    );
    if (normalizedDir) {
      tryPaths.push(
        `${normalizedDir}/${normalizedRaw}.tsx`,
        `${normalizedDir}/${normalizedRaw}.ts`,
        `${normalizedDir}/${normalizedRaw}.jsx`,
        `${normalizedDir}/${normalizedRaw}.js`,
        `${normalizedDir}/${normalizedRaw}/index.tsx`,
        `${normalizedDir}/${normalizedRaw}/index.ts`
      );
    }
  }

  if (
    !hadRootSlash &&
    !normalizedRaw.includes('/') &&
    /^(?:main|index|app)\.(?:js|ts|jsx|tsx)$/i.test(normalizedRaw)
  ) {
    const stem = normalizedRaw.replace(/\.[^.]+$/, '');
    const srcBases = normalizedDir ? [`${normalizedDir}/src`, 'src'] : ['src'];
    for (const baseDir of srcBases) {
      tryPaths.push(
        `${baseDir}/${stem}.tsx`,
        `${baseDir}/${stem}.ts`,
        `${baseDir}/${stem}.jsx`,
        `${baseDir}/${stem}.js`
      );
    }
  }

  for (const candidate of tryPaths) {
    if (!candidate || candidate.startsWith('..')) continue;
    try {
      const candidatePath = workspace.safePath(candidate, activeRoot, false);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        return { absPath: candidatePath, relPath: candidate };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function findImplicitPreviewScriptEntry(
  workspace: WorkspaceManager,
  activeRoot: string,
  htmlRelPath: string
): { absPath: string; relPath: string } | null {
  if (!activeRoot) return null;
  const normalizedHtml = String(htmlRelPath || '')
    .split(path.sep)
    .join('/')
    .replace(/^\/+/, '');
  const htmlDir = path.posix.dirname(normalizedHtml);
  const dirsToCheck: string[] = [];
  if (htmlDir && htmlDir !== '.' && htmlDir !== 'public' && htmlDir !== 'dist') {
    dirsToCheck.push(htmlDir);
  }
  dirsToCheck.push('');

  const entryCandidates = [
    'src/main.tsx',
    'src/main.ts',
    'src/main.jsx',
    'src/main.js',
    'src/index.tsx',
    'src/index.ts',
    'src/index.jsx',
    'src/index.js',
    'main.tsx',
    'main.ts',
    'main.jsx',
    'main.js',
    'app.js',
  ];

  for (const baseDir of dirsToCheck) {
    for (const rel of entryCandidates) {
      const candidate = baseDir ? `${baseDir}/${rel}` : rel;
      try {
        const candidatePath = workspace.safePath(candidate, activeRoot, false);
        if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
          return { absPath: candidatePath, relPath: candidate };
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

export async function bundlePreviewModuleWithEsbuild(
  entryAbsPath: string,
  projectRoot: string,
  externalBarePackages = false
): Promise<{ code: string; usesTailwindDirectives: boolean }> {
  const esbuild = await import('esbuild');
  const { extractExportedSymbols } = await import('../engineering/incrementalBuilder.ts');
  let usesTailwindDirectives = false;

  const shimmedSources = new Map<string, string>();

  const buildPlugins = (): import('esbuild').Plugin[] => {
    const plugins: import('esbuild').Plugin[] = [];
    if (externalBarePackages) {
      plugins.push({
        name: 'minato-external-bare-packages',
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) => {
            if (path.isAbsolute(args.path)) return undefined;
            return { path: args.path, external: true };
          });
        },
      });
    }

    plugins.push({
      name: 'minato-inline-css',
      setup(build) {
        build.onLoad({ filter: /\.css$/ }, (args) => {
          let css = fs.readFileSync(args.path, 'utf-8');
          if (/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))/i.test(css)) {
            let loadedBuiltCss = false;
            const distAssetsDir = path.join(projectRoot, 'dist', 'assets');
            if (fs.existsSync(distAssetsDir)) {
              const builtCssFiles = fs
                .readdirSync(distAssetsDir)
                .filter((f) => f.endsWith('.css'));
              if (builtCssFiles.length > 0) {
                css = builtCssFiles
                  .map((f) =>
                    fs.readFileSync(path.join(distAssetsDir, f), 'utf-8')
                  )
                  .join('\n');
                loadedBuiltCss = true;
              }
            }
            if (!loadedBuiltCss) {
              usesTailwindDirectives = true;
              css = css.replace(/@(?:import\s+["']tailwindcss["']|tailwind\s+(?:base|components|utilities))\s*;?/gi, '');
            }
          }
          return {
            contents: `const s=document.createElement('style');s.textContent=${JSON.stringify(css)};document.head.appendChild(s);export default s;`,
            loader: 'js',
          };
        });
      },
    });

    if (shimmedSources.size > 0) {
      plugins.push({
        name: 'minato-export-compat-shim',
        setup(build) {
          build.onLoad({ filter: /\.(?:tsx?|jsx?|mjs)$/ }, (args) => {
            const normalized = path.resolve(args.path);
            const override = shimmedSources.get(normalized);
            if (!override) return undefined;
            const ext = path.extname(normalized).slice(1).toLowerCase();
            const loader = (ext === 'mjs' ? 'js' : ext) as import('esbuild').Loader;
            return { contents: override, loader };
          });
        },
      });
    }
    return plugins;
  };

  const applyExportShimForMessage = (msg: string): boolean => {
    const matches = Array.from(
      msg.matchAll(/No matching export in "([^"]+)" for import "([^"]+)"/g)
    );
    if (matches.length === 0) return false;
    let addedAny = false;
    const resolvedRoot = path.resolve(projectRoot);
    for (const m of matches) {
      const relTarget = m[1];
      const missingExport = m[2];
      const absTarget = path.resolve(resolvedRoot, relTarget);
      if (
        !absTarget.startsWith(`${resolvedRoot}${path.sep}`) ||
        !fs.existsSync(absTarget)
      ) {
        continue;
      }
      const currentCode = shimmedSources.get(absTarget) ?? fs.readFileSync(absTarget, 'utf-8');
      const exported = extractExportedSymbols(currentCode);
      if (missingExport === 'default' && !exported.includes('default')) {
        const stem = path.basename(absTarget, path.extname(absTarget));
        const valueExports = Array.from(
          currentCode.matchAll(
            /export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g
          )
        ).map((x) => x[1]);
        const chosen =
          valueExports.find((v) => v === stem) ||
          valueExports.find((v) => v.toLowerCase() === stem.toLowerCase()) ||
          valueExports.find((v) => /^[A-Z]/.test(v)) ||
          valueExports[0];
        if (chosen) {
          shimmedSources.set(absTarget, `${currentCode}\nexport default ${chosen};\n`);
          addedAny = true;
        }
      } else if (missingExport !== 'default' && !exported.includes(missingExport)) {
        const defMatch = currentCode.match(
          /export\s+default\s+(?:(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*(?:;|\r?\n|$))/
        );
        const defSym = defMatch?.[1] || defMatch?.[2] || defMatch?.[3];
        if (defSym) {
          shimmedSources.set(
            absTarget,
            `${currentCode}\nexport { ${defSym} as ${missingExport} };\n`
          );
          addedAny = true;
        }
      }
    }
    return addedAny;
  };

  for (let pass = 0; pass < 12; pass += 1) {
    usesTailwindDirectives = false;
    try {
      const result = await esbuild.build({
        entryPoints: [entryAbsPath],
        absWorkingDir: projectRoot,
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        jsx: 'automatic',
        logLevel: 'silent',
        define: {
          'process.env.NODE_ENV': '"production"',
        },
        plugins: buildPlugins(),
      });
      return {
        code: result.outputFiles?.[0]?.text || '',
        usesTailwindDirectives,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (pass < 11 && applyExportShimForMessage(msg)) {
        continue;
      }
      throw err;
    }
  }
  throw new Error('No se pudo compilar el módulo de vista previa.');
}

export async function validatePreviewBundleInWorkspace(
  workspace: WorkspaceManager,
  activeRoot: string,
  files?: WorkspaceFileEntry[]
): Promise<{
  runtime: ProjectRuntimeDetection;
  esbuildBundleOk: boolean | null;
  esbuildBundleError?: string;
  scriptEntryRel?: string;
}> {
  const fileList = files || workspace.listFiles('', activeRoot, 300);
  const runtime = detectProjectRuntime(activeRoot, fileList);
  let esbuildBundleOk: boolean | null = null;
  let esbuildBundleError: string | undefined;
  let scriptEntryRel: string | undefined;

  if (runtime.previewEntry) {
    try {
      const entryHtml = workspace.readFile(runtime.previewEntry, activeRoot);
      const scriptMatches = Array.from(
        entryHtml.matchAll(/<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>/gi)
      );
      let bundledCount = 0;
      for (const m of scriptMatches) {
        const src = m[2];
        if (!src || /^https?:\/\//i.test(src)) continue;
        const relDir = path.posix.dirname(runtime.previewEntry);
        const resolvedScript = resolveLocalPreviewFile(
          workspace,
          activeRoot,
          src,
          relDir,
          '',
          runtime.projectType === 'web-dist'
        );
        if (resolvedScript) {
          scriptEntryRel = resolvedScript.relPath;
          const hasNm = fs.existsSync(path.join(activeRoot, 'node_modules'));
          await bundlePreviewModuleWithEsbuild(
            resolvedScript.absPath,
            activeRoot,
            !hasNm
          );
          esbuildBundleOk = true;
          bundledCount += 1;
        }
      }
      if (bundledCount === 0 && runtime.projectType !== 'web-dist') {
        const implicit = findImplicitPreviewScriptEntry(
          workspace,
          activeRoot,
          runtime.previewEntry
        );
        if (implicit) {
          scriptEntryRel = implicit.relPath;
          const hasNm = fs.existsSync(path.join(activeRoot, 'node_modules'));
          await bundlePreviewModuleWithEsbuild(
            implicit.absPath,
            activeRoot,
            !hasNm
          );
          esbuildBundleOk = true;
        }
      }
    } catch (err: unknown) {
      esbuildBundleOk = false;
      esbuildBundleError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    runtime,
    esbuildBundleOk,
    esbuildBundleError,
    scriptEntryRel,
  };
}

export async function runLiveStudioWorkspaceValidation(
  workspace: WorkspaceManager,
  activeRoot: string
) {
  const files = workspace.listFiles('', activeRoot, 300);
  const completenessIssues: Array<{ file: string; issues: string[] }> = [];
  for (const f of files) {
    if (!/\.(ts|tsx|js|jsx|html|css|json)$/i.test(f.path)) continue;
    try {
      const content = workspace.readFile(f.path, activeRoot);
      const rep = inspectFileCompleteness(f.path, content);
      if (!rep.complete) {
        completenessIssues.push({ file: f.path, issues: rep.issues });
      }
    } catch {
      // ignore binary/unreadable
    }
  }

  const crossModule = verifyCrossModuleCompatibility(
    activeRoot,
    files.map((f) => f.path)
  );
  const deps = inspectProjectDependencies(activeRoot);
  const webgl = validateThreeJsProjectStatic(activeRoot);
  const bundleCheck = await validatePreviewBundleInWorkspace(
    workspace,
    activeRoot,
    files
  );

  const ok =
    completenessIssues.length === 0 &&
    crossModule.ok &&
    webgl.ok &&
    bundleCheck.esbuildBundleOk !== false;

  return {
    ok,
    runtime: bundleCheck.runtime,
    completenessIssues,
    crossModule,
    dependencies: deps,
    webgl,
    esbuildBundleOk: bundleCheck.esbuildBundleOk,
    esbuildBundleError: bundleCheck.esbuildBundleError,
  };
}

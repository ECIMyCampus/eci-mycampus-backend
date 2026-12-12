import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import architectureSpec from '../../architecture.boundaries.json';

/**
 * Enforces the 11 official Bounded Contexts from `architecture.boundaries.json`,
 * strict logical dependency matrix, DIP isolation (no PrismaClient in domain/services/controllers),
 * and cycle freedom across both physical files and logical bounded contexts.
 */
const ROOT = join(__dirname, '..', '..');
const SRC = join(ROOT, 'src');

type BoundedContext = (typeof architectureSpec.officialContexts)[number];

const OFFICIAL_BOUNDED_CONTEXTS: readonly BoundedContext[] = architectureSpec.officialContexts;
const CONTEXT_FOLDERS: Record<BoundedContext, readonly string[]> = architectureSpec.contextFolders;
const APPROVED_CONTEXT_EDGES: Record<BoundedContext, readonly BoundedContext[]> =
  architectureSpec.approvedEdges;

const FOLDER_TO_CONTEXT: Record<string, BoundedContext> = Object.fromEntries(
  OFFICIAL_BOUNDED_CONTEXTS.flatMap((ctx) =>
    CONTEXT_FOLDERS[ctx].map((folder) => [folder, ctx] as const),
  ),
);

const FORBIDDEN_IN_DOMAIN = /^(fastify($|[-/])|@fastify\/|@prisma\/|prisma$|zod($|\/))/;
const FORBIDDEN_TARGETS_IN_DOMAIN = /(^|\/)repositories(\/|$)|^shared\/database(\/|$)|^config(\/|$)/;
const FORBIDDEN_PRISMA_PACKAGES = /^(@prisma\/|prisma$)/;

function listSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? listSources(full) : full.endsWith('.ts') ? [full] : [];
  });
}

function importsOf(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map((file) => file.fileName);
}

/** Excludes TypeScript `import type` declarations so compile-time State interfaces are not flagged as runtime cycles. */
function runtimeImportsOf(source: string): string[] {
  const sf = ts.createSourceFile('file.ts', source, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return specifiers;
}

/** Single centralized physical-path/folder -> logical BoundedContext classifier. */
function classifyFolderToContext(folder: string | undefined): BoundedContext | undefined {
  return folder ? FOLDER_TO_CONTEXT[folder] : undefined;
}

function classifyPathToContext(relativeSrcPath: string): BoundedContext | undefined {
  const normalized = relativeSrcPath.split(sep).join('/');
  const folder = /^(?:src\/)?modules\/([^/]+)(?:\/|$)/.exec(normalized)?.[1];
  return classifyFolderToContext(folder);
}

function resolveRelativeTarget(file: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const target = posix.normalize(posix.join(posix.dirname(file), specifier));
  if (existsSync(join(SRC, `${target}.ts`))) return `${target}.ts`;
  if (existsSync(join(SRC, target, 'index.ts'))) return `${target}/index.ts`;
  return existsSync(join(SRC, target)) ? target : null;
}

/** Builds a logical 11-context dependency graph purely from `classifyPathToContext`, ignoring intra-context folder edges. */
function buildContextDependencyGraph(
  edges: ReadonlyArray<{ fromPath: string; toPath: string }>,
): Map<BoundedContext, Set<BoundedContext>> {
  const graph = new Map<BoundedContext, Set<BoundedContext>>(
    OFFICIAL_BOUNDED_CONTEXTS.map((ctx) => [ctx, new Set<BoundedContext>()]),
  );

  for (const { fromPath, toPath } of edges) {
    const sourceContext = classifyPathToContext(fromPath);
    const targetContext = classifyPathToContext(toPath);
    if (sourceContext && targetContext && sourceContext !== targetContext) {
      graph.get(sourceContext)!.add(targetContext);
    }
  }

  return graph;
}

/** Returns a descriptive boundary violation or null. `file` and returned messages are relative to src/. */
function checkImport(file: string, specifier: string): string | null {
  const ownFolder = /^modules\/([^/]+)\//.exec(file)?.[1];
  const ownContext = classifyPathToContext(file);
  const isDomain = /^modules\/[^/]+\/models\/domain\//.test(file);
  const isServiceOrController = /^modules\/[^/]+\/(services|controllers)\//.test(file);
  const isBootstrap = /^(app|container|server)\.ts$/.test(file);

  if (!specifier.startsWith('.')) {
    if (isDomain && FORBIDDEN_IN_DOMAIN.test(specifier)) {
      return `${file}: el dominio no puede importar ${specifier}`;
    }
    if (isServiceOrController && FORBIDDEN_PRISMA_PACKAGES.test(specifier)) {
      return `${file}: servicios y controladores no pueden importar Prisma (${specifier})`;
    }
    return null;
  }

  const target = posix.normalize(posix.join(posix.dirname(file), specifier));

  if (isDomain && FORBIDDEN_TARGETS_IN_DOMAIN.test(target)) {
    return `${file}: el dominio no puede importar infraestructura (${target})`;
  }

  if (isServiceOrController && /^shared\/(database|persistence)(\/|$)/.test(target)) {
    return `${file}: servicios y controladores no pueden importar shared/database ni shared/persistence (${target})`;
  }

  if (file.startsWith('shared/') && /^(modules(\/|$)|app$|container$|server$)/.test(target)) {
    return `${file}: shared no puede importar módulos ni la aplicación (${target})`;
  }

  if (ownFolder && /^config(\/|$)/.test(target)) {
    return `${file}: un módulo recibe su configuración por constructor (${target})`;
  }

  const targetFolder = /^modules\/([^/]+)(?:\/|$)/.exec(target)?.[1];
  const targetContext = classifyPathToContext(target);
  const isModulePublicApi =
    targetFolder !== undefined &&
    (target === `modules/${targetFolder}` || target === `modules/${targetFolder}/index`);

  if (isBootstrap && targetFolder && !isModulePublicApi) {
    return `${file}: la raíz de composición solo puede importar index.ts de ${targetFolder} (${target})`;
  }

  if (ownContext && targetContext && ownContext !== targetContext) {
    if (!isModulePublicApi) {
      return `${file}: solo se puede importar el index.ts de ${targetFolder} (${target})`;
    }

    const allowed = APPROVED_CONTEXT_EDGES[ownContext];
    if (!allowed.includes(targetContext)) {
      return `${file}: dependencia cruzada no autorizada (${ownContext} -> ${targetContext})`;
    }
  } else if (ownFolder && targetFolder && targetFolder !== ownFolder && !isModulePublicApi) {
    return `${file}: acceso directo a archivo interno de ${targetFolder} dentro de ${ownContext} (${target})`;
  }

  if (ownFolder && (target === 'app' || target === 'container' || target === 'server')) {
    return `${file}: un módulo no puede importar ${target}`;
  }

  return null;
}

function findCycle<T extends string>(graph: ReadonlyMap<T, ReadonlySet<T>>): T[] | null {
  const visiting = new Set<T>();
  const visited = new Set<T>();

  const dfs = (node: T, stack: T[]): T[] | null => {
    if (visiting.has(node)) return [...stack, node];
    if (visited.has(node)) return null;
    visiting.add(node);
    for (const dep of graph.get(node) ?? []) {
      const cycle = dfs(dep, [...stack, node]);
      if (cycle) return cycle;
    }
    visiting.delete(node);
    visited.add(node);
    return null;
  };

  for (const node of graph.keys()) {
    const cycle = dfs(node, []);
    if (cycle) return cycle;
  }
  return null;
}

describe('Límites arquitectónicos de los 11 Bounded Contexts (PR-2.5)', () => {
  it('todo src/ respeta las fronteras de los 11 contextos, entrada pública y regla DIP sin Prisma en servicios/controladores', () => {
    const violations = listSources(SRC).flatMap((full) => {
      const file = relative(SRC, full).split(sep).join('/');
      return importsOf(readFileSync(full, 'utf8'))
        .map((specifier) => checkImport(file, specifier))
        .filter((violation): violation is string => violation !== null);
    });

    expect(violations).toEqual([]);
  });

  it('clasifica admin, analytics y audit siempre bajo el contexto lógico admin y cubre todas las carpetas físicas', () => {
    expect(classifyPathToContext('modules/admin/index.ts')).toBe('admin');
    expect(classifyPathToContext('modules/analytics/module.ts')).toBe('admin');
    expect(classifyPathToContext('modules/audit/module.ts')).toBe('admin');
    expect(classifyPathToContext('src/modules/analytics/services/impl/analytics.service.impl.ts')).toBe('admin');
    expect(classifyPathToContext('src/modules/audit/services/impl/audit.service.impl.ts')).toBe('admin');

    for (const context of OFFICIAL_BOUNDED_CONTEXTS) {
      expect(existsSync(join(SRC, 'modules', context, 'index.ts')), context).toBe(true);
    }

    expect(existsSync(join(SRC, 'modules', 'ical'))).toBe(false);
    expect(existsSync(join(SRC, 'modules', 'navigation'))).toBe(false);

    const moduleFolders = readdirSync(join(SRC, 'modules')).filter((name) =>
      statSync(join(SRC, 'modules', name)).isDirectory(),
    );
    for (const folder of moduleFolders) {
      expect(classifyFolderToContext(folder), `Unmapped module folder: ${folder}`).toBeDefined();
    }
  });

  it('ESLint y las pruebas arquitectónicas comparten exactamente la misma matriz y elementos de los 11 contextos', async () => {
    const eslintModule = (await import(pathToFileURL(join(ROOT, 'eslint.config.mjs')).href)) as {
      default: Array<{
        settings?: Record<string, unknown>;
        rules?: Record<string, unknown>;
      }>;
    };

    const boundariesBlock = eslintModule.default.find(
      (entry) => entry.settings && 'boundaries/elements' in entry.settings,
    );
    expect(boundariesBlock).toBeDefined();

    const elements = boundariesBlock!.settings!['boundaries/elements'] as Array<{
      type: string;
      pattern: string | string[];
    }>;

    for (const ctx of OFFICIAL_BOUNDED_CONTEXTS) {
      const element = elements.find((el) => el.type === ctx);
      expect(element, `Missing ESLint element for ${ctx}`).toBeDefined();
      expect(element!.pattern).toEqual(CONTEXT_FOLDERS[ctx].map((folder) => `src/modules/${folder}`));
    }

    const depRule = boundariesBlock!.rules!['boundaries/dependencies'] as [
      string,
      {
        default: string;
        policies: Array<{
          from?: { element?: { type?: string } };
          allow?: Array<{ to?: { element?: { type?: string }; file?: { categories?: string } } }>;
        }>;
      },
    ];
    expect(depRule[0]).toBe('error');
    expect(depRule[1].default).toBe('disallow');

    for (const ctx of OFFICIAL_BOUNDED_CONTEXTS) {
      const policy = depRule[1].policies.find((p) => p.from?.element?.type === ctx);
      expect(policy, `Missing ESLint dependency policy for ${ctx}`).toBeDefined();
      const allowedTargetContexts = (policy!.allow ?? [])
        .map((rule) => rule.to?.element?.type)
        .filter((t): t is BoundedContext => t !== undefined && OFFICIAL_BOUNDED_CONTEXTS.includes(t as BoundedContext) && t !== ctx);
      expect(allowedTargetContexts.sort()).toEqual([...APPROVED_CONTEXT_EDGES[ctx]].sort());
    }
  });

  it('EventsController depende del puerto ICalendarGenerator y no instancia ICalendarGeneratorService', () => {
    const controllerSource = readFileSync(
      join(SRC, 'modules', 'events', 'controllers', 'events.controller.ts'),
      'utf8',
    );
    const specifiers = importsOf(controllerSource);

    expect(specifiers).toContain('../adapters/calendar-generator');
    expect(specifiers).not.toContain('../adapters/impl/ical-generator.adapter');
    expect(controllerSource).not.toContain('new ICalendarGeneratorService');
  });

  it('Ningún servicio ni controlador de los 11 contextos importa @prisma/client ni shared/database', () => {
    const layers = listSources(join(SRC, 'modules')).filter((full) => {
      const rel = relative(SRC, full).split(sep).join('/');
      return /^modules\/[^/]+\/(services|controllers)\//.test(rel);
    });

    expect(layers.length).toBeGreaterThan(20);
    for (const full of layers) {
      const rel = relative(SRC, full).split(sep).join('/');
      for (const specifier of importsOf(readFileSync(full, 'utf8'))) {
        expect(specifier, `${rel} -> ${specifier}`).not.toMatch(FORBIDDEN_PRISMA_PACKAGES);
        expect(specifier, `${rel} -> ${specifier}`).not.toMatch(/shared\/database/);
      }
    }
  });

  it('Moderation permanece independiente y no es absorbido ni importado por Admin', () => {
    const adminSources = CONTEXT_FOLDERS.admin.flatMap((folder) =>
      listSources(join(SRC, 'modules', folder)),
    );
    for (const full of adminSources) {
      const rel = relative(SRC, full).split(sep).join('/');
      for (const specifier of importsOf(readFileSync(full, 'utf8'))) {
        expect(specifier, `${rel} -> ${specifier}`).not.toMatch(/moderation/);
      }
    }
    expect(APPROVED_CONTEXT_EDGES.admin).toEqual([]);
    expect(APPROVED_CONTEXT_EDGES.moderation).toEqual(['events']);
  });

  it('el grafo lógico de los 11 contextos usa identidades lógicas reales, excluye dependencias internas admin/analytics/audit y no tiene ciclos', () => {
    const fileGraph = new Map<string, Set<string>>();
    const realModuleEdges: Array<{ fromPath: string; toPath: string }> = [];

    for (const full of listSources(SRC)) {
      const file = relative(SRC, full).split(sep).join('/');
      const content = readFileSync(full, 'utf8');
      const runtimeDeps = new Set<string>();

      for (const specifier of runtimeImportsOf(content)) {
        const resolved = resolveRelativeTarget(file, specifier);
        if (resolved) runtimeDeps.add(resolved);
      }
      fileGraph.set(file, runtimeDeps);

      for (const specifier of importsOf(content)) {
        const resolved = resolveRelativeTarget(file, specifier);
        if (resolved) {
          realModuleEdges.push({ fromPath: file, toPath: resolved });
        }
      }
    }

    const contextGraph = buildContextDependencyGraph(realModuleEdges);

    // El contexto lógico admin (admin -> analytics/audit) no genera aristas externas hacia otros contextos.
    expect(Array.from(contextGraph.get('admin') ?? [])).toEqual([]);
    expect(Array.from(contextGraph.get('moderation') ?? [])).toEqual(['events']);
    expect(Array.from(contextGraph.get('users') ?? [])).toEqual(['auth']);
    expect(Array.from(contextGraph.get('auth') ?? [])).toEqual(['notifications']);
    expect(Array.from(contextGraph.get('registrations') ?? [])).toEqual(['notifications']);
    expect(Array.from(contextGraph.get('events') ?? []).sort()).toEqual(['notifications', 'registrations']);

    // Ninguna arista real del grafo lógico se desvía de la matriz aprobada.
    for (const ctx of OFFICIAL_BOUNDED_CONTEXTS) {
      expect(Array.from(contextGraph.get(ctx)!).sort()).toEqual([...APPROVED_CONTEXT_EDGES[ctx]].sort());
    }

    expect(findCycle(fileGraph)).toBeNull();
    expect(findCycle(contextGraph)).toBeNull();
  });

  describe('pruebas positivas y negativas sobre clasificación lógica, fronteras y ciclos', () => {
    it('una dependencia entre admin, analytics y audit NO se interpreta como dependencia entre contextos distintos', () => {
      const intraAdminGraph = buildContextDependencyGraph([
        { fromPath: 'modules/admin/module.ts', toPath: 'modules/audit/index.ts' },
        { fromPath: 'modules/admin/module.ts', toPath: 'modules/analytics/index.ts' },
        { fromPath: 'modules/analytics/module.ts', toPath: 'modules/audit/index.ts' },
      ]);

      expect(Array.from(intraAdminGraph.get('admin') ?? [])).toEqual([]);
      expect(findCycle(intraAdminGraph)).toBeNull();
      expect(checkImport('modules/admin/module.ts', '../audit')).toBeNull();
      expect(checkImport('modules/admin/module.ts', '../analytics')).toBeNull();
    });

    it('detecta un ciclo real entre contextos lógicos distintos (incluyendo rutas a través de analytics/audit -> admin)', () => {
      const cyclicContextGraph = buildContextDependencyGraph([
        { fromPath: 'modules/analytics/services/impl/analytics.service.impl.ts', toPath: 'modules/moderation/index.ts' },
        { fromPath: 'modules/moderation/services/impl/moderation.service.impl.ts', toPath: 'modules/events/index.ts' },
        { fromPath: 'modules/events/services/impl/events.service.impl.ts', toPath: 'modules/audit/index.ts' },
      ]);

      expect(Array.from(cyclicContextGraph.get('admin') ?? [])).toEqual(['moderation']);
      expect(Array.from(cyclicContextGraph.get('moderation') ?? [])).toEqual(['events']);
      expect(Array.from(cyclicContextGraph.get('events') ?? [])).toEqual(['admin']);
      expect(findCycle(cyclicContextGraph)).toEqual(['events', 'admin', 'moderation', 'events']);
    });

    it('sigue detectando un ciclo artificial entre archivos físicos', () => {
      const cyclicGraph = new Map<string, Set<string>>([
        ['modules/events/index.ts', new Set(['modules/registrations/index.ts'])],
        ['modules/registrations/index.ts', new Set(['modules/notifications/index.ts'])],
        ['modules/notifications/index.ts', new Set(['modules/events/index.ts'])],
      ]);

      expect(findCycle(cyclicGraph)).toEqual([
        'modules/events/index.ts',
        'modules/registrations/index.ts',
        'modules/notifications/index.ts',
        'modules/events/index.ts',
      ]);
    });

    it.each<[string, string]>([
      // Dependencias cruzadas no autorizadas entre contextos
      ['modules/admin/module.ts', '../moderation'],
      ['modules/audit/services/impl/audit.service.impl.ts', '../../../moderation'],
      ['modules/analytics/services/impl/analytics.service.impl.ts', '../../../events'],
      ['modules/radar/services/impl/radar.service.impl.ts', '../../../events'],
      ['modules/campus/services/impl/campus.service.impl.ts', '../../../users'],
      ['modules/checkin/services/impl/checkin.service.impl.ts', '../../../events'],
      // Imports directos a internals de otros contextos
      ['modules/events/services/a.ts', '../../notifications/services/impl/notifications.service.impl'],
      ['modules/moderation/services/a.ts', '../../events/services/impl/events.service.impl'],
      ['modules/users/services/a.ts', '../../auth/repositories/prisma/prisma-user.repository'],
      ['container.ts', './modules/events/controllers/events.controller'],
      // Fugas de Prisma o shared/database hacia servicios, controladores o dominio
      ['modules/events/services/impl/events.service.impl.ts', '@prisma/client'],
      ['modules/radar/controllers/radar.controller.ts', '@prisma/client'],
      ['modules/campus/services/impl/campus.service.impl.ts', '../../../../shared/database/prisma'],
      ['modules/analytics/services/impl/analytics.service.impl.ts', '@prisma/client'],
      ['modules/checkin/controllers/checkin.controller.ts', '../../../shared/database/prisma'],
      ['modules/qa/services/impl/qa.service.impl.ts', '@prisma/client'],
      // Fugas de infraestructura hacia dominio o shared
      ['shared/errors/a.ts', '../../modules/auth'],
      ['shared/errors/a.ts', '../../container'],
      ['modules/auth/a.ts', '../../config/env'],
      ['modules/auth/models/domain/a.ts', 'fastify'],
      ['modules/auth/models/domain/a.ts', 'zod/v4'],
      ['modules/auth/models/domain/a.ts', '../../repositories/prisma/x'],
      ['modules/auth/models/domain/a.ts', '../../../../shared/database/prisma'],
      ['modules/events/models/domain/state/a.ts', '@prisma/client'],
    ])('rechaza importación prohibida: %s -> %s', (file, specifier) => {
      expect(checkImport(file, specifier)).not.toBeNull();
    });
  });

  it.each([
    ['import a from "../../auth/services/x";'],
    ["export { b } from '../../auth/services/x';"],
    ["const c = require('../../auth/services/x');"],
    ["const d = await import('../../auth/services/x');"],
    ["import {\n  e,\n} from '../../auth/services/x';"],
  ])('reconoce la forma de importación: %s', (source) => {
    expect(importsOf(source)).toEqual(['../../auth/services/x']);
  });

  it('no confunde comentarios con importaciones', () => {
    expect(importsOf("// import x from '../../auth/services/x';\n")).toEqual([]);
  });

  describe('permite importaciones legales según matriz de contextos', () => {
    it.each([
      ['modules/admin/module.ts', '../analytics'],
      ['modules/admin/module.ts', '../audit'],
      ['modules/events/services/a.ts', '../../notifications'],
      ['modules/events/services/a.ts', '../../registrations'],
      ['modules/moderation/services/a.ts', '../../events'],
      ['modules/users/services/a.ts', '../../auth'],
      ['modules/auth/services/a.ts', '../../notifications'],
      ['modules/events/services/a.ts', '../models/domain/event'],
      ['modules/events/a.ts', '../../shared/errors/app.exception'],
      ['modules/auth/controllers/a.ts', 'fastify'],
      ['container.ts', './modules/admin'],
      ['container.ts', './modules/campus'],
    ])('%s -> %s', (file, specifier) => {
      expect(checkImport(file, specifier)).toBeNull();
    });
  });
});

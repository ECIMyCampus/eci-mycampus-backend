import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Enforces the 11 official Bounded Contexts, strict dependency matrix, DIP isolation
 * (no PrismaClient in domain/services/controllers), and cycle freedom across src/.
 */
const SRC = join(__dirname, '..', '..', 'src');

const OFFICIAL_BOUNDED_CONTEXTS = [
  'auth',
  'users',
  'campus',
  'events',
  'registrations',
  'checkin',
  'moderation',
  'qa',
  'radar',
  'notifications',
  'admin',
] as const;

type BoundedContext = (typeof OFFICIAL_BOUNDED_CONTEXTS)[number];

const FOLDER_TO_CONTEXT: Record<string, BoundedContext> = {
  auth: 'auth',
  users: 'users',
  campus: 'campus',
  events: 'events',
  registrations: 'registrations',
  checkin: 'checkin',
  moderation: 'moderation',
  qa: 'qa',
  radar: 'radar',
  notifications: 'notifications',
  admin: 'admin',
  analytics: 'admin',
  audit: 'admin',
};

const APPROVED_CONTEXT_EDGES: Record<BoundedContext, readonly BoundedContext[]> = {
  auth: ['notifications'],
  users: ['auth'],
  campus: [],
  events: ['notifications', 'registrations'],
  registrations: ['notifications'],
  checkin: [],
  moderation: ['events'],
  qa: [],
  radar: [],
  notifications: [],
  admin: [],
};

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
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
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

function contextOfFolder(folder: string | undefined): BoundedContext | undefined {
  return folder ? FOLDER_TO_CONTEXT[folder] : undefined;
}

/** Returns a descriptive boundary violation or null. `file` and returned messages are relative to src/. */
function checkImport(file: string, specifier: string): string | null {
  const ownFolder = /^modules\/([^/]+)\//.exec(file)?.[1];
  const ownContext = contextOfFolder(ownFolder);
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

  if (isServiceOrController && /^shared\/database(\/|$)/.test(target)) {
    return `${file}: servicios y controladores no pueden importar shared/database (${target})`;
  }

  if (file.startsWith('shared/') && /^(modules(\/|$)|app$|container$|server$)/.test(target)) {
    return `${file}: shared no puede importar módulos ni la aplicación (${target})`;
  }

  if (ownFolder && /^config(\/|$)/.test(target)) {
    return `${file}: un módulo recibe su configuración por constructor (${target})`;
  }

  const targetFolder = /^modules\/([^/]+)(?:\/|$)/.exec(target)?.[1];
  const targetContext = contextOfFolder(targetFolder);
  const isModulePublicApi =
    targetFolder !== undefined &&
    (target === `modules/${targetFolder}` || target === `modules/${targetFolder}/index`);

  if (isBootstrap && targetFolder && !isModulePublicApi) {
    return `${file}: la raíz de composición solo puede importar index.ts de ${targetFolder} (${target})`;
  }

  if (ownFolder && targetFolder && targetFolder !== ownFolder) {
    if (!isModulePublicApi) {
      return `${file}: solo se puede importar el index.ts de ${targetFolder} (${target})`;
    }

    if (ownContext && targetContext && ownContext !== targetContext) {
      const allowed = APPROVED_CONTEXT_EDGES[ownContext];
      if (!allowed.includes(targetContext)) {
        return `${file}: dependencia cruzada no autorizada (${ownContext} -> ${targetContext})`;
      }
    }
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

  it('existen los 11 Bounded Contexts oficiales con su API pública index.ts y sin contextos obsoletos ical/navigation', () => {
    for (const context of OFFICIAL_BOUNDED_CONTEXTS) {
      expect(existsSync(join(SRC, 'modules', context, 'index.ts')), context).toBe(true);
    }

    expect(existsSync(join(SRC, 'modules', 'ical'))).toBe(false);
    expect(existsSync(join(SRC, 'modules', 'navigation'))).toBe(false);

    const moduleFolders = readdirSync(join(SRC, 'modules')).filter((name) =>
      statSync(join(SRC, 'modules', name)).isDirectory(),
    );
    for (const folder of moduleFolders) {
      expect(FOLDER_TO_CONTEXT[folder], `Unmapped module folder: ${folder}`).toBeDefined();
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
    const adminSources = ['admin', 'analytics', 'audit'].flatMap((folder) =>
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

  it('no existen dependencias circulares entre archivos fuente ni entre los 11 Bounded Contexts', () => {
    const fileGraph = new Map<string, Set<string>>();
    const contextGraph = new Map<BoundedContext, Set<BoundedContext>>(
      OFFICIAL_BOUNDED_CONTEXTS.map((ctx) => [ctx, new Set<BoundedContext>()]),
    );

    const resolveRelative = (file: string, specifier: string): string | null => {
      if (!specifier.startsWith('.')) return null;
      let resolved = posix.normalize(posix.join(posix.dirname(file), specifier));
      if (existsSync(join(SRC, `${resolved}.ts`))) {
        resolved = `${resolved}.ts`;
      } else if (existsSync(join(SRC, resolved, 'index.ts'))) {
        resolved = `${resolved}/index.ts`;
      }
      return existsSync(join(SRC, resolved)) ? resolved : null;
    };

    for (const full of listSources(SRC)) {
      const file = relative(SRC, full).split(sep).join('/');
      const content = readFileSync(full, 'utf8');
      const deps = new Set<string>();
      const sourceFolder = /^modules\/([^/]+)\//.exec(file)?.[1];
      const sourceContext = contextOfFolder(sourceFolder);

      for (const specifier of runtimeImportsOf(content)) {
        const resolved = resolveRelative(file, specifier);
        if (resolved) deps.add(resolved);
      }

      for (const specifier of importsOf(content)) {
        const resolved = resolveRelative(file, specifier);
        if (!resolved) continue;
        const targetFolder = /^modules\/([^/]+)\//.exec(resolved)?.[1];
        const targetContext = contextOfFolder(targetFolder);
        if (sourceContext && targetContext && sourceContext !== targetContext) {
          contextGraph.get(sourceContext)!.add(targetContext);
        }
      }
      fileGraph.set(file, deps);
    }

    expect(findCycle(fileGraph)).toBeNull();
    expect(findCycle(contextGraph)).toBeNull();
  });

  describe('pruebas negativas: detecta violaciones arquitectónicas y ciclos', () => {
    it.each<[string, string]>([
      // Dependencias cruzadas no autorizadas entre contextos
      ['modules/admin/module.ts', '../moderation'],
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

    it('detecta ciclos introducidos en el grafo de dependencias', () => {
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

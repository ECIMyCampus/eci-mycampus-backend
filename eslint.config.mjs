import js from '@eslint/js';
import boundaries from 'eslint-plugin-boundaries';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const BOUNDED_CONTEXTS = [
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
];

const CONTEXT_PATTERNS = {
  auth: 'src/modules/auth',
  users: 'src/modules/users',
  campus: 'src/modules/campus',
  events: 'src/modules/events',
  registrations: 'src/modules/registrations',
  checkin: 'src/modules/checkin',
  moderation: 'src/modules/moderation',
  qa: 'src/modules/qa',
  radar: 'src/modules/radar',
  notifications: 'src/modules/notifications',
  admin: ['src/modules/admin', 'src/modules/analytics', 'src/modules/audit'],
};

const APPROVED_CONTEXT_EDGES = {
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

export default tseslint.config(
  {
    ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'prisma/migrations/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  {
    files: ['src/**/*.ts'],
    plugins: {
      boundaries,
    },
    settings: {
      'import/resolver': {
        node: {
          extensions: ['.ts', '.js', '.mjs'],
        },
      },
      'boundaries/elements': [
        ...BOUNDED_CONTEXTS.map((ctx) => ({
          type: ctx,
          pattern: CONTEXT_PATTERNS[ctx],
          partialMatch: false,
        })),
        { type: 'shared-database', pattern: 'src/shared/database', partialMatch: false },
        { type: 'shared', pattern: 'src/shared', partialMatch: false },
        { type: 'config', pattern: 'src/config', partialMatch: false },
      ],
      'boundaries/files': [
        { pattern: 'src/{app,container,server}.ts', category: 'bootstrap', exclusive: true },
        { pattern: 'src/modules/*/index.ts', category: 'entrypoint', exclusive: true },
        { pattern: 'src/modules/*/models/domain/**/*.ts', category: 'domain' },
        { pattern: 'src/modules/*/controllers/**/*.ts', category: 'controller' },
        { pattern: 'src/modules/*/services/**/*.ts', category: 'service' },
        { pattern: 'src/modules/*/repositories/**/*.ts', category: 'repository' },
      ],
    },
    rules: {
      'boundaries/no-unknown-files': 'error',
      'boundaries/no-unknown-dependencies': 'error',
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          policies: [
            // Composition root & server bootstrap may depend on context public entrypoints, shared, and config.
            {
              from: { file: { categories: 'bootstrap' } },
              allow: [
                { to: { file: { categories: 'bootstrap' } } },
                { to: { element: { types: ['config', 'shared', 'shared-database'] } } },
                { to: { element: { types: BOUNDED_CONTEXTS }, file: { categories: 'entrypoint' } } },
              ],
            },
            // Config may depend on config and shared utilities, never on bounded contexts or database.
            {
              from: { element: { type: 'config' } },
              allow: [{ to: { element: { types: ['config', 'shared'] } } }],
            },
            // Shared infrastructure must stay context-agnostic.
            {
              from: { element: { types: ['shared', 'shared-database'] } },
              allow: [{ to: { element: { types: ['shared', 'shared-database', 'config'] } } }],
            },
            // Same-context internal dependencies + shared + approved cross-context entrypoints.
            ...BOUNDED_CONTEXTS.map((ctx) => ({
              from: { element: { type: ctx } },
              allow: [
                { to: { element: { type: ctx } } },
                { to: { element: { type: 'shared' } } },
                ...APPROVED_CONTEXT_EDGES[ctx].map((target) => ({
                  to: { element: { type: target }, file: { categories: 'entrypoint' } },
                })),
              ],
            })),
            // Enforce DIP: services, controllers, and domain models cannot import shared/database directly.
            {
              from: { file: { categories: ['service', 'controller', 'domain'] } },
              disallow: [{ to: { element: { type: 'shared-database' } } }],
              message: 'Services, controllers, and domain models cannot import shared/database directly (DIP).',
            },
            // Domain models must never depend on repositories, controllers, or services.
            {
              from: { file: { categories: 'domain' } },
              disallow: [{ to: { file: { categories: ['repository', 'controller', 'service'] } } }],
              message: 'Domain models cannot depend on repositories, controllers, or services.',
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      'src/modules/*/services/**/*.ts',
      'src/modules/*/controllers/**/*.ts',
      'src/modules/*/models/domain/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@prisma/*', 'prisma', '*shared/database*'],
              message: 'PrismaClient and shared/database imports are forbidden in domain, service, and controller layers (DIP).',
            },
          ],
        },
      ],
    },
  },
);

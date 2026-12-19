import { useAzureMonitor, type AzureMonitorOpenTelemetryOptions } from '@azure/monitor-opentelemetry';

export interface TelemetryInitResult {
  readonly enabled: boolean;
  readonly reason: 'initialized' | 'already_initialized' | 'missing_connection_string';
}

export interface TelemetryBootstrapOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly serviceName?: string;
  readonly useAzureMonitorFn?: (options: AzureMonitorOpenTelemetryOptions) => void;
}

/**
 * Reusable idempotent OpenTelemetry bootstrap controller backed by `@azure/monitor-opentelemetry`.
 * Never throws or logs connection strings when `APPLICATIONINSIGHTS_CONNECTION_STRING` is unset
 * (no-op in development and test environments).
 */
export function createTelemetryBootstrap() {
  let initialized = false;

  return {
    isInitialized(): boolean {
      return initialized;
    },
    initialize(options: TelemetryBootstrapOptions = {}): TelemetryInitResult {
      if (initialized) {
        return { enabled: true, reason: 'already_initialized' };
      }

      const sourceEnv = options.env ?? process.env;
      const connectionString = sourceEnv.APPLICATIONINSIGHTS_CONNECTION_STRING?.trim();
      if (!connectionString) {
        return { enabled: false, reason: 'missing_connection_string' };
      }

      const azureMonitorInit = options.useAzureMonitorFn ?? useAzureMonitor;
      azureMonitorInit({
        azureMonitorExporterOptions: {
          connectionString,
        },
        instrumentationOptions: {
          http: { enabled: true },
          postgreSql: { enabled: true },
          console: { enabled: false },
        },
      });

      initialized = true;
      return { enabled: true, reason: 'initialized' };
    },
  };
}

const defaultTelemetryBootstrap = createTelemetryBootstrap();

/**
 * Conditionally initializes Azure Monitor OpenTelemetry exactly once for the process.
 * Must be invoked at process entrypoint (`src/server.ts`) before importing Fastify/Prisma.
 */
export function initializeOpenTelemetry(options: TelemetryBootstrapOptions = {}): TelemetryInitResult {
  return defaultTelemetryBootstrap.initialize(options);
}

export function isOpenTelemetryInitialized(): boolean {
  return defaultTelemetryBootstrap.isInitialized();
}

// Auto-initialize safely when imported at the top of `src/server.ts` (no-op without connection string).
if (process.env.NODE_ENV !== 'test') {
  initializeOpenTelemetry();
}

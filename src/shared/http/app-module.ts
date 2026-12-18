import type { FastifyInstance } from 'fastify';
import type { ErrorMessages } from '../errors/error-handler';

/** Contract each bounded-context module exposes to mount its HTTP API on Fastify. */
export interface AppModule {
  prefix: string;
  routes: (fastify: FastifyInstance) => Promise<void>;
  errorMessages: ErrorMessages;
}

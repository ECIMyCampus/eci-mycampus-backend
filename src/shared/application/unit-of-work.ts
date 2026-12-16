declare const TX_CONTEXT_BRAND: unique symbol;

/**
 * Opaque database transaction handle passed across service and repository boundaries.
 * Consumers cannot forge a valid instance at runtime because active tokens are verified
 * against the private transaction registry in `shared/persistence`.
 */
export abstract class TransactionContext {
  private declare readonly [TX_CONTEXT_BRAND]: true;
}

export type UnitOfWorkIsolationLevel = 'ReadCommitted' | 'RepeatableRead';

export interface UnitOfWorkOptions {
  isolationLevel?: UnitOfWorkIsolationLevel;
}

/**
 * Application-level Atomic Unit of Work boundary.
 * Ensures business mutations, audit entries, and outbox notifications commit or roll back together.
 */
export interface IUnitOfWork {
  execute<T>(work: (tx: TransactionContext) => Promise<T>, options?: UnitOfWorkOptions): Promise<T>;
}

import type { IUnitOfWork, TransactionContext, UnitOfWorkOptions } from '../application/unit-of-work';

export interface StructuralTransactionRunner<TTx> {
  $transaction<T>(fn: (tx: TTx) => Promise<T>, options?: UnitOfWorkOptions): Promise<T>;
}

interface ActiveTransactionEntry {
  readonly client: unknown;
  active: boolean;
}

const ACTIVE_TRANSACTIONS = new WeakMap<object, ActiveTransactionEntry>();

export class InvalidTransactionContextError extends Error {
  constructor(message = 'Invalid, unowned, or closed TransactionContext.') {
    super(message);
    this.name = 'InvalidTransactionContextError';
  }
}

function allocateTransactionToken(client: unknown): TransactionContext {
  const token = Object.freeze(Object.create(null)) as TransactionContext;
  ACTIVE_TRANSACTIONS.set(token, { client, active: true });
  return token;
}

function releaseTransactionToken(token: TransactionContext): void {
  const entry = ACTIVE_TRANSACTIONS.get(token);
  if (entry) {
    entry.active = false;
  }
  ACTIVE_TRANSACTIONS.delete(token);
}

/**
 * Resolves the active transaction client bound to `token`.
 * Rejects forged objects, subclassed `TransactionContext` fakes, and closed transactions.
 */
export function unwrapTransactionClient<TTx>(token: TransactionContext): TTx {
  if (!token || typeof token !== 'object') {
    throw new InvalidTransactionContextError('TransactionContext must be an active transaction token.');
  }
  const entry = ACTIVE_TRANSACTIONS.get(token);
  if (!entry || !entry.active) {
    throw new InvalidTransactionContextError(
      'TransactionContext is forged, expired, or has already been committed/rolled back.',
    );
  }
  return entry.client as TTx;
}

/** Creates an `IUnitOfWork` bound to any Prisma-compatible `$transaction` runner. */
export function createPrismaUnitOfWork<TTx>(runner: StructuralTransactionRunner<TTx>): IUnitOfWork {
  return {
    async execute<T>(
      work: (tx: TransactionContext) => Promise<T>,
      options?: UnitOfWorkOptions,
    ): Promise<T> {
      return runner.$transaction(
        async (prismaTx) => {
          const token = allocateTransactionToken(prismaTx);
          try {
            return await work(token);
          } finally {
            releaseTransactionToken(token);
          }
        },
        options,
      );
    },
  };
}

/**
 * Executes `work` inside the existing `TransactionContext` if supplied, or opens a single
 * standalone transaction when called outside an outer Unit of Work. Never opens nested TXs.
 */
export function runInPrismaTransaction<TTx, TResult>(
  client: StructuralTransactionRunner<TTx>,
  tx: TransactionContext | undefined,
  work: (db: TTx) => Promise<TResult>,
): Promise<TResult> {
  if (tx !== undefined) {
    const activeTx = unwrapTransactionClient<TTx>(tx);
    return work(activeTx);
  }
  return client.$transaction(work);
}

import type { PrismaClient } from '@prisma/client';
import type { IUnitOfWork, TransactionContext, UnitOfWorkOptions } from '../application/unit-of-work';
import { createPrismaUnitOfWork } from '../persistence/prisma-transaction';

/**
 * Infrastructure `IUnitOfWork` backed by Prisma interactive `$transaction`.
 * Safe with PgBouncer transaction pooling (`:6432`) as all work inside `execute`
 * runs on a single PostgreSQL transaction without nested transactions.
 */
export class PrismaUnitOfWork implements IUnitOfWork {
  private readonly delegate: IUnitOfWork;

  constructor(prisma: PrismaClient) {
    this.delegate = createPrismaUnitOfWork(prisma);
  }

  execute<T>(work: (tx: TransactionContext) => Promise<T>, options?: UnitOfWorkOptions): Promise<T> {
    return this.delegate.execute(work, options);
  }
}

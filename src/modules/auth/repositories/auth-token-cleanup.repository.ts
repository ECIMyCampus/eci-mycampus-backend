export interface IAuthTokenCleanupRepository {
  /**
   * Deletes up to `batchSize` expired `RefreshToken` rows (`expires_at <= now` or
   * `absolute_expires_at <= now`). Unexpired revoked tokens MUST be preserved for
   * refresh-token reuse detection (`AuthServiceImpl.refreshToken`).
   */
  deleteExpiredRefreshTokensBatch(now: Date, batchSize: number): Promise<number>;

  /**
   * Clears expired `passwordResetToken` / `passwordResetExpiresAt` fields
   * (`password_reset_expires_at <= now`) on up to `batchSize` users without deleting accounts.
   */
  clearExpiredPasswordResetTokensBatch(now: Date, batchSize: number): Promise<number>;

  /**
   * Clears expired `emailVerificationToken` / `emailVerificationExpiresAt` fields
   * (`email_verification_expires_at <= now`) on up to `batchSize` users without deleting accounts.
   */
  clearExpiredEmailVerificationTokensBatch(now: Date, batchSize: number): Promise<number>;
}

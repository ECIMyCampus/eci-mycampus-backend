import type { UserRegistration } from '../models/domain/types';
import type { User } from '../models/domain/user';

export interface LoginParams {
  email: string;
  password: string;
  ipAddress?: string;
}

export interface LoginResult {
  user: User;
  refreshToken: string;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  issuedAt: Date;
}

export interface RefreshResult {
  user: User;
  newRefreshToken: string;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  issuedAt: Date;
}

export interface IAuthService {
  register(registration: UserRegistration, ipAddress?: string): Promise<{ user: User; verificationToken: string }>;
  login(params: LoginParams): Promise<LoginResult>;
  logout(refreshToken?: string, userId?: string, ipAddress?: string): Promise<void>;
  refreshToken(token: string): Promise<RefreshResult>;
  forgotPassword(email: string, ipAddress?: string): Promise<{ resetToken: string | null }>;
  resetPassword(token: string, newPassword: string, ipAddress?: string): Promise<void>;
  verifyEmail(token: string, ipAddress?: string): Promise<void>;
  resendVerification(email: string, ipAddress?: string): Promise<{ verificationToken: string }>;
  getUserById(id: string): Promise<User>;
}

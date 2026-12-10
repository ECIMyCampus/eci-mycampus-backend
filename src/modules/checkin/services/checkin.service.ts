import type { Actor } from '../../../shared/security/identity';
import type { QrCredentialResponseDTO, ScanCheckinResponseDTO } from '../models/dto/checkin.dto';

export type CheckinActor = Pick<Actor, 'id' | 'permissions'>;

export interface ICheckinService {
  generateCredential(registrationId: string, requesterUserId: string): Promise<QrCredentialResponseDTO>;
  scanAndCheckin(token: string, actor: CheckinActor, ipAddress?: string): Promise<ScanCheckinResponseDTO>;
}

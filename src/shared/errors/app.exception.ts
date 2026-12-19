/**
 * SINGLE backend exception hierarchy.
 * Each exception defines its semantic HTTP status code; the error handler
 * is the sole boundary that maps exceptions into ErrorResponseDTO.
 *
 *  400 BadRequestException          -> malformed input (typically raised by Zod at route boundaries)
 *  401 UnauthorizedException        -> missing or invalid token
 *  403 ForbiddenException           -> authenticated actor lacking required permissions
 *  404 ResourceNotFoundException    -> entity does not exist
 *  409 ConflictException            -> uniqueness collision or exhausted resource capacity
 *  422 BusinessRuleException        -> domain business rule violated
 *  422 InvalidStateException        -> illegal state transition
 */
export abstract class AppException extends Error {
  abstract readonly statusCode: number;
  abstract readonly error: string;
  readonly code?: string;

  protected constructor(message: string, code?: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class BadRequestException extends AppException {
  readonly statusCode = 400;
  readonly error = 'Bad Request';
  constructor(message = 'La solicitud contiene datos inválidos.', code?: string) {
    super(message, code);
  }
}

export class UnauthorizedException extends AppException {
  readonly statusCode = 401;
  readonly error = 'Unauthorized';
  constructor(message = 'Debes iniciar sesión para realizar esta acción.') {
    super(message);
  }
}

export class ForbiddenException extends AppException {
  readonly statusCode = 403;
  readonly error = 'Forbidden';
  constructor(message = 'No tienes permisos para realizar esta acción.', code?: string) {
    super(message, code);
  }
}

export class LocalAuthDisabledException extends ForbiddenException {
  constructor(message = 'Acceso habilitado únicamente con cuenta institucional de Microsoft.') {
    super(message, 'LOCAL_AUTH_DISABLED');
  }
}

export class OriginForbiddenException extends ForbiddenException {
  constructor(message = 'Acceso directo no autorizado fuera del perímetro de la plataforma.') {
    super(message, 'ORIGIN_VERIFICATION_FAILED');
  }
}

export class ResourceNotFoundException extends AppException {
  readonly statusCode = 404;
  readonly error = 'Not Found';
  constructor(message: string) {
    super(message);
  }
}

export class ConflictException extends AppException {
  readonly statusCode = 409;
  readonly error = 'Conflict';
  constructor(message: string) {
    super(message);
  }
}

export class BusinessRuleException extends AppException {
  readonly statusCode = 422;
  readonly error = 'Unprocessable Entity';
  constructor(message: string) {
    super(message);
  }
}

export class TooManyRequestsException extends AppException {
  readonly statusCode = 429;
  readonly error = 'Too Many Requests';
  constructor(message = 'Demasiadas solicitudes. Inténtalo de nuevo en unos instantes.') {
    super(message);
  }
}

export class InvalidStateException extends AppException {
  readonly statusCode = 422;
  readonly error = 'Unprocessable Entity';
  constructor(message: string) {
    super(message);
  }
}

export class PayloadTooLargeException extends AppException {
  readonly statusCode = 413;
  readonly error = 'Payload Too Large';
  readonly code = 'PAYLOAD_TOO_LARGE';
  constructor(message = 'El archivo excede el tamaño máximo permitido.') {
    super(message);
  }
}

export class BadGatewayException extends AppException {
  readonly statusCode = 502;
  readonly error = 'Bad Gateway';
  readonly code = 'STORAGE_UNAVAILABLE';
  constructor(message = 'El servicio de almacenamiento temporalmente no está disponible.') {
    super(message);
  }
}

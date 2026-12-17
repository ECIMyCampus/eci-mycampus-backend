export const MAX_TEXT_MODERATION_TIMEOUT_MS = 2_000;
export const MAX_EXTERNAL_MODERATION_TEXT_LENGTH = 8_000;

export type TextModerationContentKind = 'qa_question' | 'qa_answer';

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type TextModerationSource = 'external' | 'fallback_lexical' | 'lexical';

export interface TextModerationInput {
  /** Plain user text scrubbed before crossing any external boundary. */
  readonly text: string;
  readonly contentKind: TextModerationContentKind;
}

export interface TextModerationDecision {
  readonly allowed: boolean;
  readonly source: TextModerationSource;
  readonly degraded: boolean;
  readonly circuitState?: CircuitBreakerState;
  readonly reason?: string;
}

export interface PiiSanitizationResult {
  readonly sanitizedText: string;
  readonly hadPii: boolean;
  readonly redactedCategories: readonly string[];
  readonly safeForExternalModeration: boolean;
  readonly blockedReason?: string;
}

export interface TextModerationPort {
  moderate(input: TextModerationInput, signal?: AbortSignal): Promise<TextModerationDecision>;
}

export class ExternalModerationBlockedError extends Error {
  readonly reasonCode: string;

  constructor(reasonCode: string) {
    super(`External text moderation blocked: ${reasonCode}`);
    this.name = 'ExternalModerationBlockedError';
    this.reasonCode = reasonCode;
  }
}

const ZERO_WIDTH_AND_BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const MIXED_SCRIPT_CONFUSABLES_RE = /[\u0370-\u03FF\u0400-\u04FF\u0530-\u058F]/;

function stripControlAndZeroWidthChars(input: string): string {
  const withoutZeroWidth = input.replace(ZERO_WIDTH_AND_BIDI_RE, '');
  let result = '';
  for (let i = 0; i < withoutZeroWidth.length; i += 1) {
    const code = withoutZeroWidth.charCodeAt(i);
    const isAllowedWhitespace = code === 0x09 || code === 0x0a || code === 0x0d;
    const isAsciiControl = (code <= 0x1f && !isAllowedWhitespace) || code === 0x7f;
    if (!isAsciiControl) {
      result += withoutZeroWidth[i];
    }
  }
  return result;
}

const EMAIL_RE = /(?:mailto:\s*)?[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi;
const OBFUSCATED_EMAIL_RE =
  /\b[a-zA-Z0-9._%+-]+\s*(?:\(\s*(?:at|arroba)\s*\)|\[\s*(?:at|arroba)\s*\]|\s+(?:arroba|at)\s+)\s*[a-zA-Z0-9.-]+\s*(?:\.|\(\s*(?:dot|punto)\s*\)|\[\s*(?:dot|punto)\s*\])\s*[a-zA-Z]{2,}\b/gi;
const SOCIAL_HANDLE_RE = /(^|[\s(,;:])@[a-zA-Z0-9_.-]{3,32}\b/g;

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

const BEARER_OR_JWT_RE =
  /(?:\b(?:Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)/gi;
const SECRET_PREFIX_RE =
  /\b(?:sk_(?:live|test)_[A-Za-z0-9]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pou]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{20,}|sq0[a-z]{3}-[0-9A-Za-z_-]{16,})\b/g;
const LABELED_CREDENTIAL_RE =
  /\b(contrase[ñn]a|clave(?:\s+de\s+acceso)?|password|passwd|passcode|pin(?:\s+de\s+acceso)?|c[óo]digo\s+(?:otp|2fa|verificaci[óo]n|acceso)|api[_-]?key|secret(?:o)?|access[_-]?token|refresh[_-]?token)(\s*(?:es\b\s*[:=-]?|[:=])\s*)(?!para\b|del\b|de\b|en\b|que\b|\[redacted-)([^\s,;'"`)]{3,})/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|email|correo|code|secret|password|passwd|authorization|key|apikey|api_key|user|userId|actorId|organizerId|moderatorId|reviewerId|reporterId|targetUserId|recipientId|answeredBy|reviewedBy|access_token|refresh_token|id_token|sig|signature|phone|telefono|document|documento|cedula|name|nombre|address|direccion|oid|microsoftOid)=)(?!\[redacted-)([^&#\s)]+)/gi;

const LABELED_DOCUMENT_ID_RE =
  /\b(?:C\.?\s*C\.?|T\.?\s*I\.?|C\.?\s*E\.?|R\.?\s*U\.?\s*T\.?|N\.?\s*I\.?\s*T\.?|P\.?\s*E\.?\s*P\.?|P\.?\s*P\.?\s*T\.?|c[eé]dula(?:\s+de\s+(?:ciudadan[ií]a|extranjer[ií]a))?|tarjeta\s+de\s+identidad|registro\s+civil|documento(?:\s+de\s+identidad)?|identificaci[óo]n|pasaporte|carn[eé]t?|c[óo]digo\s+(?:estudiantil|de\s+estudiante|universitario)|dni|ruc|id)(?=\s|\.|#|:|=|\d)\s*(?:no\.?|nro\.?|n[úu]mero|#|:|=|es\b)?\s*(?:[A-Z]{1,3}[-\s]?)?(?:\d[\d.-]{3,16}\d|[A-Z]{1,3}\d{5,9})\b/gi;

const LABELED_PHONE_RE =
  /\b(?:tel[eé]fono|cel(?:ular)?|m[óo]vil|whatsapp|wpp|ll[aá]m(?:a|ar|ame)(?:\s+al)?)\s*(?:no\.?|n[úu]mero|#|:|=|es\b)?\s*(?:\+?\d[\d\s().-]{6,16}\d)\b/gi;
const PHONE_RE =
  /(?:\btel:\s*)?(?:(?:\(\+?57\)|\+?57)[\s.-]*(?:\((?:3\d{2}|60[1-8])\)|(?:3\d{2}|60[1-8]))[\s.-]*\d{3}[\s.-]*\d{4}|(?:\(\+?57\)|\+?57)[\s.-]*\d{7,10}|\((?:3\d{2}|60[1-8])\)[\s.-]*\d{3}[\s.-]*\d{4}|(?:3\d{2}|60[1-8])[\s.-]?\d{3}[\s.-]?\d{4}|\+\d{1,3}[\s.-]+\(?\d{1,4}\)?[\s.-]+\d{3,4}[\s.-]+\d{3,4})\b/gi;

const URBAN_ADDRESS_TAIL =
  '(?:(?:,\\s*|\\s+)(?:apto|apartamento|apt\\.?|int(?:erior)?|torre|casa|bloque|edif(?:icio)?|piso|local|oficina|of\\.?)\\s*[a-zA-Z0-9-]{1,10}){0,3}';
const COLOMBIAN_STREET_ADDRESS_RE = new RegExp(
  `\\b(?:calle|cll\\.?|cl\\.?|carrera|cra\\.?|cr\\.?|kr\\.?|avenida(?:\\s+(?:calle|carrera))?|av\\.?|ac|ak|diagonal|diag\\.?|dg\\.?|transversal|transv\\.?|tv\\.?|trv\\.?|autopista(?:\\s+(?:norte|sur))?|circunvalar)\\s+(?:(?:n[úu]m(?:ero)?\\.?|no\\.?)\\s*)?(?:\\d{1,3}\\s*[a-zA-Z]?(?:\\s*(?:bis|sur|norte|este|oeste))?\\s*(?:(?:#|no\\.?|n[°ºo.])\\s*\\d{1,3}\\s*[a-zA-Z]?(?:\\s*(?:bis|sur|norte|este|oeste))?(?:\\s*[-–]\\s*\\d{1,3})?|\\d{1,3}\\s*[a-zA-Z]?\\s*[-–]\\s*\\d{1,3})${URBAN_ADDRESS_TAIL}|\\d{1,3}\\s*[a-zA-Z]?(?:\\s*(?:bis|sur|norte))?\\s+(?:con|y)\\s+(?:calle|cl\\.?|cll\\.?|carrera|cra\\.?|kr\\.?|av\\.?|dg\\.?|tv\\.?)\\s+\\d{1,3}\\s*[a-zA-Z]?${URBAN_ADDRESS_TAIL}|[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+){0,2}\\s*(?:#|no\\.?|n[°º])\\s*\\d{1,3}\\s*[a-zA-Z]?(?:\\s*[-–]\\s*\\d{1,3})?${URBAN_ADDRESS_TAIL}|(?:km|kil[óo]metro)\\s*\\d{1,3}(?:[.,]\\d+)?\\b)`,
  'gi',
);
const HIGHWAY_KM_ADDRESS_RE =
  /\b(?:km|kil[óo]metro)\s+\d{1,3}(?:[.,]\d+)?\s+(?:v[ií]a|autopista|carretera)\s+[A-Za-zÁÉÍÓÚÑáéíóúñ]+(?:\s+[A-Za-zÁÉÍÓÚÑáéíóúñ]+){0,2}\b/gi;
const ENGLISH_STREET_ADDRESS_RE =
  /\b\d{1,5}\s+(?:[A-Z][a-z]+\s+){1,3}(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Boulevard|Blvd\.?|Drive|Dr\.?|Lane|Ln\.?|Terrace|Court|Ct\.?)\b/g;
const RESIDENTIAL_AREA_RE =
  /\b(?:(?:barrio|vereda|conjunto(?:\s+residencial)?|urbanizaci[óo]n|urb\.?|sector|finca)\s+(?:(?:el|la|los|las)\s+)?[A-ZÁÉÍÓÚÜÑa-záéíóúüñ][a-záéíóúüñ]{1,20}(?:\s+(?:de|del|el|la|los|las)?\s*[A-ZÁÉÍÓÚÜÑa-záéíóúüñ][a-záéíóúüñ]{1,20}){0,2}|(?:mz|manzana)\s*[a-zA-Z0-9-]+\s*(?:casa|lt|lote|#|no\.?)\s*[a-zA-Z0-9-]+|(?:apartamento|apto|interior|int\.?)\s*\d{1,5}[a-zA-Z]?|c[óo]digo\s+postal\s*[:=]?\s*\d{4,6})\b/gi;
const LABELED_ADDRESS_RE =
  /\b((?:mi\s+)?(?:direcci[óo]n(?:\s+(?:de\s+)?(?:residencia|casa|env[ií]o))?|domicilio|residencia)\s*(?:es\b\s*[:=-]?|[:=])\s*)(?!\[redacted-)([^.!?\n]{4,100})/gi;
const LIVE_AT_ADDRESS_RE =
  /\b(vivo\s+en\s+(?:el\s+|la\s+)?)(?!\[redacted-)(?:(?:barrio|vereda|conjunto|casa|finca|sector|urbanizaci[óo]n|[A-ZÁÉÍÓÚÑ][a-záéíóúüñ]+)\s*[^.!?\n,;]{0,60})/gi;

const FORMATTED_NUMERIC_ID_RE = /(?<!\d)\d{1,3}(?:\.\d{3}){2,3}(?:-\d)?\b/g;
const GROUPED_NUMERIC_ID_RE = /\b\d{2,4}(?:[\s.-]\d{3,4}){2,3}(?:-\d)?\b/g;
const UNLABELED_DIGIT_ID_RE = /(?<!\d)\d{6,19}(?!\d)/g;
const SPACED_OBFUSCATED_DIGITS_RE = /(?<!\d)(?:\d\s+){5,18}\d(?!\d)/g;
const UNLABELED_ALPHANUMERIC_ID_RE = /\b[A-Z]{2}\d{6,9}\b/g;

const PLACEHOLDER_RE = /\[redacted-[a-z-]+\]/g;
const ISO_OR_SLASH_DATE_RE =
  /\b(?:(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|1[0-2])\/(?:19|20)\d{2})\b/g;
const CLOCK_TIME_RE = /\b\d{1,2}:\d{2}(?:\s*(?:am|pm|a\.m\.|p\.m\.))?\b/gi;
const CAMPUS_ROOM_CODE_RE = /\b[a-zA-Z]{1,2}-\d{1,4}[a-zA-Z]?\b/g;

// Closed-world allowlist of verified non-PII Spanish functional, campus, and academic tokens.
// Intentionally excludes words that double as common first names or surnames (e.g. "luz", "rosa",
// "julio", "abril", "torres", "flores", "delgado", "blanco", "moreno", "franco", "campos", "valencia").
// Any word outside this verified set triggers fail-closed local fallback (`safeForExternalModeration: false`).
const SAFE_SPANISH_CAMPUS_LEXICON = new Set([
  // Function words, pronouns, prepositions, conjunctions, quantifiers
  'al', 'algo', 'algun', 'alguna', 'algunas', 'alguno', 'algunos', 'alla', 'alli', 'ambas', 'ambos',
  'ante', 'antes', 'aqui', 'asi', 'aun', 'aunque', 'bajo', 'bastante', 'bien', 'cada', 'casi', 'cerca',
  'como', 'con', 'conmigo', 'contra', 'cual', 'cuales', 'cualquier', 'cualquiera', 'cuando', 'cuanta',
  'cuantas', 'cuanto', 'cuantos', 'cuya', 'cuyo', 'de', 'debajo', 'del', 'demas', 'demasiado', 'dentro',
  'desde', 'despues', 'detras', 'donde', 'durante', 'el', 'ella', 'ellas', 'ello', 'ellos', 'en',
  'encima', 'entonces', 'entre', 'era', 'eran', 'eres', 'es', 'esa', 'esas', 'ese', 'eso', 'esos',
  'esta', 'estaba', 'estaban', 'estado', 'estamos', 'estan', 'estar', 'estara', 'estas', 'este', 'esto',
  'estos', 'fue', 'fueron', 'fui', 'ha', 'haber', 'habia', 'habra', 'hace', 'hacen', 'hacer', 'hacia',
  'han', 'has', 'hasta', 'hay', 'haya', 'he', 'hemos', 'hola', 'hoy', 'incluso', 'la', 'las', 'le',
  'les', 'lo', 'los', 'luego', 'manana', 'mas', 'me', 'mediante', 'menos', 'mi', 'mientras', 'mis',
  'misma', 'mismo', 'mismos', 'mucha', 'muchas', 'mucho', 'muchos', 'muy', 'nada', 'nadie', 'ni',
  'ningun', 'ninguna', 'ninguno', 'no', 'nos', 'nosotros', 'nuestra', 'nuestras', 'nuestro', 'nuestros',
  'nunca', 'os', 'otra', 'otras', 'otro', 'otros', 'para', 'pero', 'poca', 'pocas', 'poco', 'pocos',
  'podemos', 'poder', 'podra', 'podran', 'podria', 'podrian', 'por', 'porque', 'primera', 'primero',
  'pronto', 'pues', 'que', 'quien', 'quienes', 'quiza', 'quizas', 'se', 'sea', 'segun', 'ser', 'sera',
  'seran', 'si', 'siempre', 'sin', 'sino', 'sobre', 'solamente', 'solo', 'somos', 'son', 'soy', 'su',
  'sus', 'tal', 'tambien', 'tampoco', 'tan', 'tanta', 'tanto', 'tantos', 'tarde', 'te', 'temprano',
  'tendremos', 'tendra', 'tenemos', 'tener', 'tengo', 'ti', 'tiene', 'tienen', 'toda', 'todas', 'todo',
  'todos', 'tu', 'tus', 'una', 'unas', 'uno', 'unos', 'usted', 'ustedes', 'va', 'vamos', 'van',
  'varias', 'varios', 'vez', 'vosotros', 'ya', 'yo',
  // Campus/academic verbs
  'abre', 'abren', 'abrir', 'abierto', 'abierta', 'acepta', 'aceptan', 'acceder', 'acceso', 'aclara',
  'acompanar', 'actualizar', 'actualizada', 'actualizado', 'aplica', 'aplican', 'aprender', 'aprobar',
  'aprobado', 'aprobada', 'asistir', 'asisten', 'asistira', 'asistiran', 'avisa', 'avisar', 'ayuda',
  'ayudar', 'buscar', 'cambia', 'cambiar', 'cancelar', 'cancelado', 'cerrar', 'cierra', 'confirmar',
  'confirmado', 'confirmada', 'conocer', 'consultar', 'contar', 'contamos', 'continuar', 'corregir',
  'cuesta', 'cumplir', 'da', 'dan', 'dar', 'debe', 'deben', 'deber', 'deberia', 'decir', 'deja', 'dejar',
  'descargar', 'disponible', 'disponibles', 'dura', 'durar', 'editar', 'empezar', 'empieza', 'encontrar',
  'encuentra', 'ensenar', 'entender', 'entrar', 'entrega', 'entregar', 'entregara', 'envia', 'enviar',
  'escribir', 'escribo', 'escuchar', 'esperar', 'estudiar', 'evaluar', 'exige', 'existe', 'existen',
  'explicar', 'falta', 'faltan', 'funciona', 'garantiza', 'generar', 'guardar', 'habilita', 'habilitado',
  'hablar', 'haciendo', 'haga', 'incluye', 'incluyen', 'incluir', 'indica', 'indicar', 'informar',
  'ingresa', 'ingresar', 'inicia', 'iniciar', 'inscribir', 'inscribirme', 'inscribirse', 'inscrito',
  'inscritos', 'ir', 'ire', 'leer', 'llamo', 'llega', 'llegar', 'lleva', 'llevar', 'manejar',
  'mantener', 'marcar', 'mostrar', 'necesita', 'necesitamos', 'necesitan', 'necesito', 'obtener',
  'ofrece', 'ofrecen', 'olvidar', 'organiza', 'organizar', 'pagar', 'participar', 'pasa', 'pasar',
  'pedir', 'permite', 'permiten', 'permitir', 'pierde', 'planear', 'preguntar', 'pregunto', 'presentar',
  'prestar', 'priorizar', 'prohibe', 'prohibida', 'prohibido', 'publica', 'publicado', 'publicar',
  'pueda', 'pueden', 'puede', 'puedo', 'queda', 'quedan', 'quedar', 'quiere', 'quieren', 'quiero',
  'realiza', 'realizan', 'realizar', 'recibe', 'recibir', 'recomienda', 'recordar', 'recuperar',
  'registrar', 'registrarse', 'registro', 'reprogramar', 'requiere', 'requieren', 'reserva', 'reservar',
  'responde', 'responder', 'revisar', 'sabe', 'saben', 'saber', 'salir', 'seguir', 'sirve', 'solicita',
  'solicitar', 'solicito', 'subir', 'sucede', 'sugiere', 'tarda', 'termina', 'terminar', 'toma',
  'tomar', 'trabajar', 'trae', 'traer', 'trata', 'usar', 'utilizar', 'vale', 'validar', 'ven', 'venir',
  'ver', 'verifica', 'verificar', 'visitar', 'vivo', 'volver',
  // Academic, campus logistics, time & verified non-PII domain terms
  'academica', 'academico', 'accesibilidad', 'actividad', 'actividades', 'actualizacion', 'acuerdo',
  'administracion', 'admision', 'aforo', 'agenda', 'agua', 'aire', 'almuerzo', 'alterna', 'alternativo',
  'ambiente', 'analisis', 'anexo', 'ano', 'anos', 'anterior', 'anuncio', 'api', 'aplicacion', 'apoyo',
  'aprendizaje', 'archivo', 'area', 'areas', 'asignatura', 'asistencia', 'asistente', 'asistentes',
  'atencion', 'auditorio', 'aula', 'aulas', 'aviso', 'beca', 'biblioteca', 'bicicleta', 'bicicletas',
  'bienvenida', 'bloque', 'bloques', 'bloqueado', 'boleta', 'borrador', 'breve', 'cafe', 'cafeteria',
  'calculo', 'calendario', 'calidad', 'cambio', 'cambios', 'camino', 'campus', 'canal', 'cancelacion',
  'cantidad', 'capacidad', 'capacitacion', 'carga', 'carne', 'carnet', 'carrera', 'carta', 'caso',
  'categoria', 'cedula', 'celular', 'centro', 'cerrado', 'certificacion', 'certificado', 'certificados',
  'charla', 'charlas', 'checkin', 'ciencia', 'ciencias', 'cierre', 'cita', 'clase', 'clases', 'clave',
  'codigo', 'codigos', 'coliseo', 'colombia', 'colombiana', 'comentario', 'comision', 'companero',
  'companeros', 'competencia', 'completa', 'completo', 'computacion', 'computador', 'computadora',
  'comunicacion', 'comunidad', 'conferencia', 'confirmacion', 'congreso', 'conocimiento', 'consulta',
  'contacto', 'contenido', 'copia', 'correccion', 'correo', 'corto', 'cosa', 'cosas', 'costo', 'costos',
  'credencial', 'credenciales', 'credito', 'creditos', 'cronograma', 'cuarto', 'cuenta', 'cuestionario',
  'cultural', 'cupo', 'cupos', 'curso', 'cursos', 'dato', 'datos', 'debate', 'decano', 'declaracion',
  'departamento', 'deporte', 'derecho', 'descarga', 'descripcion', 'descuento', 'detalle', 'detalles',
  'dia', 'dias', 'digital', 'diploma', 'direccion', 'directo', 'discapacidad', 'disponibilidad',
  'distancia', 'doc', 'docente', 'docentes', 'documento', 'documentos', 'duda', 'dudas', 'duracion',
  'economia', 'edicion', 'edificio', 'edificios', 'educacion', 'egresado', 'egresados', 'ejemplo',
  'ejercicios', 'electrica', 'electrico', 'electronica', 'electronico', 'email', 'emergencia',
  'empresa', 'encuesta', 'enlace', 'entrada', 'entradas', 'entrega', 'entrenamiento', 'envio', 'equipo',
  'equipos', 'error', 'escala', 'escenario', 'escuela', 'espacio', 'espacios', 'espanol', 'especial',
  'especifico', 'estadistica', 'estado', 'estudiante', 'estudiantes', 'estudio', 'etapa', 'etiqueta',
  'evaluacion', 'evento', 'eventos', 'evidencia', 'examen', 'excel', 'exposicion', 'externa', 'externo',
  'extra', 'facultad', 'fallo', 'fecha', 'fechas', 'feria', 'ferias', 'ficha', 'fila', 'fin', 'final',
  'fisica', 'fisico', 'formato', 'formulario', 'foro', 'foto', 'fotos', 'frase', 'frente', 'fuente',
  'funcion', 'futuro', 'galeria', 'general', 'gente', 'gestion', 'grado', 'gratis', 'gratuita',
  'gratuito', 'grupo', 'grupos', 'guia', 'habilitacion', 'herramienta', 'herramientas', 'hibrida',
  'hibrido', 'hora', 'horario', 'horarios', 'horas', 'http', 'https', 'id', 'idea', 'identidad',
  'identificacion', 'idioma', 'imagen', 'imagenes', 'implementacion', 'importante', 'inconveniente',
  'indicacion', 'indicaciones', 'indice', 'indumentaria', 'industrial', 'info', 'informacion', 'informe',
  'ingenieria', 'ingreso', 'inicial', 'inicio', 'inscripcion', 'inscripciones', 'instalaciones',
  'institucion', 'instructivo', 'interes', 'interesados', 'internet', 'invitacion', 'invitado',
  'invitados', 'itinerario', 'jornada', 'jornadas', 'jueves', 'justificacion', 'laboratorio',
  'laboratorios', 'lado', 'laptop', 'larga', 'largo', 'lectura', 'lenguaje', 'limite', 'linea', 'link',
  'lista', 'listado', 'llamada', 'llegada', 'lluvia', 'local', 'logistica', 'logistico', 'lugar',
  'lugares', 'lunes', 'madrugada', 'maestria', 'manual', 'mapa', 'martes', 'masiva', 'matematica',
  'matematicas', 'material', 'materiales', 'matricula', 'maxima', 'maximo', 'mecanica', 'mecanico',
  'media', 'medio', 'medios', 'mejor', 'mejora', 'memoria', 'mensaje', 'mensajes', 'menu', 'mes',
  'mesas', 'metodologia', 'miercoles', 'minima', 'minimo', 'minuto', 'minutos', 'modalidad',
  'moderacion', 'modulo', 'momento', 'monto', 'motivo', 'movilidad', 'multimedia', 'mundo', 'musica',
  'musical', 'nacion', 'nacional', 'nivel', 'noche', 'nombre', 'norma', 'normas', 'nota', 'notas',
  'noticia', 'noticias', 'notificacion', 'nueva', 'nuevo', 'numero', 'objetivo', 'obligacion',
  'obligatoria', 'obligatorio', 'obra', 'observacion', 'ocasion', 'oficina', 'opcion', 'opciones',
  'oportunidad', 'orden', 'organizacion', 'organizador', 'organizadores', 'oriente', 'origen', 'outbox',
  'pagina', 'pago', 'palabra', 'palabras', 'panel', 'paneles', 'pantalla', 'papel', 'paquete', 'par',
  'parqueadero', 'parte', 'participacion', 'participante', 'participantes', 'pasado', 'pase', 'pasillo',
  'paso', 'pasaporte', 'password', 'pausa', 'pedido', 'pendiente', 'perfil', 'periodo', 'permiso',
  'persona', 'personal', 'personas', 'peticion', 'piso', 'pisos', 'plan', 'planta', 'plataforma',
  'plaza', 'plazo', 'pm', 'am', 'politica', 'ponencia', 'ponente', 'ponentes', 'portatil', 'porteria',
  'posibilidad', 'posicion', 'posgrado', 'poster', 'practica', 'practicas', 'precio', 'precios',
  'pregunta', 'preguntas', 'pregrado', 'premio', 'premios', 'preparacion', 'presencia', 'presencial',
  'presentacion', 'prestamo', 'previa', 'previo', 'principal', 'privacidad', 'privada', 'privado',
  'problema', 'problemas', 'proceso', 'prof', 'profe', 'profesional', 'programa', 'programacion',
  'progreso', 'proyecto', 'proyectos', 'prueba', 'pruebas', 'publica', 'publico', 'puerta', 'puesto',
  'punto', 'puntos', 'qr', 'queja', 'quimica', 'quinto', 'rango', 'rapida', 'rapido', 'razon', 'real',
  'recepcion', 'receso', 'reclamo', 'recomendacion', 'recompensa', 'recorrido', 'recurso', 'recursos',
  'red', 'redes', 'reembolso', 'referencia', 'refrigerio', 'refrigerios', 'regla', 'reglas', 'reglamento',
  'reingreso', 'relacion', 'reloj', 'reporte', 'representante', 'requisito', 'requisitos', 'reserva',
  'reservas', 'reset', 'resolucion', 'responsable', 'respuesta', 'respuestas', 'resultado', 'resumen',
  'retraso', 'reunion', 'revision', 'riesgo', 'rol', 'roles', 'ruta', 'sabado', 'sala', 'salas',
  'salida', 'salon', 'salones', 'salud', 'seccion', 'secretaria', 'sector', 'sede', 'seguimiento',
  'segunda', 'segundo', 'seguridad', 'seguro', 'semana', 'semanas', 'semestre', 'seminario', 'seminarios',
  'semillero', 'semilleros', 'senal', 'sesion', 'sesiones', 'siguiente', 'siguientes', 'silencio',
  'simposio', 'simultanea', 'sistema', 'sistemas', 'sitio', 'situacion', 'software', 'solicitud',
  'solucion', 'soporte', 'subida', 'suceso', 'sugerencia', 'sujeto', 'suma', 'suplente', 'tablet',
  'taller', 'talleres', 'tardanza', 'tarifa', 'tarjeta', 'tarea', 'tasa', 'teatro', 'tecnica', 'tecnico',
  'tecnologia', 'tel', 'telefono', 'tema', 'temas', 'tematica', 'temperatura', 'test', 'tiempo',
  'tiempos', 'tienda', 'tipo', 'tipos', 'titulo', 'token', 'toma', 'tomas', 'torneo', 'total', 'trabajo',
  'trabajos', 'tramite', 'transmision', 'transporte', 'traslado', 'turno', 'tutor', 'tutoria',
  'ubicacion', 'ultima', 'ultimo', 'unidad', 'universidad', 'universitaria', 'universitario', 'url',
  'uso', 'usuario', 'usuarios', 'util', 'vacante', 'validacion', 'valido', 'valor', 'variante', 'vecino',
  'vectorial', 'velocidad', 'ventaja', 'ventana', 'verdad', 'verificacion', 'version', 'vestimenta',
  'via', 'video', 'viernes', 'vigencia', 'vinculo', 'virtual', 'virtualidad', 'visita', 'visitante',
  'visitantes', 'vista', 'volumen', 'voto', 'web', 'wifi', 'zona', 'zonas',
  // Non-PII es-CO profanity stems allowed to reach moderation tests without falsely triggering name uncertainty
  'gonorrea', 'hijueputa', 'malparido', 'malparidos', 'maricon', 'mierda',
]);

const HONORIFIC_NAME_RE =
  /\b((?:Sr\.?|Sra\.?|Srta\.?|Dr\.?|Dra\.?|Ing\.?|Prof\.?(?:esor|esora)?|Docente|Lic\.?|Mg\.?|Abg\.?|Arq\.?|Est\.?|Don|Doña))\s+([A-ZÁÉÍÓÚÜÑ][a-záéíóúüñ]{1,24}(?:\s+(?:de|del|la|las|los|y)\s+[A-ZÁÉÍÓÚÜÑ][a-záéíóúüñ]{1,24}|\s+[A-ZÁÉÍÓÚÜÑ][a-záéíóúüñ]{1,24}){0,3})\b/g;

const NAME_PART_NEXT_TOKEN =
  '(?!y\\b|e\\b|o\\b|pero\\b|porque\\b|para\\b|en\\b|con\\b|sin\\b|por\\b|que\\b|sobre\\b|si\\b|no\\b|necesito\\b|quiero\\b|tengo\\b|solicito\\b|pregunto\\b)[a-záéíóúüñA-ZÁÉÍÓÚÜÑ]{2,24}';

const LABELED_NAME_CUE_RE = new RegExp(
  `\\b((?:mi\\s+nombre(?:\\s+completo)?\\s+es|me\\s+llamo|nombre(?:\\s+completo)?\\s*[:=]|atentamente\\s*,|cordialmente\\s*,|atte\\.?,|firma(?:do)?\\s*[:=]|remitente\\s*[:=]|contacto\\s*[:=]|autor(?:a)?\\s*[:=])\\s+)(?!\\[redacted-)(${NAME_PART_NEXT_TOKEN}(?:\\s+(?:(?:de|del|la|las|los)\\s+)?${NAME_PART_NEXT_TOKEN}){0,3})`,
  'gi',
);

const INTRO_SOY_RE = new RegExp(
  `(^|[.!?,]\\s+|hola[,!]?\\s+)(soy\\s+)(?!\\[redacted-)(${NAME_PART_NEXT_TOKEN}(?:\\s+${NAME_PART_NEXT_TOKEN}){0,3})`,
  'gi',
);

const GENERIC_SOY_ROLES = new Set([
  'estudiante',
  'egresado',
  'egresada',
  'docente',
  'profesor',
  'profesora',
  'asistente',
  'organizador',
  'organizadora',
  'administrador',
  'administradora',
  'coordinador',
  'coordinadora',
  'participante',
  'candidato',
  'candidata',
  'menor',
  'mayor',
  'nuevo',
  'nueva',
  'el',
  'la',
  'un',
  'una',
  'de',
  'del',
  'quien',
  'muy',
  'poco',
  'parte',
  'miembro',
  'jefe',
  'invitado',
  'invitada',
]);

const NAME_CONNECTORS = new Set(['de', 'del', 'la', 'las', 'los', 'y']);

const TITLECASE_STOP_AND_CAMPUS_WORDS = new Set([
  'a',
  'al',
  'el',
  'la',
  'los',
  'las',
  'un',
  'una',
  'unos',
  'unas',
  'y',
  'o',
  'e',
  'en',
  'de',
  'del',
  'para',
  'por',
  'con',
  'sin',
  'sobre',
  'entre',
  'hasta',
  'desde',
  'durante',
  'segun',
  'hola',
  'buenos',
  'buenas',
  'dias',
  'tardes',
  'noches',
  'muchas',
  'gracias',
  'por',
  'favor',
  'estimado',
  'estimada',
  'estimados',
  'estimadas',
  'querido',
  'querida',
  'apreciado',
  'apreciada',
  'si',
  'no',
  'es',
  'son',
  'esta',
  'estan',
  'hay',
  'habra',
  'puedo',
  'puede',
  'pueden',
  'debo',
  'debe',
  'quiero',
  'necesito',
  'tiene',
  'tienen',
  'cual',
  'cuales',
  'como',
  'cuando',
  'donde',
  'quien',
  'quienes',
  'que',
  'mensaje',
  'pregunta',
  'respuesta',
  'edicion',
  'actualizacion',
  'nota',
  'aviso',
  'info',
  'informacion',
  'correccion',
  'organizacion',
  'estudiantes',
  'docentes',
  'profesores',
  'organizadores',
  'asistentes',
  'companeros',
  'equipo',
  'comunidad',
  'todos',
  'escuela',
  'colombiana',
  'ingenieria',
  'universidad',
  'facultad',
  'bloque',
  'auditorio',
  'laboratorio',
  'campus',
  'salon',
  'aula',
  'biblioteca',
  'cafeteria',
  'parqueadero',
  'coliseo',
  'colombia',
  'bogota',
  'medellin',
  'cali',
  'barranquilla',
  'cartagena',
  'chia',
  'cundinamarca',
  'sistemas',
  'civil',
  'industrial',
  'electronica',
  'electrica',
  'mecanica',
  'biomedica',
  'ambiental',
  'estadistica',
  'matematicas',
  'fisica',
  'quimica',
  'biologia',
  'economia',
  'administracion',
  'semillero',
  'semana',
  'jornada',
  'simposio',
  'congreso',
  'seminario',
  'feria',
  'taller',
  'charla',
  'cultural',
  'universitaria',
  'academica',
  'academico',
  'microsoft',
  'google',
  'teams',
  'zoom',
  'entra',
  'mycampus',
  'canvas',
  'moodle',
  'excel',
  'word',
  'office',
  'powerpoint',
  'python',
  'java',
  'react',
  'node',
  'docker',
  'linux',
  'windows',
  'android',
  'lunes',
  'martes',
  'miercoles',
  'jueves',
  'viernes',
  'sabado',
  'domingo',
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
  'santa',
  'san',
  'norte',
  'sur',
  'oriente',
  'occidente',
  'centro',
]);

const COMMON_FIRST_NAMES = new Set([
  'alejandra',
  'alejandro',
  'alfredo',
  'alvaro',
  'andrea',
  'andres',
  'angela',
  'angelica',
  'antonio',
  'antonella',
  'arturo',
  'beatriz',
  'benjamin',
  'brandon',
  'brayan',
  'camilo',
  'camila',
  'carlos',
  'carmen',
  'carolina',
  'catalina',
  'cesar',
  'christian',
  'clara',
  'claudia',
  'cristian',
  'daniel',
  'daniela',
  'dario',
  'david',
  'diana',
  'diego',
  'eduardo',
  'elena',
  'emiliano',
  'emily',
  'emmanuel',
  'enrique',
  'ernesto',
  'esteban',
  'fabian',
  'fabio',
  'felipe',
  'fernanda',
  'fernando',
  'francisco',
  'gabriel',
  'gabriela',
  'german',
  'gustavo',
  'hector',
  'hernan',
  'isabel',
  'isabella',
  'ivan',
  'jaime',
  'james',
  'javier',
  'jeronimo',
  'jessica',
  'jhon',
  'jhonatan',
  'joaquin',
  'john',
  'jonathan',
  'jorge',
  'jose',
  'juan',
  'juana',
  'julia',
  'julian',
  'juliana',
  'karen',
  'karla',
  'kevin',
  'laura',
  'leonardo',
  'liliana',
  'lina',
  'lorena',
  'lucas',
  'lucia',
  'luis',
  'luisa',
  'manuela',
  'marcela',
  'marco',
  'marcos',
  'maria',
  'mariana',
  'mariano',
  'marta',
  'martha',
  'martin',
  'mary',
  'mateo',
  'mauricio',
  'michael',
  'miguel',
  'monica',
  'natalia',
  'nicolas',
  'oscar',
  'pablo',
  'paola',
  'patricia',
  'patricio',
  'paula',
  'pedro',
  'rafael',
  'ramiro',
  'raul',
  'ricardo',
  'robert',
  'roberto',
  'rodrigo',
  'salome',
  'samuel',
  'sandra',
  'santiago',
  'sara',
  'sarah',
  'sebastian',
  'sergio',
  'simon',
  'sofia',
  'steven',
  'stiven',
  'tatiana',
  'teresa',
  'thomas',
  'tomas',
  'valentina',
  'valeria',
  'veronica',
  'victor',
  'viviana',
  'william',
  'ximena',
  'xiomara',
  'yolanda',
  'ana',
]);

// Names that collide with Spanish nouns/months when alone; only redacted when paired with surname/second name.
const AMBIGUOUS_NOUNDATED_NAMES = new Set([
  'abril',
  'angel',
  'consuelo',
  'cruz',
  'esperanza',
  'gloria',
  'julio',
  'luz',
  'mar',
  'marzo',
  'mayo',
  'mercedes',
  'milagro',
  'paz',
  'pilar',
  'rosa',
  'socorro',
  'sol',
]);

const COMMON_SURNAMES = new Set([
  'aguilar',
  'alvarez',
  'arango',
  'arias',
  'avila',
  'barrera',
  'beltran',
  'benitez',
  'bermudez',
  'blanco',
  'botero',
  'cabrera',
  'caicedo',
  'caldas',
  'camargo',
  'cardenas',
  'cardona',
  'carrillo',
  'castano',
  'castillo',
  'castro',
  'chavarro',
  'contreras',
  'cortes',
  'cruz',
  'delgado',
  'diaz',
  'duque',
  'echeverri',
  'escobar',
  'flores',
  'fuentes',
  'galindo',
  'garavito',
  'garcia',
  'giraldo',
  'gomez',
  'gonzalez',
  'guerrero',
  'gutierrez',
  'guzman',
  'hernandez',
  'herrera',
  'ibarra',
  'jimenez',
  'leon',
  'londono',
  'lopez',
  'luna',
  'marin',
  'marquez',
  'martinez',
  'medina',
  'mejia',
  'mendoza',
  'mesa',
  'molina',
  'montoya',
  'morales',
  'moreno',
  'mosquera',
  'munoz',
  'mutis',
  'navarro',
  'nieto',
  'ordonez',
  'ortiz',
  'ospina',
  'pacheco',
  'parra',
  'patino',
  'pena',
  'perez',
  'pineda',
  'quintero',
  'ramirez',
  'ramos',
  'rendon',
  'restrepo',
  'reyes',
  'riano',
  'rios',
  'rivera',
  'robledo',
  'rodriguez',
  'rojas',
  'romero',
  'ruiz',
  'salazar',
  'salgado',
  'sanchez',
  'santana',
  'serrano',
  'silva',
  'solano',
  'soto',
  'suarez',
  'torres',
  'trujillo',
  'uribe',
  'valencia',
  'vallejo',
  'vargas',
  'vega',
  'velasquez',
  'vera',
  'vergara',
  'villamil',
  'zapata',
  'zambrano',
]);

function normalizeTokenKey(token: string): string {
  return token
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function isGivenNameToken(token: string, allowAmbiguous: boolean): boolean {
  const key = normalizeTokenKey(token);
  if (COMMON_FIRST_NAMES.has(key)) return true;
  return allowAmbiguous && AMBIGUOUS_NOUNDATED_NAMES.has(key);
}

function isSurnameToken(token: string): boolean {
  return COMMON_SURNAMES.has(normalizeTokenKey(token));
}

function redactTitleCasePersonNames(text: string): string {
  const sequenceRe =
    /\b[A-ZÁÉÍÓÚÜÑ][a-záéíóúüñ]{1,24}(?:\s+(?:(?:de|del|la|las|los|y)\s+)?[A-ZÁÉÍÓÚÜÑ][a-záéíóúüñ]{1,24})*\b/g;

  return text.replace(sequenceRe, (fullMatch) => {
    const tokens = fullMatch.split(/\s+/);
    const segments: Array<{ tokens: string[]; keepMask: boolean }> = [];
    let currentSegment: string[] = [];

    const flushSegment = () => {
      if (currentSegment.length === 0) return;
      // Strip leading/trailing connectors that have no adjacent person token.
      while (currentSegment.length > 0 && NAME_CONNECTORS.has(normalizeTokenKey(currentSegment[0]!))) {
        segments.push({ tokens: [currentSegment.shift()!], keepMask: true });
      }
      while (
        currentSegment.length > 0 &&
        NAME_CONNECTORS.has(normalizeTokenKey(currentSegment[currentSegment.length - 1]!))
      ) {
        const trailing = currentSegment.pop()!;
        if (currentSegment.length > 0) {
          flushEvaluatedCandidate(currentSegment, segments);
          currentSegment = [];
        }
        segments.push({ tokens: [trailing], keepMask: true });
      }
      if (currentSegment.length > 0) {
        flushEvaluatedCandidate(currentSegment, segments);
        currentSegment = [];
      }
    };

    for (const token of tokens) {
      const key = normalizeTokenKey(token);
      if (NAME_CONNECTORS.has(key) && token === token.toLowerCase()) {
        currentSegment.push(token);
        continue;
      }
      if (TITLECASE_STOP_AND_CAMPUS_WORDS.has(key)) {
        // Allow ambiguous month-names (e.g. Julio) to stay with adjacent person words inside a candidate span.
        if (AMBIGUOUS_NOUNDATED_NAMES.has(key) && currentSegment.length === 0) {
          currentSegment.push(token);
          continue;
        }
        flushSegment();
        segments.push({ tokens: [token], keepMask: true });
        continue;
      }
      currentSegment.push(token);
    }
    flushSegment();

    return segments
      .map((seg) => (seg.keepMask ? seg.tokens.join(' ') : '[redacted-name]'))
      .join(' ');
  });
}

function flushEvaluatedCandidate(
  candidateTokens: string[],
  out: Array<{ tokens: string[]; keepMask: boolean }>,
): void {
  const nonConnectorTokens = candidateTokens.filter((t) => !NAME_CONNECTORS.has(normalizeTokenKey(t)));
  if (nonConnectorTokens.length >= 2) {
    // At least two capitalized non-stop/non-campus words -> personal name (e.g. "Juan Pérez", "Julio Garavito").
    out.push({ tokens: candidateTokens, keepMask: false });
    return;
  }
  if (nonConnectorTokens.length === 1) {
    const single = nonConnectorTokens[0]!;
    if (isGivenNameToken(single, false)) {
      out.push({ tokens: candidateTokens, keepMask: false });
      return;
    }
  }
  out.push({ tokens: candidateTokens, keepMask: true });
}

function redactLowercaseFullNames(text: string): string {
  // Matches runs of lowercase alphabetic words outside `[redacted-...]` placeholders, then slides linearly.
  const runRe = /\b[a-záéíóúüñ]{2,20}(?:\s+[a-záéíóúüñ]{2,20})+\b/g;

  return text.replace(runRe, (run, offset: number, fullString: string) => {
    const prefixChar = offset > 0 ? fullString[offset - 1] : '';
    const suffixChar = fullString[offset + run.length] ?? '';
    if (prefixChar === '[' || prefixChar === '-' || suffixChar === '-' || suffixChar === ']') {
      return run;
    }

    const words = run.split(/\s+/);
    const out: string[] = [];
    let i = 0;

    while (i < words.length) {
      const first = words[i]!;
      if (isGivenNameToken(first, true) && i + 1 < words.length) {
        let j = i + 1;
        // Allow an optional second given name before surname(s)
        if (j < words.length && isGivenNameToken(words[j]!, false) && j + 1 < words.length) {
          j += 1;
        }
        // Allow optional connector(s) like "de", "del", "la" before surname
        while (j < words.length && NAME_CONNECTORS.has(normalizeTokenKey(words[j]!))) {
          j += 1;
        }
        if (j < words.length && isSurnameToken(words[j]!)) {
          // Consume optional second surname
          if (j + 1 < words.length && isSurnameToken(words[j + 1]!)) {
            j += 1;
          }
          out.push('[redacted-name]');
          i = j + 1;
          continue;
        }
      }
      out.push(first);
      i += 1;
    }

    return out.join(' ');
  });
}

function verifySafeForExternalModeration(
  sanitizedText: string,
  evasionDetected: boolean,
  tooLarge: boolean,
): { safe: boolean; reason?: string } {
  if (evasionDetected) {
    return { safe: false, reason: 'obfuscated_or_evasive_text' };
  }
  if (tooLarge) {
    return { safe: false, reason: 'text_exceeds_analysis_limit' };
  }

  const withoutPlaceholders = sanitizedText
    .replace(PLACEHOLDER_RE, ' ')
    .replace(ISO_OR_SLASH_DATE_RE, ' ')
    .replace(CLOCK_TIME_RE, ' ')
    .replace(CAMPUS_ROOM_CODE_RE, ' ');

  if (withoutPlaceholders.includes('@')) {
    return { safe: false, reason: 'residual_at_symbol' };
  }

  if (/\d{5,}/.test(withoutPlaceholders)) {
    return { safe: false, reason: 'residual_numeric_identifier' };
  }

  if (/\b\d{2,4}(?:[\s.-]\d{2,4}){2,}\b/.test(withoutPlaceholders)) {
    return { safe: false, reason: 'residual_grouped_identifier' };
  }

  if (/\b[A-Za-z0-9+/=_-]{28,}\b/.test(withoutPlaceholders) || /\b[0-9a-f]{16,}\b/i.test(withoutPlaceholders)) {
    return { safe: false, reason: 'opaque_payload_detected' };
  }

  if (
    /\b(?:me\s+llamo|mi\s+nombre(?:\s+completo)?\s+es|mi\s+direcci[óo]n(?:\s+es)?|vivo\s+en\s+(?:el\s+|la\s+)?|mi\s+(?:c[eé]dula|documento|pasaporte|tel[eé]fono|celular|n[úu]mero|correo|clave|contrase[ñn]a)\s*(?:es|:|=))\s+[a-záéíóúüñA-ZÁÉÍÓÚÜÑ0-9]/i.test(
      sanitizedText,
    )
  ) {
    return { safe: false, reason: 'unverified_pii_disclosure_context' };
  }

  // Closed-world lexical verification: heuristic/dictionary PII rules cannot guarantee detection
  // of arbitrary lowercase or unknown names (e.g. "yurley acosta"). Any unrecognized token triggers
  // fail-closed local evaluation so uncertain text is never sent to an external provider.
  const tokens = withoutPlaceholders.match(/[a-zA-ZáéíóúüñÁÉÍÓÚÜÑ0-9_]+/g) ?? [];
  for (const token of tokens) {
    if (token.includes('_')) {
      return { safe: false, reason: 'unverified_lexical_tokens_fail_closed' };
    }
    if (/^\d{1,4}$/.test(token)) {
      continue;
    }
    if (/\d/.test(token)) {
      return { safe: false, reason: 'unverified_lexical_tokens_fail_closed' };
    }
    if (token.length === 1) {
      continue;
    }
    const normalized = normalizeTokenKey(token);
    if (!SAFE_SPANISH_CAMPUS_LEXICON.has(normalized)) {
      return { safe: false, reason: 'unverified_lexical_tokens_fail_closed' };
    }
  }

  return { safe: true };
}

/**
 * Applies local best-effort PII redaction (emails, phones, labeled/unlabeled IDs, UUIDs,
 * credentials, addresses, and recognizable personal names) AND enforces a strict fail-closed
 * closed-lexicon gate (`verifySafeForExternalModeration`).
 *
 * Heuristics and static dictionaries cannot guarantee complete anonymization of arbitrary names
 * or unknown entities in free text; whenever uncertainty remains, `safeForExternalModeration` is
 * `false`, `sanitizedText` is withheld as `[redacted-unverified]`, and callers must run locally
 * without transmitting content to any external provider.
 */
export function sanitizeTextForExternalModeration(text: string): PiiSanitizationResult {
  try {
    if (typeof text !== 'string') {
      return {
        sanitizedText: '[redacted-unverified]',
        hadPii: true,
        redactedCategories: ['unverified'],
        safeForExternalModeration: false,
        blockedReason: 'invalid_input',
      };
    }

    const categories = new Set<string>();
    const tooLarge = text.length > MAX_EXTERNAL_MODERATION_TEXT_LENGTH;
    const strippedControl = stripControlAndZeroWidthChars(text);
    const evasionDetected =
      strippedControl !== text || MIXED_SCRIPT_CONFUSABLES_RE.test(strippedControl);

    let current = strippedControl;

    const replaceCategory = (
      pattern: RegExp,
      replacement: string | ((...args: string[]) => string),
      category: string,
    ) => {
      const next =
        typeof replacement === 'string'
          ? current.replace(pattern, replacement)
          : current.replace(pattern, replacement);
      if (next !== current) {
        categories.add(category);
        current = next;
      }
    };

    const transformCategory = (fn: (value: string) => string, category: string) => {
      const next = fn(current);
      if (next !== current) {
        categories.add(category);
        current = next;
      }
    };

    // 1. Credentials, tokens, and sensitive query parameters
    replaceCategory(BEARER_OR_JWT_RE, '[redacted-token]', 'token');
    replaceCategory(SECRET_PREFIX_RE, '[redacted-token]', 'token');
    replaceCategory(LABELED_CREDENTIAL_RE, '$1$2[redacted-token]', 'token');
    replaceCategory(SENSITIVE_QUERY_PARAM_RE, '$1[redacted-token]', 'token');

    // 2. Emails (standard + obfuscated) & social handles
    replaceCategory(EMAIL_RE, '[redacted-email]', 'email');
    replaceCategory(OBFUSCATED_EMAIL_RE, '[redacted-email]', 'email');
    replaceCategory(SOCIAL_HANDLE_RE, '$1[redacted-handle]', 'handle');

    // 3. UUIDs
    replaceCategory(UUID_RE, '[redacted-id]', 'uuid');

    // 4. Labeled identity documents & phones
    replaceCategory(LABELED_DOCUMENT_ID_RE, '[redacted-document]', 'document');
    replaceCategory(PHONE_RE, '[redacted-phone]', 'phone');
    replaceCategory(LABELED_PHONE_RE, '[redacted-phone]', 'phone');

    // 5. Physical & postal addresses (before generic numeric/name redaction)
    replaceCategory(COLOMBIAN_STREET_ADDRESS_RE, '[redacted-address]', 'address');
    replaceCategory(HIGHWAY_KM_ADDRESS_RE, '[redacted-address]', 'address');
    replaceCategory(ENGLISH_STREET_ADDRESS_RE, '[redacted-address]', 'address');
    replaceCategory(RESIDENTIAL_AREA_RE, '[redacted-address]', 'address');
    replaceCategory(LABELED_ADDRESS_RE, '$1[redacted-address]', 'address');
    replaceCategory(LIVE_AT_ADDRESS_RE, '$1[redacted-address]', 'address');

    // 6. Unlabeled numeric / formatted / passport identity documents
    replaceCategory(FORMATTED_NUMERIC_ID_RE, '[redacted-document]', 'document');
    replaceCategory(GROUPED_NUMERIC_ID_RE, '[redacted-document]', 'document');
    replaceCategory(UNLABELED_DIGIT_ID_RE, '[redacted-document]', 'document');
    replaceCategory(SPACED_OBFUSCATED_DIGITS_RE, '[redacted-document]', 'document');
    replaceCategory(UNLABELED_ALPHANUMERIC_ID_RE, '[redacted-document]', 'document');

    // 7. Personal names (honorifics, contextual cues, Title Case names, and lowercase full names)
    replaceCategory(HONORIFIC_NAME_RE, '$1 [redacted-name]', 'person_name');
    replaceCategory(LABELED_NAME_CUE_RE, '$1[redacted-name]', 'person_name');
    replaceCategory(INTRO_SOY_RE, (full, prefix, soyWord, candidate) => {
      const firstWord = normalizeTokenKey(candidate.split(/\s+/)[0] ?? '');
      if (GENERIC_SOY_ROLES.has(firstWord)) {
        return full;
      }
      return `${prefix}${soyWord}[redacted-name]`;
    }, 'person_name');
    transformCategory(redactTitleCasePersonNames, 'person_name');
    transformCategory(redactLowercaseFullNames, 'person_name');

    // 8. Fail-closed verification: never release externally if residual PII or evasion cannot be ruled out
    const safety = verifySafeForExternalModeration(current, evasionDetected, tooLarge);
    if (!safety.safe) {
      return {
        sanitizedText: '[redacted-unverified]',
        hadPii: true,
        redactedCategories: categories.size > 0 ? [...categories] : ['unverified'],
        safeForExternalModeration: false,
        blockedReason: safety.reason,
      };
    }

    return {
      sanitizedText: current,
      hadPii: categories.size > 0,
      redactedCategories: [...categories],
      safeForExternalModeration: true,
    };
  } catch {
    return {
      sanitizedText: '[redacted-unverified]',
      hadPii: true,
      redactedCategories: ['unverified'],
      safeForExternalModeration: false,
      blockedReason: 'sanitization_error',
    };
  }
}

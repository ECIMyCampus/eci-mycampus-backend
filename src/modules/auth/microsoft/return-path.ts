const DEFAULT_PATH = '/';

/** Caracteres de control (saltos de línea, nulos...): no pueden ir en una dirección ni en una cabecera. */
const hasControlCharacters = (text: string): boolean =>
  Array.from(text).some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);

/**
 * Ruta interna a la que vuelve la persona después de entrar. Solo se acepta una ruta del propio sitio:
 * un `volver=https://sitio-malicioso.com` no debe sacar a nadie de la aplicación (redirección abierta).
 */
export function safeReturnPath(raw: string | null | undefined): string {
  if (!raw || raw.length > 512) return DEFAULT_PATH;
  // Una sola barra inicial: "//host" y "/\host" las interpreta el navegador como otro sitio.
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return DEFAULT_PATH;
  // Sin saltos de línea ni caracteres de control (división de cabeceras).
  if (hasControlCharacters(raw)) return DEFAULT_PATH;
  // Nada de esquemas ni barras invertidas escondidas en la ruta.
  if (raw.includes('\\') || /^\/[a-z][a-z0-9+.-]*:/i.test(raw)) return DEFAULT_PATH;
  // Volver a las pantallas de entrada sería un bucle.
  if (/^\/(login|bienvenida)(\/|\?|#|$)/.test(raw)) return DEFAULT_PATH;
  return raw;
}

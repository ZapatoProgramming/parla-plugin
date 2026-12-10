import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export interface FileLogOptions {
  /** Al pasar de este tamaño, lo anterior se aparta en `<path>.1` (y se pierde lo que hubiera allí). */
  readonly maxBytes?: number;
  readonly now?: () => Date;
}

export const DEFAULT_LOG_MAX_BYTES = 1_000_000;

/**
 * Log en un archivo, una línea por mensaje con su hora. El host MCP solo guarda el stderr del arranque: lo que el
 * servidor cuenta después (las decisiones del detector de turno, los fallos) solo queda aquí.
 * Nunca lanza: un disco lleno o una carpeta sin permisos no pueden tumbar la voz.
 */
export function fileLog(path: string, options: FileLogOptions = {}): (message: string) => void {
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const now = options.now ?? (() => new Date());
  let checked = false;

  return (message) => {
    try {
      if (!checked) {
        checked = true;
        mkdirSync(dirname(path), { recursive: true });
        // Se mira una vez por proceso: basta para que el archivo no crezca sin fin entre sesiones.
        if (sizeOf(path) > maxBytes) renameSync(path, `${path}.1`);
      }
      appendFileSync(path, `${now().toISOString()} ${message}\n`);
    } catch {
      // Sin archivo de log la voz sigue: el mensaje ya salió por stderr.
    }
  };
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

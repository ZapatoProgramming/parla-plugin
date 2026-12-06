import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Carpeta que comparten todas las sesiones y hosts del usuario: cerrojo de voz, sockets, procesos hijos, micrófono
 * elegido, voces limpias y modelos de Whisper. Los hooks del plugin y scripts/download-model.sh la escriben a mano.
 * Solo depende de Node: la importan también los hooks empaquetados, que tienen que arrancar rápido.
 */
export const CACHE_DIR = join(homedir(), '.cache', 'parla-plugin');

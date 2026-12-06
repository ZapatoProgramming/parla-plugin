import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MICROPHONE_MEMORY_PATH } from '../../src/adapters/audio/microphone-memory.js';
import { DEFAULT_CHANNELS_DIR } from '../../src/adapters/channel/socket-channel.js';
import { DEFAULT_LOCK_PATH } from '../../src/adapters/lock/file-lock.js';
import { CACHE_DIR } from '../../src/adapters/shared/cache-dir.js';
import { DEFAULT_CHILDREN_DIR } from '../../src/adapters/shared/child-registry.js';
import { DEFAULT_CLEAN_VOICES_DIR } from '../../src/adapters/shared/voice-cleanup.js';
import { DEFAULT_WHISPER_MODEL, DEFAULT_WHISPER_VAD_MODEL } from '../../src/adapters/stt/whisper-cpp.js';

describe('la carpeta de datos compartida entre sesiones', () => {
  it('es ~/.cache/parla-plugin', () => {
    expect(CACHE_DIR).toBe(join(homedir(), '.cache', 'parla-plugin'));
  });

  it('guarda el cerrojo de voz, los sockets, los procesos hijos, el micrófono elegido, las voces limpias y los modelos', () => {
    const paths = [
      DEFAULT_LOCK_PATH,
      DEFAULT_CHANNELS_DIR,
      DEFAULT_CHILDREN_DIR,
      DEFAULT_MICROPHONE_MEMORY_PATH,
      DEFAULT_CLEAN_VOICES_DIR,
      DEFAULT_WHISPER_MODEL,
      DEFAULT_WHISPER_VAD_MODEL,
    ];
    for (const path of paths) expect(dirname(path)).toBe(CACHE_DIR);
  });

  it('es donde npm run download-model deja los modelos que Whisper busca', () => {
    const script = readFileSync(fileURLToPath(new URL('../../scripts/download-model.sh', import.meta.url)), 'utf8');
    const dir = /^DIR="\$\{HOME\}\/(.+)"$/m.exec(script)?.[1];
    expect(dir && join(homedir(), dir)).toBe(CACHE_DIR);
  });
});

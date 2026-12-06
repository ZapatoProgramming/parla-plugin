import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDotEnv } from '../src/config.js';
import { createVoiceApp, type VoiceApp, type VoiceAppOptions } from '../src/voice-app.js';

/**
 * El montaje de la voz, tal como lo usaría cualquier interfaz (el servidor MCP u otra): sin micrófono ni altavoz,
 * porque el usuario escribe y la voz sale de un proveedor que no existe o del `say` de macOS sin llegar a sonar.
 */
describe('createVoiceApp', () => {
  let dir: string;
  const apps: VoiceApp[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claudoice-app-'));
  });

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      await app.session.end().catch(() => {});
      app.releaseSync();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const compose = (options: Partial<VoiceAppOptions> & { env?: Record<string, string | undefined> } = {}) => {
    const env = { CLAUDOICE_STT: 'whisper-cpp', CLAUDOICE_TTS: 'macos-say', ...options.env };
    const app = createVoiceApp({
      label: 'Proyecto A',
      lockPath: join(dir, 'voice.lock'),
      // Sin .env: la configuración es solo la de la prueba.
      dotEnv: createDotEnv(join(dir, '.env'), env),
      env,
      log: () => {},
      ...options,
    });
    apps.push(app);
    return app;
  };

  it('reserva la voz con la etiqueta de quien la monta', async () => {
    const first = compose({ label: 'Proyecto A' });
    const second = compose({ label: 'Proyecto B' });

    expect(await first.session.start({ input: 'text' })).toMatchObject({ status: 'started' });
    expect(await second.session.start({ input: 'text' })).toMatchObject({
      status: 'busy',
      owner: { label: 'Proyecto A' },
    });
  });

  it('al soltar la reserva, otra interfaz puede tomar la voz', async () => {
    const first = compose({ label: 'Proyecto A' });
    const second = compose({ label: 'Proyecto B' });
    await first.session.start({ input: 'text' });

    first.releaseSync();

    expect(await second.session.start({ input: 'text' })).toMatchObject({ status: 'started' });
  });

  it('con un proveedor desconocido arranca igualmente y el error llega al hablar', async () => {
    const logged: string[] = [];
    const app = compose({ env: { CLAUDOICE_TTS: 'inexistente' }, log: (message) => logged.push(message) });

    expect(await app.session.start({ input: 'text' })).toMatchObject({ status: 'started' });
    // La síntesis falla después de encolar: lo informa la siguiente operación de voz.
    await app.session.speak({ text: 'Hola.', wait: true });
    await expect(app.session.speak({ text: 'Otra vez.' })).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(logged.join('\n')).toContain('inexistente');
  });

  it('con la configuración inválida, cada operación devuelve el error', async () => {
    const logged: string[] = [];
    const app = compose({ env: { CLAUDOICE_SILENCE_MS: '10' }, log: (message) => logged.push(message) });

    await expect(app.session.start({ input: 'text' })).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(logged.join('\n')).toContain('CLAUDOICE_SILENCE_MS');
  });
});

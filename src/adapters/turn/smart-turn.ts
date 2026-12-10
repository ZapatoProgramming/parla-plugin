import { join } from 'node:path';
import { z } from 'zod';
import { PCM_SAMPLE_RATE } from '../../core/audio.js';
import { VoiceError } from '../../core/errors.js';
import type { TurnDetector } from '../../core/ports.js';
import { defineProvider, readEnv } from '../registry.js';
import { CACHE_DIR } from '../shared/cache-dir.js';
import { fileChildRegistry } from '../shared/child-registry.js';
import { LOCAL_HOST, launchLocalServer, type LaunchLocalServerDeps, type LocalServer } from '../shared/local-server.js';
import { PROJECT_PYTHON, fileExists, scriptPath, setupHint, venvInstallHint } from '../shared/paths.js';
import { replyErrorDetail, replyJson, residentServer } from '../shared/resident-server.js';

/** Smart Turn v3.2 de Pipecat (BSD-2), la versión int8 para CPU: ~8,7 MB. */
export const DEFAULT_SMART_TURN_MODEL = join(CACHE_DIR, 'smart-turn-v3.2-cpu.onnx');

/** Importar onnxruntime y cargar el modelo tarda poco más de un segundo. */
export const SMART_TURN_STARTUP_TIMEOUT_MS = 30_000;
/** Cada predicción tarda ~15 ms: pasado este tiempo el servidor está colgado, y el silencio de seguridad decide. */
export const SMART_TURN_REQUEST_TIMEOUT_MS = 2_000;
/** El modelo solo mira los últimos 8 s de la frase. */
const WINDOW_SAMPLES = 8 * PCM_SAMPLE_RATE;
const PACKAGES = 'onnxruntime numpy';

export const smartTurnConfigSchema = z.object({
  /** Intérprete de Python con onnxruntime y numpy instalados. */
  python: z.string().min(1).default(PROJECT_PYTHON),
  model: z.string().min(1).default(DEFAULT_SMART_TURN_MODEL),
});

export type SmartTurnConfig = z.infer<typeof smartTurnConfigSchema>;

export type LaunchSmartTurnServer = (config: SmartTurnConfig) => Promise<LocalServer>;

export interface SmartTurnDeps {
  readonly launch?: LaunchSmartTurnServer;
  readonly fetch?: typeof fetch;
  readonly fileExists?: (path: string) => Promise<boolean>;
  readonly requestTimeoutMs?: number;
}

/**
 * Detector de turno con Smart Turn. Mantiene un smart-turn-server (scripts/smart-turn-server.py) con el modelo cargado
 * mientras se escucha y le pregunta en cada pausa si la frase terminó. Si no arranca (falta el modelo, Python u
 * onnxruntime), no lo reintenta en cada pausa: la escucha sigue con el silencio de seguridad hasta el `release`.
 */
export function smartTurnDetector(config: SmartTurnConfig, deps: SmartTurnDeps = {}): TurnDetector {
  const launch = deps.launch ?? launchSmartTurnServer;
  const exists = deps.fileExists ?? fileExists;
  let launchFailure: unknown;

  const server = residentServer({
    name: 'smart-turn-server',
    launch: async () => {
      if (launchFailure) throw launchFailure;
      try {
        if (!(await exists(config.model))) {
          throw new VoiceError(
            'MODEL_MISSING',
            `No encuentro el modelo de Smart Turn en ${config.model}. ${setupHint('descargarlo', 'Descárgalo con: npm run download-model')}.`,
          );
        }
        return await launch(config);
      } catch (error) {
        launchFailure = error;
        throw error;
      }
    },
    requestTimeoutMs: deps.requestTimeoutMs ?? SMART_TURN_REQUEST_TIMEOUT_MS,
    fetch: deps.fetch,
  });

  return {
    id: 'smart-turn',
    warmUp: () => server.warmUp(),
    async release() {
      launchFailure = undefined;
      await server.release();
    },

    async completion(pcm, { signal } = {}) {
      const window = pcm.subarray(Math.max(0, pcm.length - WINDOW_SAMPLES));
      const reply = await server.request('/predict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        // PCM16 little-endian, el orden de bytes de los Mac (Apple Silicon e Intel).
        body: new Uint8Array(window.buffer, window.byteOffset, window.byteLength),
        signal,
      });
      if (!reply.ok) {
        throw new VoiceError('PROVIDER_FAILED', `smart-turn-server no pudo decidir: ${replyErrorDetail(reply)}`);
      }
      const { probability } = replyJson(reply);
      if (typeof probability !== 'number' || !Number.isFinite(probability)) {
        throw new VoiceError('PROVIDER_FAILED', 'smart-turn-server respondió sin probabilidad.');
      }
      return probability;
    },
  };
}

/** Arranca smart-turn-server en un puerto libre y resuelve cuando el modelo está cargado. */
export function launchSmartTurnServer(config: SmartTurnConfig, deps: LaunchLocalServerDeps = {}): Promise<LocalServer> {
  const script = 'smart-turn-server.py';
  return launchLocalServer(
    {
      name: 'smart-turn-server',
      binary: config.python,
      installHint: `${setupHint('instalarlo', `Crea el entorno con: ${venvInstallHint(PACKAGES)}`)}, o indica otro intérprete en SMART_TURN_PYTHON.`,
      startupTimeoutMs: SMART_TURN_STARTUP_TIMEOUT_MS,
      args: (port) => [scriptPath(script), '--host', LOCAL_HOST, '--port', String(port), '--model', config.model],
      // El Python de macOS puede reescribir argv[0]; el nombre del script sí se conserva en la línea de comando.
      signature: (port) => [script, `--port ${port}`],
    },
    deps,
  );
}

export const smartTurn = defineProvider({
  kind: 'turn',
  id: 'smart-turn',
  description:
    'Smart Turn de Pipecat: decide por la entonación si terminaste de hablar, sin esperar el silencio completo. Local y offline.',
  configSchema: smartTurnConfigSchema,
  fromEnv: (env) => ({
    python: readEnv(env, 'SMART_TURN_PYTHON'),
    model: readEnv(env, 'SMART_TURN_MODEL'),
  }),
  create: (config) =>
    smartTurnDetector(config, {
      launch: (launchConfig) => launchSmartTurnServer(launchConfig, { children: fileChildRegistry() }),
    }),
});

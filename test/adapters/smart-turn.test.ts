import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { PROJECT_PYTHON, scriptPath } from '../../src/adapters/shared/paths.js';
import {
  DEFAULT_SMART_TURN_MODEL,
  launchSmartTurnServer,
  smartTurn,
  smartTurnConfigSchema,
  smartTurnDetector,
  type LaunchSmartTurnServer,
  type SmartTurnConfig,
} from '../../src/adapters/turn/smart-turn.js';
import { VoiceError } from '../../src/core/errors.js';

const config: SmartTurnConfig = { python: '/venv/bin/python', model: '/models/smart-turn.onnx' };
const SAMPLE_RATE = 16_000;

function fakeLaunch() {
  const launch = vi.fn<LaunchSmartTurnServer>(async () => {
    let exit!: () => void;
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    return { url: 'http://127.0.0.1:9100', exited, stop: vi.fn(async () => exit()) };
  });
  return launch;
}

function fakeFetch(reply: () => Response = () => Response.json({ probability: 0.83 })) {
  const requests: { url: string; init?: RequestInit }[] = [];
  const doFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return reply();
  });
  return { fetch: doFetch as unknown as typeof fetch, requests };
}

function setup({ reply, exists = true }: { reply?: () => Response; exists?: boolean } = {}) {
  const launch = fakeLaunch();
  const http = fakeFetch(reply);
  const turn = smartTurnDetector(config, { launch, fetch: http.fetch, fileExists: async () => exists });
  return { turn, launch, requests: http.requests };
}

/** PCM con cada muestra distinta, para comprobar qué tramo se envía. */
const ramp = (seconds: number) => Int16Array.from({ length: seconds * SAMPLE_RATE }, (_, i) => i % 30_000);

const bodyOf = (init?: RequestInit) => {
  const body = init?.body as Uint8Array;
  return new Int16Array(body.buffer, body.byteOffset, body.byteLength / 2);
};

describe('smartTurnDetector', () => {
  it('envía la frase como PCM16 a /predict y devuelve la probabilidad', async () => {
    const { turn, requests } = setup();
    const pcm = ramp(2);

    await expect(turn.completion(pcm)).resolves.toBe(0.83);

    const [request] = requests;
    expect(request!.url).toBe('http://127.0.0.1:9100/predict');
    expect(request!.init?.method).toBe('POST');
    expect(bodyOf(request!.init)).toEqual(pcm);
  });

  it('envía solo los últimos 8 s: el modelo no mira más atrás', async () => {
    const { turn, requests } = setup();
    const pcm = ramp(10);

    await turn.completion(pcm);

    expect(bodyOf(requests[0]!.init)).toEqual(pcm.subarray(2 * SAMPLE_RATE));
  });

  it('falla con PROVIDER_FAILED si el servidor responde con un error', async () => {
    const { turn } = setup({ reply: () => Response.json({ error: 'modelo corrupto' }, { status: 500 }) });

    await expect(turn.completion(ramp(1))).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
      message: expect.stringContaining('modelo corrupto'),
    });
  });

  it('falla con PROVIDER_FAILED si la respuesta no trae una probabilidad', async () => {
    const { turn } = setup({ reply: () => Response.json({ probability: 'alta' }) });
    await expect(turn.completion(ramp(1))).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  });

  it('falla con MODEL_MISSING sin arrancar el servidor si falta el modelo', async () => {
    const { turn, launch } = setup({ exists: false });

    const error = await turn.completion(ramp(1)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VoiceError);
    expect(error).toMatchObject({ code: 'MODEL_MISSING', message: expect.stringContaining('/models/smart-turn.onnx') });
    expect(launch).not.toHaveBeenCalled();
  });

  it('si no pudo arrancar, no lo reintenta en cada pausa: espera a la siguiente conversación (release)', async () => {
    const { turn, launch } = setup();
    launch.mockRejectedValueOnce(new VoiceError('PROVIDER_FAILED', 'No module named onnxruntime'));

    await expect(turn.completion(ramp(1))).rejects.toThrow('onnxruntime');
    await expect(turn.completion(ramp(1))).rejects.toThrow('onnxruntime');
    expect(launch).toHaveBeenCalledTimes(1);

    await turn.release!();
    await expect(turn.completion(ramp(1))).resolves.toBe(0.83);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('warmUp arranca el servidor y release lo detiene', async () => {
    const { turn, launch } = setup();

    await turn.warmUp!();
    expect(launch).toHaveBeenCalledTimes(1);
    const server = await launch.mock.results[0]!.value;

    await turn.release!();
    expect(server.stop).toHaveBeenCalled();
  });
});

describe('launchSmartTurnServer', () => {
  it('lanza el script con el Python y el modelo configurados, sin heredar stdout', async () => {
    const child = new EventEmitter() as EventEmitter & { stderr: PassThrough; kill: ReturnType<typeof vi.fn> };
    child.stderr = new PassThrough();
    child.kill = vi.fn(() => {
      setImmediate(() => child.emit('close', null));
      return true;
    });
    const spawnFake = vi.fn(() => child);

    const server = await launchSmartTurnServer(config, {
      spawn: spawnFake as unknown as typeof spawn,
      fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
      findPort: async () => 8123,
      pollMs: 1,
    });

    expect(server.url).toBe('http://127.0.0.1:8123');
    expect(spawnFake).toHaveBeenCalledWith(
      '/venv/bin/python',
      [scriptPath('smart-turn-server.py'), '--host', '127.0.0.1', '--port', '8123', '--model', '/models/smart-turn.onnx'],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    await server.stop();
  });
});

describe('smartTurnConfigSchema', () => {
  it('usa el .venv de los datos y el modelo de la caché por defecto', () => {
    expect(smartTurnConfigSchema.parse({})).toEqual({ python: PROJECT_PYTHON, model: DEFAULT_SMART_TURN_MODEL });
    expect(DEFAULT_SMART_TURN_MODEL).toMatch(/parla-plugin\/smart-turn-v3\.2-cpu\.onnx$/);
  });
});

describe('smartTurn (proveedor)', () => {
  it('lee SMART_TURN_PYTHON y SMART_TURN_MODEL del entorno', () => {
    expect(smartTurn.kind).toBe('turn');
    expect(smartTurn.id).toBe('smart-turn');
    expect(smartTurn.fromEnv({ SMART_TURN_PYTHON: '/otro/python', SMART_TURN_MODEL: '/otro/modelo.onnx' })).toEqual({
      python: '/otro/python',
      model: '/otro/modelo.onnx',
    });
  });
});

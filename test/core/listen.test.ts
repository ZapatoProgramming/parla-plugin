import { describe, expect, it } from 'vitest';
import type { AudioClip } from '../../src/core/audio.js';
import { VoiceError } from '../../src/core/errors.js';
import { createListen, type TurnDecision } from '../../src/core/listen.js';
import type { AudioSource, CallOptions, Cue, SpeechToText, TranscribeOptions, TurnDetector } from '../../src/core/ports.js';
import { chunks, concat, msOf, roomNoise, tone, zeros } from '../helpers/pcm.js';

const utterance = () => concat(roomNoise(500), tone(1_000), roomNoise(2_100));

interface FakeSource extends AudioSource {
  readonly closed: () => boolean;
  readonly signals: AbortSignal[];
  /** Muestras entregadas hasta ahora. */
  readonly sent: () => number;
}

function fakeSource(pcm: Int16Array, log: string[] = [], onChunk?: (sent: number) => void): FakeSource {
  let closed = false;
  let sent = 0;
  const signals: AbortSignal[] = [];
  return {
    closed: () => closed,
    signals,
    sent: () => sent,
    async *frames({ signal }: CallOptions = {}) {
      log.push('mic');
      if (signal) signals.push(signal);
      try {
        for (const chunk of chunks(pcm)) {
          sent += chunk.length;
          onChunk?.(sent);
          yield chunk;
        }
      } finally {
        closed = true;
      }
    },
  };
}

/** PCM del bloque `data` de un WAV. */
function pcmOf(clip: AudioClip): Int16Array {
  const bytes = clip.data;
  for (let i = 12; i + 8 <= bytes.length; i++) {
    if (bytes[i] === 0x64 && bytes[i + 1] === 0x61 && bytes[i + 2] === 0x74 && bytes[i + 3] === 0x61) {
      return new Int16Array(bytes.slice(i + 8).buffer);
    }
  }
  throw new Error('WAV sin bloque data');
}

const peak = (pcm: Int16Array) => pcm.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
const audibleSamples = (pcm: Int16Array) => pcm.reduce((count, sample) => count + (Math.abs(sample) > 100 ? 1 : 0), 0);

function fakeStt(text: string | Error = 'hola mundo'): SpeechToText & { calls: { clip: AudioClip; options?: TranscribeOptions }[] } {
  const calls: { clip: AudioClip; options?: TranscribeOptions }[] = [];
  return {
    id: 'fake-stt',
    calls,
    async transcribe(clip, options) {
      calls.push({ clip, options });
      if (text instanceof Error) throw text;
      return text;
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Micrófono en vivo: entrega lo que el test emite y, sin audio, espera en lugar de terminar. */
function liveSource() {
  const pending: Int16Array[] = [];
  let wake: (() => void) | undefined;
  let opened = 0;
  let closed = 0;
  let sent = 0;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const source: AudioSource = {
    async *frames({ signal }: CallOptions = {}) {
      opened++;
      signal?.addEventListener('abort', notify, { once: true });
      try {
        while (!signal?.aborted) {
          const chunk = pending.shift();
          if (chunk) {
            sent += chunk.length;
            yield chunk;
          } else {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        }
      } finally {
        closed++;
      }
    },
  };
  return {
    source,
    opened: () => opened,
    closed: () => closed,
    sent: () => sent,
    emit: (pcm: Int16Array) => {
      pending.push(...chunks(pcm));
      notify();
    },
  };
}

describe('createListen', () => {
  it('transcribe la frase detectada y devuelve ok', async () => {
    const stt = fakeStt('abre el archivo');
    const listen = createListen({ source: fakeSource(utterance()), stt, language: 'es' });

    await expect(listen()).resolves.toEqual({ status: 'ok', text: 'abre el archivo' });
    expect(stt.calls).toHaveLength(1);
    expect(stt.calls[0]!.clip.mimeType).toBe('audio/wav');
    expect(stt.calls[0]!.clip.sampleRate).toBe(16_000);
    expect(stt.calls[0]!.options?.language).toBe('es');
  });

  it('devuelve no_speech sin llamar al STT si nadie habla', async () => {
    const stt = fakeStt();
    const listen = createListen({ source: fakeSource(roomNoise(2_000)), stt });

    await expect(listen({ maxSeconds: 1 })).resolves.toEqual({ status: 'no_speech' });
    expect(stt.calls).toHaveLength(0);
  });

  it('aplica la política de transcripción (salida)', async () => {
    const listen = createListen({ source: fakeSource(utterance()), stt: fakeStt('Adiós.') });
    await expect(listen()).resolves.toEqual({ status: 'exit', text: 'Adiós.' });
  });

  describe('señal sonora', () => {
    /** Señal que no termina hasta que el micrófono lleva `ms` de audio, como afplay, que tarda más que su sonido. */
    function slowCue(ms: number, durationMs = 200): { cue: Cue; onChunk: (sent: number) => void } {
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return {
        cue: {
          play: () => finished,
          durationMs: async () => durationMs,
        },
        onChunk: (sent) => {
          if ((sent / 16_000) * 1000 >= ms) finish();
        },
      };
    }

    it('abre el micrófono y deja calibrar antes de que suene', async () => {
      const log: string[] = [];
      let sentWhenPlayed = -1;
      const source = fakeSource(concat(roomNoise(1_000), tone(1_000), roomNoise(2_100)), log);
      const cue: Cue = {
        async play() {
          log.push('cue');
          sentWhenPlayed = source.sent();
        },
      };

      await expect(createListen({ source, stt: fakeStt('hola'), cue })()).resolves.toEqual({ status: 'ok', text: 'hola' });

      expect(log).toEqual(['mic', 'cue']);
      expect(sentWhenPlayed).toBeGreaterThanOrEqual(150 * 16);
    });

    it('descarta su sonido y conserva lo que se dice antes de que el reproductor termine', async () => {
      // 0,5 s de sala · tink 0,2 s · 0,15 s de sala · voz 1 s · sala. El reproductor termina con la voz ya empezada.
      const pcm = concat(roomNoise(500), tone(200, 20_000, 2_000), roomNoise(150), tone(1_000), roomNoise(2_100));
      const { cue, onChunk } = slowCue(1_300);
      const stt = fakeStt('hola');

      await expect(createListen({ source: fakeSource(pcm, [], onChunk), stt, cue })()).resolves.toEqual({
        status: 'ok',
        text: 'hola',
      });

      const recorded = pcmOf(stt.calls[0]!.clip);
      expect(peak(recorded)).toBeLessThanOrEqual(8_000);
      expect(audibleSamples(recorded)).toBeGreaterThanOrEqual(15_500);
    });

    it('no recorta la voz si la señal no se oye en el micrófono (auriculares)', async () => {
      const pcm = concat(roomNoise(650), tone(1_000), roomNoise(2_100));
      const { cue, onChunk } = slowCue(1_000);
      const stt = fakeStt('hola');

      await createListen({ source: fakeSource(pcm, [], onChunk), stt, cue })();

      expect(audibleSamples(pcmOf(stt.calls[0]!.clip))).toBeGreaterThanOrEqual(15_500);
    });

    it('no deja el micrófono sordo si la señal nunca termina', async () => {
      const cue: Cue = { play: () => new Promise<void>(() => {}) };
      const source = fakeSource(concat(roomNoise(500), tone(1_000), roomNoise(5_000)));

      await expect(createListen({ source, stt: fakeStt('hola'), cue })()).resolves.toEqual({ status: 'ok', text: 'hola' });
    });
  });

  describe('arm', () => {
    const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

    it('abre el micrófono y hace sonar la señal sin esperar a la escucha', async () => {
      const log: string[] = [];
      const source = fakeSource(concat(roomNoise(1_000), tone(1_000), roomNoise(2_100)), log);
      const cue: Cue = {
        async play() {
          log.push('cue');
        },
      };
      const listen = createListen({ source, stt: fakeStt('hola'), cue });

      listen.arm!();
      await tick();

      expect(log).toEqual(['mic', 'cue']);
    });

    it('la siguiente escucha recoge lo dicho desde arm sin volver a abrir el micrófono', async () => {
      const log: string[] = [];
      const stt = fakeStt('hola');
      const listen = createListen({ source: fakeSource(utterance(), log), stt });

      listen.arm!();
      listen.arm!();
      await tick();

      await expect(listen()).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(log).toEqual(['mic']);
      expect(stt.calls).toHaveLength(1);
    });

    it('el audio retenido desde arm no cuenta como tiempo de escucha', async () => {
      const source = fakeSource(concat(roomNoise(3_000), tone(1_000), roomNoise(2_100)));
      const listen = createListen({ source, stt: fakeStt('hola') });

      listen.arm!();
      await tick();

      await expect(listen({ maxSeconds: 1 })).resolves.toEqual({ status: 'ok', text: 'hola' });
    });

    it('close cierra el micrófono y la siguiente escucha abre otro', async () => {
      const log: string[] = [];
      const source = fakeSource(utterance(), log);
      const listen = createListen({ source, stt: fakeStt('hola') });

      listen.arm!();
      await tick();
      await listen.close!();

      expect(source.signals[0]!.aborted).toBe(true);
      await expect(listen()).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(log).toEqual(['mic', 'mic']);
    });

    it('caduca y cierra el micrófono si no llega ninguna escucha', async () => {
      const source = fakeSource(utterance());
      const listen = createListen({ source, stt: fakeStt(), idleTimeoutMs: 20 });

      listen.arm!();
      await tick();
      expect(source.signals[0]!.aborted).toBe(false);

      await tick(60);
      expect(source.signals[0]!.aborted).toBe(true);
    });

    it('una escucha ya cancelada descarta lo armado', async () => {
      const source = fakeSource(utterance());
      const listen = createListen({ source, stt: fakeStt() });
      const controller = new AbortController();
      controller.abort();

      listen.arm!();
      await tick();

      await expect(listen({ signal: controller.signal })).rejects.toMatchObject({ code: 'ABORTED' });
      expect(source.signals[0]!.aborted).toBe(true);
    });

    it('lanza MIC_UNAVAILABLE si el micrófono armado falla antes de la escucha', async () => {
      const source: AudioSource = {
        // eslint-disable-next-line require-yield
        async *frames() {
          throw new Error('dispositivo ocupado');
        },
      };
      const listen = createListen({ source, stt: fakeStt() });

      listen.arm!();
      await tick();

      await expect(listen()).rejects.toMatchObject({
        code: 'MIC_UNAVAILABLE',
        message: expect.stringContaining('dispositivo ocupado'),
      });
    });
  });

  describe('micrófono abierto entre escuchas', () => {
    it('sigue abierto tras la frase y la siguiente escucha lo reutiliza', async () => {
      const mic = liveSource();
      const listen = createListen({ source: mic.source, stt: fakeStt('hola') });

      const first = listen();
      mic.emit(utterance());
      await expect(first).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(mic.closed()).toBe(0);

      const second = listen({ maxSeconds: 1 });
      mic.emit(roomNoise(1_500));
      await expect(second).resolves.toEqual({ status: 'no_speech' });
      expect(mic.opened()).toBe(1);

      await listen.close!();
      expect(mic.closed()).toBe(1);
    });

    it('descarta lo que oye sin escucha en curso (la voz de Claude)', async () => {
      const mic = liveSource();
      const stt = fakeStt('hola');
      const listen = createListen({ source: mic.source, stt });

      listen.open!();
      mic.emit(concat(tone(1_000), roomNoise(300)));
      await flush();

      const heard = listen();
      mic.emit(utterance());
      await expect(heard).resolves.toEqual({ status: 'ok', text: 'hola' });

      const recorded = pcmOf(stt.calls[0]!.clip);
      expect(audibleSamples(recorded)).toBeGreaterThanOrEqual(15_500);
      expect(audibleSamples(recorded)).toBeLessThan(17_000);
      await listen.close!();
    });

    it('con el micrófono ya abierto, la señal suena al momento sin esperar a calibrar', async () => {
      const mic = liveSource();
      let sentWhenPlayed = -1;
      const cue: Cue = {
        async play() {
          sentWhenPlayed = mic.sent();
        },
      };
      const listen = createListen({ source: mic.source, stt: fakeStt('hola'), cue });

      listen.open!();
      mic.emit(roomNoise(300));
      await flush();
      const sentBeforeArm = mic.sent();

      listen.arm!();

      expect(sentBeforeArm).toBeGreaterThan(0);
      expect(sentWhenPlayed).toBe(sentBeforeArm);
      await listen.close!();
    });

    it('disarm descarta lo armado sin cerrar el micrófono', async () => {
      const mic = liveSource();
      const stt = fakeStt('hola');
      const listen = createListen({ source: mic.source, stt });

      listen.arm!();
      mic.emit(utterance());
      await flush();
      listen.disarm!();

      const heard = listen({ maxSeconds: 1 });
      mic.emit(roomNoise(1_500));
      await expect(heard).resolves.toEqual({ status: 'no_speech' });
      expect(stt.calls).toHaveLength(0);
      expect(mic.opened()).toBe(1);
      await listen.close!();
    });

    it('se cierra si pasa idleTimeoutMs sin escuchas', async () => {
      const mic = liveSource();
      const listen = createListen({ source: mic.source, stt: fakeStt(), idleTimeoutMs: 20 });

      listen.open!();
      await flush();
      expect(mic.closed()).toBe(0);

      await wait(60);
      expect(mic.closed()).toBe(1);
    });

    it('no caduca durante una escucha', async () => {
      const mic = liveSource();
      const listen = createListen({ source: mic.source, stt: fakeStt('hola'), idleTimeoutMs: 20 });

      listen.open!();
      const heard = listen();
      await wait(60);
      mic.emit(utterance());

      await expect(heard).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(mic.opened()).toBe(1);
      await listen.close!();
    });
  });

  it('escucha igualmente si la señal sonora falla', async () => {
    const cue: Cue = {
      async play() {
        throw new Error('sin afplay');
      },
    };
    const listen = createListen({ source: fakeSource(utterance()), stt: fakeStt('hola'), cue });
    await expect(listen()).resolves.toEqual({ status: 'ok', text: 'hola' });
  });

  it('lanza MIC_UNAVAILABLE ante un micrófono muerto', async () => {
    const listen = createListen({ source: fakeSource(zeros(2_000)), stt: fakeStt() });
    await expect(listen()).rejects.toMatchObject({
      code: 'MIC_UNAVAILABLE',
      message: expect.stringContaining('silencio absoluto'),
    });
  });

  it('añade al micrófono muerto la descripción de la entrada, para no culpar solo al permiso', async () => {
    const listen = createListen({
      source: fakeSource(zeros(2_000)),
      stt: fakeStt(),
      describeInput: async () => 'Grabando de ":default". Entradas: [0] Teams, [1] MacBook Air.',
    });
    await expect(listen()).rejects.toMatchObject({
      code: 'MIC_UNAVAILABLE',
      message: expect.stringContaining('[1] MacBook Air'),
    });
  });

  it('lanza el micrófono muerto igualmente si no se puede describir la entrada', async () => {
    const listen = createListen({
      source: fakeSource(zeros(2_000)),
      stt: fakeStt(),
      describeInput: async () => {
        throw new Error('sin ffmpeg');
      },
    });
    await expect(listen()).rejects.toMatchObject({
      code: 'MIC_UNAVAILABLE',
      message: expect.stringContaining('silencio absoluto'),
    });
  });

  it('lanza MIC_UNAVAILABLE si la fuente termina antes de tiempo', async () => {
    const listen = createListen({ source: fakeSource(roomNoise(500)), stt: fakeStt() });
    await expect(listen()).rejects.toMatchObject({ code: 'MIC_UNAVAILABLE' });
  });

  it('envuelve errores genéricos de la fuente como MIC_UNAVAILABLE', async () => {
    const source: AudioSource = {
      // eslint-disable-next-line require-yield
      async *frames() {
        throw new Error('dispositivo ocupado');
      },
    };
    await expect(createListen({ source, stt: fakeStt() })()).rejects.toMatchObject({
      code: 'MIC_UNAVAILABLE',
      message: expect.stringContaining('dispositivo ocupado'),
    });
  });

  it('envuelve errores del STT como PROVIDER_FAILED con el id del proveedor', async () => {
    const listen = createListen({ source: fakeSource(utterance()), stt: fakeStt(new Error('boom')) });
    await expect(listen()).rejects.toMatchObject({ code: 'PROVIDER_FAILED', message: 'fake-stt: boom' });
  });

  it('propaga VoiceError del STT sin reetiquetarlo', async () => {
    const error = new VoiceError('MODEL_MISSING', 'falta el modelo');
    const listen = createListen({ source: fakeSource(utterance()), stt: fakeStt(error) });
    await expect(listen()).rejects.toBe(error);
  });

  it('lanza ABORTED si ya se canceló', async () => {
    const controller = new AbortController();
    controller.abort();
    const listen = createListen({ source: fakeSource(utterance()), stt: fakeStt() });
    await expect(listen({ signal: controller.signal })).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('lanza ABORTED y cierra el micrófono si se cancela mientras escucha', async () => {
    const controller = new AbortController();
    let closed = false;
    const source: AudioSource = {
      async *frames({ signal } = {}) {
        try {
          while (!signal?.aborted) {
            yield roomNoise(100);
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        } finally {
          closed = true;
        }
      },
    };
    const pending = createListen({ source, stt: fakeStt() })({ signal: controller.signal });
    setTimeout(() => controller.abort(), 20);

    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expect(closed).toBe(true);
  });
  describe('detector de turno', () => {
    /** Frase dicha y pausa de 400 ms: el detector decide; sin él, faltarían 1,6 s de silencio. */
    const sentenceAndPause = () => concat(roomNoise(500), tone(1_000), roomNoise(400));

    interface FakeTurn extends TurnDetector {
      readonly calls: { pcm: Int16Array; signal?: AbortSignal }[];
    }

    /** Detector que responde con `answer` a cada consulta, en orden si es una lista. */
    function fakeTurn(answer: number | readonly (number | Error | Promise<number>)[]): FakeTurn {
      const calls: FakeTurn['calls'] = [];
      return {
        id: 'fake-turn',
        calls,
        async completion(pcm, { signal } = {}) {
          calls.push({ pcm, signal });
          const next = typeof answer === 'number' ? answer : answer[calls.length - 1];
          if (next === undefined) throw new Error('consulta inesperada');
          if (next instanceof Error) throw next;
          return next;
        },
      };
    }

    /** Detector que no responde hasta que el test lo decide. */
    function pendingAnswer() {
      let resolve!: (probability: number) => void;
      const answer = new Promise<number>((done) => {
        resolve = done;
      });
      return { answer, resolve };
    }

    const settled = async (promise: Promise<unknown>) =>
      Promise.race([promise.then(() => true, () => true), wait(50).then(() => false)]);

    it('termina en la pausa si el detector dice que terminó, sin esperar el silencio de seguridad', async () => {
      const mic = liveSource();
      const stt = fakeStt('hola');
      const turn = fakeTurn(0.99);
      const listen = createListen({ source: mic.source, stt, turn });

      const result = listen();
      mic.emit(sentenceAndPause());

      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(turn.calls).toHaveLength(1);
      expect(msOf(turn.calls[0]!.pcm)).toBeGreaterThanOrEqual(1_000);
      expect(msOf(pcmOf(stt.calls[0]!.clip))).toBeLessThan(300 + 1_000 + 400);
      await listen.close!();
    });

    it('por defecto exige más de un 95 %: con un 94 % sigue escuchando', async () => {
      const mic = liveSource();
      const listen = createListen({ source: mic.source, stt: fakeStt('hola'), turn: fakeTurn(0.94) });

      const result = listen();
      mic.emit(sentenceAndPause());

      expect(await settled(result)).toBe(false);
      await listen.close!();
    });

    it('turnThreshold cambia la seguridad que se exige al detector', async () => {
      const strict = liveSource();
      const strictListen = createListen({ source: strict.source, stt: fakeStt('hola'), turn: fakeTurn(0.85), turnThreshold: 0.9 });
      const waiting = strictListen();
      strict.emit(sentenceAndPause());
      expect(await settled(waiting)).toBe(false);
      await strictListen.close!();

      const lenient = liveSource();
      const lenientListen = createListen({ source: lenient.source, stt: fakeStt('hola'), turn: fakeTurn(0.6), turnThreshold: 0.5 });
      const done = lenientListen();
      lenient.emit(sentenceAndPause());
      await expect(done).resolves.toEqual({ status: 'ok', text: 'hola' });
      await lenientListen.close!();
    });

    it('sigue escuchando si el detector dice que no terminó', async () => {
      const mic = liveSource();
      const listen = createListen({ source: mic.source, stt: fakeStt('hola'), turn: fakeTurn(0.2) });

      const result = listen();
      mic.emit(sentenceAndPause());

      expect(await settled(result)).toBe(false);
      await listen.close!();
    });

    it('el silencio de seguridad corta aunque el detector diga que no terminó', async () => {
      const mic = liveSource();
      const turn = fakeTurn(0.2);
      const listen = createListen({ source: mic.source, stt: fakeStt('hola'), turn });

      const result = listen();
      mic.emit(utterance());

      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(turn.calls).toHaveLength(1);
      await listen.close!();
    });

    it('vuelve a preguntar en cada pausa', async () => {
      const mic = liveSource();
      const stt = fakeStt('hola');
      const turn = fakeTurn([0.2, 0.99]);
      const listen = createListen({ source: mic.source, stt, turn });

      const result = listen();
      mic.emit(sentenceAndPause());
      await wait(20);
      mic.emit(concat(tone(600), roomNoise(400)));

      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(turn.calls).toHaveLength(2);
      expect(msOf(pcmOf(stt.calls[0]!.clip))).toBeGreaterThanOrEqual(1_000 + 400 + 600);
      await listen.close!();
    });

    it('ignora un «terminó» que llega cuando ya volvió a hablar', async () => {
      const mic = liveSource();
      const stt = fakeStt('hola');
      const late = pendingAnswer();
      const turn = fakeTurn([late.answer, 0.99]);
      const listen = createListen({ source: mic.source, stt, turn });

      const result = listen();
      mic.emit(sentenceAndPause());
      await wait(20);
      expect(turn.calls).toHaveLength(1);
      mic.emit(tone(600));
      await wait(20);
      late.resolve(0.995);
      expect(await settled(result)).toBe(false);

      mic.emit(roomNoise(400));
      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(msOf(pcmOf(stt.calls[0]!.clip))).toBeGreaterThanOrEqual(1_000 + 400 + 600);
      await listen.close!();
    });

    it('si el detector falla, decide el silencio de seguridad', async () => {
      const mic = liveSource();
      const listen = createListen({ source: mic.source, stt: fakeStt('hola'), turn: fakeTurn([new Error('sin modelo')]) });

      const result = listen();
      mic.emit(sentenceAndPause());
      expect(await settled(result)).toBe(false);

      mic.emit(roomNoise(1_700));
      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      await listen.close!();
    });

    it('avisa del fallo del detector con onTurnError', async () => {
      const mic = liveSource();
      const errors: unknown[] = [];
      const failure = new Error('sin onnxruntime');
      const listen = createListen({
        source: mic.source,
        stt: fakeStt('hola'),
        turn: fakeTurn([failure]),
        onTurnError: (error) => errors.push(error),
      });

      const result = listen();
      mic.emit(utterance());

      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(errors).toEqual([failure]);
      await listen.close!();
    });

    it('cuenta cada decisión del detector con onTurnDecision: su confianza, si cortó y cuánto audio vio', async () => {
      const mic = liveSource();
      const decisions: TurnDecision[] = [];
      const listen = createListen({
        source: mic.source,
        stt: fakeStt('hola'),
        turn: fakeTurn([0.2, 0.99]),
        onTurnDecision: (decision) => decisions.push(decision),
      });

      const result = listen();
      mic.emit(sentenceAndPause());
      await wait(20);
      mic.emit(concat(tone(600), roomNoise(400)));

      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(decisions).toEqual([
        { probability: 0.2, ended: false, audioMs: expect.any(Number) },
        { probability: 0.99, ended: true, audioMs: expect.any(Number) },
      ]);
      expect(decisions[0]!.audioMs).toBeGreaterThanOrEqual(1_000);
      expect(decisions[1]!.audioMs).toBeGreaterThan(decisions[0]!.audioMs + 600);
      await listen.close!();
    });

    it('un «terminó» que llega cuando ya volvió a hablar se cuenta como que no cortó', async () => {
      const mic = liveSource();
      const late = pendingAnswer();
      const decisions: TurnDecision[] = [];
      const listen = createListen({
        source: mic.source,
        stt: fakeStt('hola'),
        turn: fakeTurn([late.answer, 0.99]),
        onTurnDecision: (decision) => decisions.push(decision),
      });

      const result = listen();
      mic.emit(sentenceAndPause());
      await wait(20);
      mic.emit(tone(600));
      await wait(20);
      late.resolve(0.995);
      await wait(20);
      mic.emit(roomNoise(400));

      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(decisions.map(({ probability, ended }) => ({ probability, ended }))).toEqual([
        { probability: 0.995, ended: false },
        { probability: 0.99, ended: true },
      ]);
      await listen.close!();
    });

    it('no cuenta como decisión una consulta que falló', async () => {
      const mic = liveSource();
      const decisions: TurnDecision[] = [];
      const listen = createListen({
        source: mic.source,
        stt: fakeStt('hola'),
        turn: fakeTurn([new Error('sin onnxruntime')]),
        onTurnDecision: (decision) => decisions.push(decision),
      });

      const result = listen();
      mic.emit(utterance());

      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(decisions).toEqual([]);
      await listen.close!();
    });

    it('no avisa de un fallo cuando la consulta se cancela porque la frase ya terminó', async () => {
      const mic = liveSource();
      const errors: unknown[] = [];
      const turn: TurnDetector = {
        id: 'lento',
        completion: (_pcm, { signal } = {}) =>
          new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })),
      };
      const listen = createListen({ source: mic.source, stt: fakeStt('hola'), turn, onTurnError: (error) => errors.push(error) });

      const result = listen();
      mic.emit(utterance());

      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      await flush();
      expect(errors).toEqual([]);
      await listen.close!();
    });

    it('cancela la consulta pendiente cuando la frase termina por otro lado', async () => {
      const mic = liveSource();
      const turn = fakeTurn([pendingAnswer().answer]);
      const listen = createListen({ source: mic.source, stt: fakeStt('hola'), turn });

      const result = listen();
      mic.emit(utterance());

      await expect(result).resolves.toEqual({ status: 'ok', text: 'hola' });
      expect(turn.calls[0]!.signal?.aborted).toBe(true);
      await listen.close!();
    });

    it('lanza ABORTED si se cancela mientras el detector decide', async () => {
      const mic = liveSource();
      const controller = new AbortController();
      const listen = createListen({ source: mic.source, stt: fakeStt('hola'), turn: fakeTurn([pendingAnswer().answer]) });

      const result = listen({ signal: controller.signal });
      mic.emit(sentenceAndPause());
      await wait(20);
      controller.abort();

      await expect(result).rejects.toMatchObject({ code: 'ABORTED' });
    });

    it('sin detector, una pausa corta no termina la frase', async () => {
      const mic = liveSource();
      const listen = createListen({ source: mic.source, stt: fakeStt('hola') });

      const result = listen();
      mic.emit(sentenceAndPause());

      expect(await settled(result)).toBe(false);
      await listen.close!();
    });
  });
});

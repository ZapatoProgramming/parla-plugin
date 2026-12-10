import { PCM_SAMPLE_RATE } from './audio.js';
import { createCueGate } from './cue-gate.js';
import {
  DEFAULT_ENDPOINTER_OPTIONS,
  createEndpointer,
  type EndpointPause,
  type EndpointResult,
  type EndpointerOptions,
} from './endpointer.js';
import { VoiceError, abortedError, asVoiceError, messageOf, throwIfAborted } from './errors.js';
import type { AudioSource, CallOptions, Cue, SpeechToText, TurnDetector } from './ports.js';
import { createTranscriptPolicy, type TranscriptPolicy, type TranscriptVerdict } from './transcript-policy.js';
import { encodeWav } from './wav.js';

export const DEFAULT_LISTEN_SECONDS = 90;
/** Si en este tiempo no hay ninguna escucha en curso, el micrófono se cierra y lo armado se descarta. */
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
/** Con detector de turno, silencio tras el que se le pregunta si la frase terminó. */
export const DEFAULT_TURN_PAUSE_MS = 300;
/**
 * Probabilidad por encima de la cual el detector da la frase por terminada. La referencia de Smart Turn usa 0,5; con
 * ella, una muletilla con tono de pregunta («¿cómo se dice?») cortaba a mitad de idea. En conversación real, las
 * frases terminadas dieron 0,97–0,99 y las pausas a mitad de idea llegaron hasta 0,94.
 */
export const DEFAULT_TURN_THRESHOLD = 0.95;

export interface ListenOptions {
  readonly source: AudioSource;
  readonly stt: SpeechToText;
  readonly cue?: Cue;
  readonly language?: string;
  readonly endpointer?: Partial<EndpointerOptions>;
  readonly policy?: TranscriptPolicy;
  readonly idleTimeoutMs?: number;
  /**
   * Decide en cada pausa si el usuario terminó. Sin él, o si falla, la frase termina tras `endpointer.silenceMs` de
   * silencio. Con él, ese silencio es solo la red de seguridad.
   */
  readonly turn?: TurnDetector;
  /** Recibe cada fallo del detector de turno (no los de consultas canceladas). La escucha sigue sin él. */
  readonly onTurnError?: (error: unknown) => void;
  /** Probabilidad que tiene que superar el detector para terminar la frase. Por defecto, DEFAULT_TURN_THRESHOLD. */
  readonly turnThreshold?: number;
  /** Recibe cada respuesta del detector que llega a tiempo de contar, para ajustar el umbral con datos reales. */
  readonly onTurnDecision?: (decision: TurnDecision) => void;
  /**
   * Descripción de la entrada de audio para el error de micrófono mudo: qué se está grabando y qué más hay.
   * El núcleo no sabe de dispositivos; la aporta quien lo compone. Si falla, el error sale sin ella.
   */
  readonly describeInput?: () => Promise<string>;
}

/** Lo que respondió el detector de turno en una pausa y lo que se hizo con ello. */
export interface TurnDecision {
  /** Probabilidad de que el usuario hubiera terminado, entre 0 y 1. */
  readonly probability: number;
  /** Si la frase terminó en esa pausa: no basta superar el umbral si el usuario volvió a hablar mientras se decidía. */
  readonly ended: boolean;
  /** Audio grabado hasta la pausa, en milisegundos. */
  readonly audioMs: number;
}

export interface ListenRequest extends CallOptions {
  readonly maxSeconds?: number;
}

export type ListenResult = TranscriptVerdict;

export interface Listen {
  (request?: ListenRequest): Promise<ListenResult>;
  /**
   * Abre ya el micrófono sin grabar: descarta lo que oye salvo el último tramo, que sirve de calibración.
   * Así la siguiente escucha hace sonar la señal al momento, sin esperar a que arranque el micrófono ni a calibrar.
   */
  open?(): void;
  /**
   * Hace sonar la señal y empieza a grabar sin esperar a la siguiente escucha: el usuario puede hablar en cuanto
   * Claude termina, aunque el modelo tarde en pedir la escucha. Lo grabado se retiene y la siguiente escucha lo recoge.
   */
  arm?(): void;
  /** Descarta lo grabado desde `arm`. El micrófono sigue abierto. */
  disarm?(): void;
  /** Cierra el micrófono y descarta lo grabado; resuelve cuando la fuente ya está cerrada. */
  close?(): Promise<void>;
}

/**
 * Silencio absoluto no siempre es falta de permiso: también lo entrega un dispositivo equivocado
 * (uno virtual que se coloca el primero), así que el error nombra la entrada antes de mandar a los Ajustes.
 */
async function deadInputError(describeInput?: () => Promise<string>): Promise<VoiceError> {
  const detail = describeInput ? await describeInput().catch(() => undefined) : undefined;
  return new VoiceError(
    'MIC_UNAVAILABLE',
    [
      'El micrófono solo entrega silencio absoluto.',
      detail,
      'Si la entrada es la correcta, revisa el permiso de micrófono de tu terminal en Ajustes del Sistema → Privacidad y seguridad → Micrófono.',
    ]
      .filter(Boolean)
      .join(' '),
  );
}

/** Caso de uso: abrir el micrófono, esperar a que el usuario termine su frase y transcribirla. */
export function createListen(options: ListenOptions): Listen {
  const policy = options.policy ?? createTranscriptPolicy();
  const sampleRate = options.endpointer?.sampleRate ?? PCM_SAMPLE_RATE;
  const calibrationMs = options.endpointer?.calibrationMs ?? DEFAULT_ENDPOINTER_OPTIONS.calibrationMs;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  let mic: Microphone | undefined;
  let armed: Recording | undefined;
  let listening = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const openMic = (): Microphone => {
    if (!mic?.isOpen()) mic = openMicrophone(options.source, samplesFor(calibrationMs, sampleRate));
    return mic;
  };
  const record = () => startRecording({ mic: openMic(), cue: options.cue, sampleRate, calibrationMs });

  const disarm = () => {
    armed?.stop();
    armed = undefined;
  };

  const close = async () => {
    clearTimeout(idleTimer);
    disarm();
    const closing = mic;
    mic = undefined;
    await closing?.close();
  };

  /** Sin escucha en curso, el micrófono caduca: no queda abierto indefinidamente si la conversación se abandona. */
  const restartIdleTimer = () => {
    clearTimeout(idleTimer);
    if (mic && listening === 0) idleTimer = setTimeout(() => void close(), idleTimeoutMs);
  };

  /** La grabación armada, si la hay: pasa a la escucha que la lee. */
  const takeArmed = (): Recording | undefined => {
    const recording = armed;
    armed = undefined;
    return recording;
  };

  const listen = async ({ maxSeconds = DEFAULT_LISTEN_SECONDS, signal }: ListenRequest = {}): Promise<ListenResult> => {
    if (signal?.aborted) await close();
    throwIfAborted(signal);

    clearTimeout(idleTimer);
    listening++;
    try {
      const recording = takeArmed() ?? record();
      // El límite cuenta desde esta llamada: el audio retenido desde `arm` se analiza al momento.
      const heldMs = (recording.heldSamples() / sampleRate) * 1000;
      const outcome = await captureUtterance({
        recording,
        endpointer: {
          ...(options.turn && { pauseMs: DEFAULT_TURN_PAUSE_MS }),
          ...options.endpointer,
          maxMs: heldMs + maxSeconds * 1000,
        },
        turn: options.turn,
        onTurnError: options.onTurnError,
        onTurnDecision: options.onTurnDecision,
        turnThreshold: options.turnThreshold ?? DEFAULT_TURN_THRESHOLD,
        signal,
      });
      if (outcome.kind === 'no_speech') return { status: 'no_speech' };
      if (outcome.kind === 'dead_input') throw await deadInputError(options.describeInput);

      const clip = encodeWav(outcome.pcm, sampleRate);
      const text = await asVoiceError(
        'PROVIDER_FAILED',
        options.stt.id,
        () => options.stt.transcribe(clip, { signal, language: options.language }),
        signal,
      );
      return policy(text);
    } catch (error) {
      // Cancelar la escucha interrumpe la conversación: el micrófono no se queda abierto.
      if (signal?.aborted) await close();
      throw error;
    } finally {
      listening--;
      restartIdleTimer();
    }
  };

  return Object.assign(listen, {
    open() {
      openMic();
      restartIdleTimer();
    },
    arm() {
      if (armed) return;
      armed = record();
      restartIdleTimer();
    },
    disarm,
    close,
  });
}

type SourceOutcome = { readonly failed: false } | { readonly failed: true; readonly error: unknown };

/** Quien lee el micrófono en cada momento. */
interface MicSink {
  push(chunk: Int16Array): void;
  end(outcome: SourceOutcome): void;
}

/** Micrófono que sigue abierto entre escuchas. Sin nadie que lo lea, descarta el audio salvo el tramo más reciente. */
interface Microphone {
  /** Conecta un lector: recibe primero el tramo reciente y después el audio que va llegando. */
  attach(sink: MicSink): void;
  detach(sink: MicSink): void;
  isOpen(): boolean;
  /** Cierra la fuente; resuelve cuando ya está cerrada. Idempotente. */
  close(): Promise<void>;
}

function openMicrophone(source: AudioSource, recentSamples: number): Microphone {
  const controller = new AbortController();
  let sink: MicSink | undefined;
  let outcome: SourceOutcome | undefined;
  // Tras la voz de Claude, este tramo es ruido de la sala: la siguiente grabación calibra con él sin esperar.
  let recent: Int16Array[] = [];
  let recentLength = 0;

  const keepRecent = (chunk: Int16Array) => {
    recent.push(chunk);
    recentLength += chunk.length;
    while (recentLength > recentSamples) {
      const first = recent[0]!;
      const excess = recentLength - recentSamples;
      if (first.length <= excess) {
        recent.shift();
        recentLength -= first.length;
      } else {
        recent[0] = first.subarray(excess);
        recentLength -= excess;
      }
    }
  };

  const pumped = (async () => {
    let result: SourceOutcome = { failed: false };
    try {
      for await (const chunk of source.frames({ signal: controller.signal })) {
        // Salir del bucle cierra la fuente aunque no atienda la señal.
        if (controller.signal.aborted) break;
        if (sink) sink.push(chunk);
        else keepRecent(chunk);
      }
    } catch (error) {
      result = { failed: true, error };
    } finally {
      outcome = result;
      recent = [];
      recentLength = 0;
      sink?.end(result);
    }
  })();

  return {
    attach(next) {
      sink = next;
      const held = recent;
      recent = [];
      recentLength = 0;
      for (const chunk of held) next.push(chunk);
      if (outcome) next.end(outcome);
    },
    detach(current) {
      if (sink === current) sink = undefined;
    },
    isOpen: () => outcome === undefined && !controller.signal.aborted,
    close() {
      controller.abort();
      return pumped;
    },
  };
}

/** Grabación con la señal ya gestionada. Lo capturado se acumula hasta que alguien lo lea. */
interface Recording {
  /** El audio en orden, cada trozo una sola vez: primero el retenido y después el que va llegando. */
  chunks(): AsyncGenerator<Int16Array>;
  /** Muestras capturadas que aún nadie ha leído. */
  heldSamples(): number;
  /** Deja de leer el micrófono, que sigue abierto, y detiene la señal si aún suena. Idempotente. */
  stop(): void;
}

interface RecordingOptions {
  readonly mic: Microphone;
  readonly cue?: Cue;
  readonly sampleRate: number;
  readonly calibrationMs: number;
}

function startRecording({ mic, cue, sampleRate, calibrationMs }: RecordingOptions): Recording {
  const controller = new AbortController();
  // La señal suena tras la calibración y su sonido se descarta de la grabación. Con el micrófono ya abierto,
  // el tramo reciente completa la calibración al conectarse y la señal suena al momento.
  const gate = cue ? createCueGate({ cue, sampleRate, leadMs: calibrationMs, signal: controller.signal }) : undefined;

  const queue: Int16Array[] = [];
  let held = 0;
  let ended: SourceOutcome | undefined;
  let wake: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };

  const sink: MicSink = {
    push(chunk) {
      for (const audio of gate ? gate.push(chunk) : [chunk]) {
        queue.push(audio);
        held += audio.length;
      }
      notify();
    },
    end(outcome) {
      ended ??= outcome;
      notify();
    },
  };
  mic.attach(sink);

  return {
    async *chunks() {
      for (;;) {
        while (queue.length > 0) {
          const audio = queue.shift()!;
          held -= audio.length;
          yield audio;
        }
        if (ended) {
          if (ended.failed) throw ended.error;
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
    heldSamples: () => held,
    stop: () => {
      mic.detach(sink);
      controller.abort();
      sink.end({ failed: false });
    },
  };
}

interface CaptureRequest {
  readonly recording: Recording;
  readonly endpointer: Partial<EndpointerOptions>;
  readonly turn?: TurnDetector;
  readonly onTurnError?: (error: unknown) => void;
  readonly onTurnDecision?: (decision: TurnDecision) => void;
  readonly turnThreshold: number;
  readonly signal?: AbortSignal;
}

/** Lo que llega primero mientras se escucha: más audio o la respuesta del detector sobre una pausa. */
type CaptureStep = { readonly audio: IteratorResult<Int16Array> } | TurnVerdict;

interface TurnVerdict {
  readonly pause: number;
  readonly complete: boolean;
  /** Sin ella, el detector no respondió. */
  readonly probability?: number;
}

async function captureUtterance({
  recording,
  endpointer: endpointerOptions,
  turn,
  onTurnError,
  onTurnDecision,
  turnThreshold,
  signal,
}: CaptureRequest): Promise<EndpointResult> {
  const endpointer = createEndpointer(endpointerOptions);
  // La grabación, y la señal si aún suena, se detienen tanto al cancelar como al terminar la frase.
  const stop = () => recording.stop();
  signal?.addEventListener('abort', stop, { once: true });
  // Una consulta al detector que sigue en marcha cuando la frase ya terminó no sirve: se cancela.
  const consultations = new AbortController();

  const audio = recording.chunks();
  const read = () => audio.next().then((next): CaptureStep => ({ audio: next }));
  // Siempre hay una lectura pendiente: así el audio sigue llegando mientras el detector decide.
  let reading = read();
  let verdict: Promise<TurnVerdict> | undefined;
  // Audio grabado hasta la pausa que se está consultando: solo hay una consulta pendiente a la vez.
  let verdictAudioMs = 0;
  const sampleRate = endpointerOptions.sampleRate ?? PCM_SAMPLE_RATE;

  try {
    for (;;) {
      const step = await (verdict ? Promise.race([reading, verdict]) : reading);
      if ('pause' in step) {
        verdict = undefined;
        // `endAt` lo descarta si volvió a hablar desde esa pausa.
        const result = step.complete ? endpointer.endAt(step.pause) : null;
        if (step.probability !== undefined) {
          onTurnDecision?.({ probability: step.probability, ended: result !== null, audioMs: verdictAudioMs });
        }
        if (result) return result;
        continue;
      }
      if (step.audio.done) break;
      reading = read();
      const result = endpointer.push(step.audio.value);
      if (result) return result;
      const pause = turn && endpointer.takePause();
      if (pause) {
        verdict = consultTurn(turn, pause, turnThreshold, consultations.signal, onTurnError);
        verdictAudioMs = (pause.pcm.length / sampleRate) * 1000;
      }
    }
  } catch (error) {
    if (signal?.aborted) throw abortedError(error);
    if (error instanceof VoiceError) throw error;
    throw new VoiceError('MIC_UNAVAILABLE', `Micrófono: ${messageOf(error)}`, { cause: error });
  } finally {
    consultations.abort();
    signal?.removeEventListener('abort', stop);
    recording.stop();
    // La lectura pendiente termina al detener la grabación; su resultado, o su error, ya no importa.
    reading.catch(() => {});
  }

  throwIfAborted(signal);
  throw new VoiceError('MIC_UNAVAILABLE', 'El micrófono dejó de enviar audio.');
}

/** Nunca falla: sin respuesta del detector, decide el silencio de seguridad. */
async function consultTurn(
  turn: TurnDetector,
  pause: EndpointPause,
  threshold: number,
  signal: AbortSignal,
  onError?: (error: unknown) => void,
): Promise<TurnVerdict> {
  try {
    const probability = await turn.completion(pause.pcm, { signal });
    return { pause: pause.id, complete: probability > threshold, probability };
  } catch (error) {
    if (!signal.aborted) onError?.(error);
    return { pause: pause.id, complete: false };
  }
}

const samplesFor = (ms: number, sampleRate: number) => Math.round((sampleRate * ms) / 1000);

import { afplayCue, afplayPlayer } from './adapters/audio/afplay-player.js';
import {
  DEFAULT_MIC_DEVICE,
  avfoundationAudioDevice,
  describeMicInput,
  ffmpegMic,
  listAvfoundationInputs,
} from './adapters/audio/ffmpeg-mic.js';
import { fileMicrophoneMemory } from './adapters/audio/microphone-memory.js';
import { builtinProviders } from './adapters/builtin.js';
import { fileSessionLock } from './adapters/lock/file-lock.js';
import { createRegistry, unavailablePort, type PortsByKind, type ProviderKind } from './adapters/registry.js';
import { fileChildRegistry } from './adapters/shared/child-registry.js';
import { DATA_LAYOUT, setupHint } from './adapters/shared/paths.js';
import { createDotEnv, parseAppConfig, type DotEnv } from './config.js';
import { createAsk } from './core/ask.js';
import { VoiceError, messageOf } from './core/errors.js';
import { DEFAULT_IDLE_TIMEOUT_MS, createListen, type TurnDecision } from './core/listen.js';
import { ASK_MIC_DEVICE, createMicrophoneSelection } from './core/microphone.js';
import { createReloadableSession } from './core/reloadable-session.js';
import { createSpeak } from './core/speak.js';
import { createSpeechQueue } from './core/speech-queue.js';
import { createVoiceSession, type VoiceSession } from './core/voice-session.js';

export interface VoiceAppOptions {
  /** Quién tiene la voz, tal como lo verá otro chat que la pida (normalmente, host y proyecto). */
  readonly label: string;
  /** Socket por el que el host envía pasos e interrupciones; se anuncia con la reserva para que sus hooks lo encuentren. */
  readonly channel?: string;
  /** Dónde se anota quién tiene la voz. Por defecto, la reserva global que comparten todos los hosts. */
  readonly lockPath?: string;
  /** Entorno del que se lee la configuración. Por defecto, `process.env`. */
  readonly env?: Record<string, string | undefined>;
  /** El .env que se aplica sobre `env` y se relee al empezar cada conversación. Por defecto, el de la carpeta de datos. */
  readonly dotEnv?: DotEnv;
  readonly log?: (message: string) => void;
}

export interface VoiceApp {
  /** La voz lista para usar: se recompone sola cuando cambia el .env. */
  readonly session: VoiceSession;
  /** Suelta la reserva al momento, sin esperar: para el `exit` del proceso. */
  releaseSync(): void;
}

/**
 * Monta la voz con los proveedores incluidos y la configuración del entorno, sin saber qué interfaz la usa: el servidor
 * MCP la publica como tools y cualquier otra interfaz puede llamar a la sesión directamente. El ciclo de vida del proceso
 * (señales, stdio) y los canales propios de cada host quedan fuera.
 */
export function createVoiceApp(options: VoiceAppOptions): VoiceApp {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  const dotEnv = options.dotEnv ?? createDotEnv(DATA_LAYOUT.envFile, env);
  dotEnv.refresh();
  const registry = createRegistry(builtinProviders);

  const resolve = <K extends ProviderKind>(kind: K, id: string): PortsByKind[K] => {
    try {
      return withSetupHint(() => registry.resolve(kind, id, env));
    } catch (error) {
      const voiceError = error as VoiceError;
      log(voiceError.message);
      // La voz se monta igualmente: el error llegará al usar el proveedor.
      return unavailablePort(kind, id, voiceError);
    }
  };

  const lock = fileSessionLock({ path: options.lockPath, label: options.label, channel: options.channel });

  // Un proceso que murió de golpe pudo dejar whisper-server con el modelo en memoria: se libera ya, sin esperar a la voz.
  fileChildRegistry()
    .reapOrphans()
    .then((count) => {
      if (count > 0) log(`liberados ${count} procesos huérfanos`);
    })
    .catch(() => {});

  // Vive fuera de la sesión: la elección sobrevive a que el .env cambie y la sesión se recomponga.
  const microphone = createMicrophoneSelection({
    list: async () => (await listAvfoundationInputs()).map((input) => input.name),
    memory: fileMicrophoneMemory(),
  });

  /** Compone la voz con la configuración del momento: al empezar y cada vez que cambia el .env. */
  const buildSession = () => {
    const config = withSetupHint(() => parseAppConfig(env));
    const stt = resolve('stt', config.stt);
    const tts = resolve('tts', config.tts);
    const turn = config.turn === 'none' ? undefined : resolve('turn', config.turn);
    const askForMic = config.micDevice === ASK_MIC_DEVICE;
    microphone.configure({ ask: askForMic });
    /** El elegido en esta conversación o, si no hay, el del .env (con `ask`, el del sistema hasta que se elija). */
    const micDevice = () => {
      const chosen = microphone.chosen();
      if (chosen) return avfoundationAudioDevice(chosen);
      return askForMic ? DEFAULT_MIC_DEVICE : config.micDevice;
    };

    const listen = createListen({
      source: ffmpegMic({ device: micDevice }),
      stt,
      cue: config.cueSound ? afplayCue(config.cueSound) : undefined,
      language: config.language,
      endpointer: { silenceMs: config.silenceMs },
      turn,
      turnThreshold: config.turnThreshold,
      // Sin detector la escucha sigue, con el silencio como único criterio: se avisa una vez por cada error distinto.
      onTurnError: logOnce((error) => `detector de turno sin respuesta, la frase termina por silencio: ${messageOf(error)}`),
      onTurnDecision: (decision) => log(describeTurnDecision(decision, config.turnThreshold)),
      // Se consulta solo al fallar: listar dispositivos lanza otro ffmpeg.
      describeInput: () => describeMicInput(micDevice()),
    });
    const player = afplayPlayer();
    const speak = createSpeak({ tts, player });
    log(`voz: STT ${config.stt}, TTS ${config.tts}, ${turn ? `turno ${config.turn}` : 'turno por silencio'}`);
    return createVoiceSession({
      lock,
      listen,
      speak,
      ask: createAsk({ listen, speak }),
      // `speak` encola y devuelve al momento: la respuesta suena idea a idea mientras el asistente sigue trabajando.
      speechQueue: (hooks) => createSpeechQueue({ tts, player, ...hooks }),
      // Lo costoso de los proveedores (el modelo de Whisper) vive mientras esta sesión tiene la voz: `end` lo libera
      // al momento, igual que otra sesión que tome la voz. El usuario se despidió; no se queda ocupando memoria.
      resources: [tts],
      // Whisper y el detector de turno solo hacen falta para escuchar: si el usuario escribe, no se cargan.
      inputResources: turn ? [stt, turn] : [stt],
      // El margen es para las pausas de una conversación abierta (Claude trabaja sin hablar, o se abandonó con Esc):
      // pasado ese tiempo sin voz, el modelo se descarga. Nunca antes de que caduque el micrófono: con
      // PARLA_KEEP_WARM_MINUTES=0 se recargaría entre una frase y la siguiente.
      idleReleaseMs: Math.max(config.keepWarmMs, DEFAULT_IDLE_TIMEOUT_MS),
      microphone,
    });
  };

  /** Registra un mensaje solo si es distinto del anterior: un detector caído fallaría igual en cada pausa. */
  function logOnce(describe: (error: unknown) => string): (error: unknown) => void {
    let last: string | undefined;
    return (error) => {
      const message = describe(error);
      if (message === last) return;
      last = message;
      log(message);
    };
  }

  const session = createReloadableSession({
    build: buildSession,
    changed: () => dotEnv.refresh(),
    onBuildError: (error) => log(messageOf(error)),
  });

  return { session, releaseSync: () => lock.releaseSync() };
}

const oneDecimal = new Intl.NumberFormat('es', { maximumFractionDigits: 1 });
const percent = (fraction: number) => `${oneDecimal.format(fraction * 100)} %`;

/** Una línea del log por cada pausa que juzgó el detector de turno: los datos para elegir PARLA_TURN_THRESHOLD. */
export function describeTurnDecision(decision: TurnDecision, threshold: number): string {
  const seconds = oneDecimal.format(decision.audioMs / 1000);
  const outcome = decision.ended ? 'fin de la frase' : 'sigue escuchando';
  return `turno: pausa a los ${seconds} s, confianza ${percent(decision.probability)} (umbral ${percent(threshold)}): ${outcome}`;
}

/** Un error de configuración dice cómo arreglarlo. En el plugin, eso es /vozalumbre:setup. */
function withSetupHint<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    const voiceError =
      error instanceof VoiceError ? error : new VoiceError('CONFIG_INVALID', messageOf(error), { cause: error });
    const hint = setupHint('configurarlo', '');
    throw hint ? new VoiceError(voiceError.code, `${voiceError.message}\n${hint}.`, { cause: voiceError }) : voiceError;
  }
}

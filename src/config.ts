import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { MACOS_TINK } from './adapters/audio/afplay-player.js';
import { readEnv, type Env } from './adapters/registry.js';
import { DATA_LAYOUT } from './adapters/shared/paths.js';
import { VoiceError } from './core/errors.js';
import { DEFAULT_TURN_THRESHOLD } from './core/listen.js';
import { ASK_MIC_DEVICE } from './core/microphone.js';

export interface DotEnv {
  /**
   * Aplica el .env al entorno si cambió desde la última llamada (la primera siempre lo aplica) y dice si cambió.
   * Quita lo que puso un .env anterior y ya no está. Lo que el entorno tenía al crearse (el shell, la configuración
   * del host) tiene prioridad y no se toca, igual que con `process.loadEnvFile`.
   */
  refresh(): boolean;
}

/**
 * El .env de la raíz del repo o, en el plugin de Claude Code, el de su carpeta de datos. El proceso puede arrancar con
 * cualquier cwd. Se relee al empezar cada conversación: lo que escribe /vozalumbre:setup vale sin reiniciar el servidor.
 */
export function createDotEnv(path: string = DATA_LAYOUT.envFile, env: Record<string, string | undefined> = process.env): DotEnv {
  const inherited = new Set(Object.keys(env));
  let applied: string[] = [];
  // undefined: aún no se leyó; null: no hay .env.
  let last: string | null | undefined;

  return {
    refresh() {
      const content = existsSync(path) ? readFileSync(path, 'utf8') : null;
      if (content === last) return false;
      last = content;
      for (const key of applied) delete env[key];
      applied = [];
      for (const [key, value] of Object.entries(content === null ? {} : parseEnv(content))) {
        if (inherited.has(key)) continue;
        env[key] = value;
        applied.push(key);
      }
      return true;
    },
  };
}

export interface AppConfig {
  readonly stt: string;
  readonly tts: string;
  /** Detector de turno (`smart-turn`), o `none` para que solo cuente el silencio. */
  readonly turn: string;
  /** Probabilidad que tiene que superar el detector de turno para dar la frase por terminada. */
  readonly turnThreshold: number;
  readonly language: string;
  /** Silencio que da por terminada la frase. Con detector de turno, solo si el detector cree que no terminó. */
  readonly silenceMs: number;
  /** `ask` (por defecto): el usuario elige el micrófono al empezar. Si no, la entrada avfoundation fija. */
  readonly micDevice: string;
  /** `null` desactiva la señal sonora. */
  readonly cueSound: string | null;
  /** Tiempo sin usar la voz, con la conversación abierta, tras el que se descarga el modelo. Terminarla lo descarga al momento. */
  readonly keepWarmMs: number;
}

const appConfigSchema = z.object({
  stt: z.string().default('whisper-cpp'),
  tts: z.string().default('elevenlabs'),
  turn: z.string().default('smart-turn'),
  turnThreshold: z.coerce
    .number()
    .gt(0, 'PARLA_TURN_THRESHOLD debe estar entre 0 y 1 (p. ej. 0.95)')
    .lt(1, 'PARLA_TURN_THRESHOLD debe estar entre 0 y 1 (p. ej. 0.95)')
    .default(DEFAULT_TURN_THRESHOLD),
  language: z.string().default('es'),
  silenceMs: z.coerce
    .number()
    .int()
    .min(300, 'PARLA_SILENCE_MS debe ser al menos 300')
    .max(10_000, 'PARLA_SILENCE_MS debe ser como mucho 10000')
    .default(2_000),
  micDevice: z.string().default(ASK_MIC_DEVICE),
  cueSound: z.string().default(MACOS_TINK),
  keepWarmMinutes: z.coerce
    .number()
    .min(0, 'PARLA_KEEP_WARM_MINUTES debe ser 0 o más')
    .max(120, 'PARLA_KEEP_WARM_MINUTES debe ser como mucho 120')
    .default(5),
});

export function parseAppConfig(env: Env): AppConfig {
  const parsed = appConfigSchema.safeParse({
    stt: readEnv(env, 'PARLA_STT'),
    tts: readEnv(env, 'PARLA_TTS'),
    turn: readEnv(env, 'PARLA_TURN'),
    turnThreshold: readEnv(env, 'PARLA_TURN_THRESHOLD'),
    language: readEnv(env, 'PARLA_LANGUAGE'),
    silenceMs: readEnv(env, 'PARLA_SILENCE_MS'),
    micDevice: readEnv(env, 'PARLA_MIC_DEVICE'),
    cueSound: readEnv(env, 'PARLA_CUE'),
    keepWarmMinutes: readEnv(env, 'PARLA_KEEP_WARM_MINUTES'),
  });
  if (!parsed.success) {
    throw new VoiceError('CONFIG_INVALID', `Configuración inválida de Vozalumbre:\n${z.prettifyError(parsed.error)}`);
  }
  const { cueSound, keepWarmMinutes, ...rest } = parsed.data;
  return {
    ...rest,
    cueSound: cueSound === 'none' ? null : cueSound,
    keepWarmMs: Math.round(keepWarmMinutes * 60_000),
  };
}

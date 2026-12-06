import { z } from 'zod';
import type { SelectMicrophoneResult } from '../core/microphone.js';
import type { VoiceSession } from '../core/voice-session.js';

/**
 * Lo que devuelven las tools de voz, como JSON en el texto del resultado. Es el contrato con cualquier cliente que
 * las llame por programa (el plugin TUI de OpenCode u otra interfaz): cada esquema está tipado con el resultado de la
 * sesión de voz, así que el compilador avisa si el núcleo devuelve algo que el contrato no describe.
 */

type ResultOf<K extends keyof VoiceSession> = VoiceSession[K] extends (...args: never[]) => Promise<infer R> ? R : never;

const owner = z.object({ label: z.string(), activeForMinutes: z.number() });
const paused = z.object({ status: z.literal('paused'), by: owner.optional() });
const microphoneChoice = z.object({
  available: z.array(z.string()),
  last: z.string().optional(),
  lost: z.string().optional(),
});

export const startResultSchema: z.ZodType<ResultOf<'start'>> = z.union([
  z.object({ status: z.literal('started'), tookOverFrom: owner.optional(), chooseMicrophone: microphoneChoice.optional() }),
  z.object({ status: z.literal('busy'), owner }),
]);

export const listenResultSchema: z.ZodType<ResultOf<'listen'>> = z.union([
  z.object({ status: z.enum(['ok', 'exit']), text: z.string() }),
  z.object({ status: z.enum(['no_speech', 'input_paused', 'typed']) }),
  microphoneChoice.extend({ status: z.literal('choose_microphone') }),
  paused,
]);

export const spokenResultSchema: z.ZodType<ResultOf<'speak'>> = z.union([z.object({ status: z.literal('ok') }), paused]);

export const selectMicrophoneResultSchema: z.ZodType<SelectMicrophoneResult> = z.union([
  z.object({ status: z.literal('ok'), microphone: z.string() }),
  z.object({ status: z.literal('not_found'), available: z.array(z.string()) }),
]);

/** `set_input_mode` y `end_voice` no devuelven nada de la sesión: solo confirman. */
export const inputModeResultSchema = z.object({ status: z.literal('ok') });
export const endedResultSchema = z.object({ status: z.literal('ended') });

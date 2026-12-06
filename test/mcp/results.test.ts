import { describe, expect, it } from 'vitest';
import type { SelectMicrophoneResult } from '../../src/core/microphone.js';
import type { VoiceSession } from '../../src/core/voice-session.js';
import {
  listenResultSchema,
  selectMicrophoneResultSchema,
  spokenResultSchema,
  startResultSchema,
} from '../../src/mcp/results.js';

type ResultOf<K extends keyof VoiceSession> = VoiceSession[K] extends (...args: never[]) => Promise<infer R> ? R : never;

const owner = { label: 'Claude Code · otro', activeForMinutes: 3 };

/** Todo lo que puede devolver cada tool, tipado con el núcleo: si el núcleo cambia, la prueba deja de compilar. */
const starts: ResultOf<'start'>[] = [
  { status: 'started' },
  { status: 'started', tookOverFrom: owner, chooseMicrophone: { available: ['Micrófono A', 'Micrófono B'], last: 'Micrófono A' } },
  { status: 'busy', owner },
];
const listens: ResultOf<'listen'>[] = [
  { status: 'ok', text: 'hola' },
  { status: 'exit', text: 'adiós' },
  { status: 'no_speech' },
  { status: 'input_paused' },
  { status: 'typed' },
  { status: 'choose_microphone', available: ['Micrófono A'], lost: 'Micrófono B' },
  { status: 'paused', by: owner },
  { status: 'paused' },
];
const spokens: ResultOf<'speak'>[] = [{ status: 'ok' }, { status: 'paused', by: owner }];
const microphones: SelectMicrophoneResult[] = [
  { status: 'ok', microphone: 'Micrófono A' },
  { status: 'not_found', available: ['Micrófono B'] },
];

describe('resultados de las tools de voz', () => {
  it.each([
    ['start_voice', startResultSchema, starts],
    ['listen', listenResultSchema, listens],
    ['speak', spokenResultSchema, spokens],
    ['set_microphone', selectMicrophoneResultSchema, microphones],
  ] as const)('un cliente lee tal cual todo lo que devuelve %s', (_tool, schema, results) => {
    for (const result of results) expect(schema.parse(JSON.parse(JSON.stringify(result)))).toEqual(result);
  });

  it('un resultado que el servidor no envía se rechaza', () => {
    expect(() => listenResultSchema.parse({ status: 'ok' })).toThrow();
    expect(() => startResultSchema.parse({ status: 'started', chooseMicrophone: { available: 'A' } })).toThrow();
  });
});

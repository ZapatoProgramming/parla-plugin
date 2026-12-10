import { describe, expect, it } from 'vitest';
import { createEndpointer, frameLevelDb } from '../../src/core/endpointer.js';
import { concat, feed, msOf, roomNoise, tone, zeros } from '../helpers/pcm.js';

describe('frameLevelDb', () => {
  it('devuelve -Infinity para silencio digital', () => {
    expect(frameLevelDb(new Int16Array(480))).toBe(-Infinity);
  });

  it('mide cerca de 0 dBFS a escala completa', () => {
    expect(frameLevelDb(new Int16Array(480).fill(-32768))).toBeCloseTo(0, 1);
  });
});

describe('createEndpointer', () => {
  it('devuelve la frase tras el silencio configurado, con pre-roll y cola acotados', () => {
    const endpointer = createEndpointer();
    const result = feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(2_100)));

    expect(result?.kind).toBe('speech');
    if (result?.kind !== 'speech') return;
    expect(result.truncated).toBe(false);
    expect(msOf(result.pcm)).toBeGreaterThanOrEqual(1_000);
    expect(msOf(result.pcm)).toBeLessThanOrEqual(1_000 + 300 + 300 + 90);
  });

  it('sigue escuchando mientras el silencio no alcance silenceMs', () => {
    const endpointer = createEndpointer();
    expect(feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(1_800)))).toBeNull();
  });

  it('no corta en pausas cortas entre palabras', () => {
    const endpointer = createEndpointer();
    const result = feed(endpointer, concat(roomNoise(500), tone(600), roomNoise(1_500), tone(600), roomNoise(2_100)));

    expect(result?.kind).toBe('speech');
    if (result?.kind !== 'speech') return;
    expect(msOf(result.pcm)).toBeGreaterThanOrEqual(600 + 1_500 + 600);
  });

  it('respeta un silenceMs personalizado', () => {
    const endpointer = createEndpointer({ silenceMs: 800 });
    const result = feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(900)));
    expect(result?.kind).toBe('speech');
  });

  it('ignora clics más cortos que speechStartMs', () => {
    const endpointer = createEndpointer({ maxMs: 3_500 });
    expect(feed(endpointer, concat(roomNoise(500), tone(90), roomNoise(3_000)))).toEqual({ kind: 'no_speech' });
  });

  it('descarta ruidos por debajo de minSpeechMs y sigue esperando', () => {
    const endpointer = createEndpointer({ maxMs: 6_000 });
    const result = feed(endpointer, concat(roomNoise(500), tone(300), roomNoise(2_100), tone(1_000), roomNoise(2_100)));

    expect(result?.kind).toBe('speech');
    if (result?.kind !== 'speech') return;
    // Solo la segunda emisión: la primera (300 ms) se descartó.
    expect(msOf(result.pcm)).toBeLessThan(300 + 2_100);
  });

  it('devuelve no_speech al llegar a maxMs sin voz', () => {
    const endpointer = createEndpointer({ maxMs: 1_000 });
    expect(feed(endpointer, roomNoise(1_200))).toEqual({ kind: 'no_speech' });
  });

  it('entrega la frase truncada si maxMs llega mientras habla', () => {
    const endpointer = createEndpointer({ maxMs: 2_000 });
    const result = feed(endpointer, concat(roomNoise(300), tone(3_000)));

    expect(result?.kind).toBe('speech');
    if (result?.kind !== 'speech') return;
    expect(result.truncated).toBe(true);
  });

  it('detecta un micrófono muerto (ceros absolutos)', () => {
    const endpointer = createEndpointer();
    expect(feed(endpointer, zeros(2_000))).toEqual({ kind: 'dead_input' });
  });

  it('no confunde ceros esporádicos tras audio real con un micrófono muerto', () => {
    const endpointer = createEndpointer({ maxMs: 4_000 });
    expect(feed(endpointer, concat(roomNoise(100), zeros(3_000)))).toBeNull();
  });

  it('da el mismo resultado sin importar el tamaño de los trozos', () => {
    const audio = concat(roomNoise(500), tone(1_000), roomNoise(2_100));
    const whole = createEndpointer().push(audio);
    const tiny = feed(createEndpointer(), audio, 7);

    expect(whole?.kind).toBe('speech');
    expect(tiny).toEqual(whole);
  });

  it('mantiene el primer resultado aunque llegue más audio', () => {
    const endpointer = createEndpointer({ maxMs: 1_000 });
    const first = feed(endpointer, roomNoise(1_200));
    expect(endpointer.push(tone(1_000))).toBe(first);
  });

  it('corrige el umbral en la primera pausa si ya hablaba durante la calibración', () => {
    // Voz baja (~-38 dBFS) desde el primer frame: la calibración la mide como ruido y el umbral queda en -30.
    const softVoice = (ms: number) => tone(ms, 600);
    const endpointer = createEndpointer({ maxMs: 6_000 });
    const result = feed(endpointer, concat(softVoice(1_000), roomNoise(600), softVoice(1_000), roomNoise(2_100)));

    expect(result?.kind).toBe('speech');
    if (result?.kind !== 'speech') return;
    expect(msOf(result.pcm)).toBeGreaterThanOrEqual(1_000);
  });

  it('limita el umbral en salas ruidosas para seguir detectando voz fuerte', () => {
    const loudRoom = roomNoise(3_000, 1_500); // ~-35 dBFS de fondo
    const endpointer = createEndpointer({ maxMs: 6_000 });
    const result = feed(endpointer, concat(loudRoom.slice(0, 4_800), tone(1_000, 12_000), loudRoom));
    expect(result?.kind).toBe('speech');
  });

  describe('pausas para el detector de turno', () => {
    it('avisa de la pausa con lo dicho hasta ahí, sin dar la frase por terminada', () => {
      const endpointer = createEndpointer({ pauseMs: 300 });
      expect(feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(350)))).toBeNull();

      const pause = endpointer.takePause();
      expect(pause).toBeDefined();
      expect(msOf(pause!.pcm)).toBeGreaterThanOrEqual(1_000 + 300);
      expect(msOf(pause!.pcm)).toBeLessThanOrEqual(300 + 1_000 + 350 + 60);
    });

    it('avisa una sola vez por pausa', () => {
      const endpointer = createEndpointer({ pauseMs: 300 });
      feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(350)));
      endpointer.takePause();

      feed(endpointer, roomNoise(500));
      expect(endpointer.takePause()).toBeUndefined();
    });

    it('no avisa de silencios más cortos que pauseMs', () => {
      const endpointer = createEndpointer({ pauseMs: 300 });
      feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(200)));
      expect(endpointer.takePause()).toBeUndefined();
    });

    it('no avisa si lo dicho no llega a minSpeechMs (un golpe no es una frase)', () => {
      const endpointer = createEndpointer({ pauseMs: 300 });
      feed(endpointer, concat(roomNoise(500), tone(300), roomNoise(400)));
      expect(endpointer.takePause()).toBeUndefined();
    });

    it('no avisa de una pausa que ya acabó porque volvió a hablar', () => {
      const endpointer = createEndpointer({ pauseMs: 300 });
      feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(350), tone(500)));
      expect(endpointer.takePause()).toBeUndefined();
    });

    it('sin pauseMs no avisa de ninguna pausa', () => {
      const endpointer = createEndpointer();
      feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(1_000)));
      expect(endpointer.takePause()).toBeUndefined();
    });

    it('endAt termina la frase en esa pausa, con la cola acotada, y el resultado es definitivo', () => {
      const endpointer = createEndpointer({ pauseMs: 300 });
      feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(350)));
      const pause = endpointer.takePause()!;

      const result = endpointer.endAt(pause.id);
      expect(result?.kind).toBe('speech');
      if (result?.kind !== 'speech') return;
      expect(result.truncated).toBe(false);
      expect(msOf(result.pcm)).toBeLessThanOrEqual(300 + 1_000 + 300 + 60);
      expect(endpointer.push(tone(1_000))).toBe(result);
    });

    it('endAt sigue valiendo si la pausa continúa tras avisar', () => {
      const endpointer = createEndpointer({ pauseMs: 300 });
      feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(350)));
      const pause = endpointer.takePause()!;
      feed(endpointer, roomNoise(400));

      expect(endpointer.endAt(pause.id)?.kind).toBe('speech');
    });

    it('endAt no hace nada si volvió a hablar después de la pausa', () => {
      const endpointer = createEndpointer({ pauseMs: 300 });
      feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(350)));
      const stale = endpointer.takePause()!;
      feed(endpointer, tone(500));

      expect(endpointer.endAt(stale.id)).toBeNull();
    });

    it('endAt no acepta una pausa anterior aunque ahora haya otra', () => {
      const endpointer = createEndpointer({ pauseMs: 300 });
      feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(350)));
      const first = endpointer.takePause()!;
      feed(endpointer, concat(tone(600), roomNoise(350)));
      const second = endpointer.takePause()!;

      expect(second.id).not.toBe(first.id);
      expect(endpointer.endAt(first.id)).toBeNull();
      expect(endpointer.endAt(second.id)?.kind).toBe('speech');
    });

    it('el silencio de seguridad termina la frase aunque nadie llame a endAt', () => {
      const endpointer = createEndpointer({ pauseMs: 300, silenceMs: 2_000 });
      const result = feed(endpointer, concat(roomNoise(500), tone(1_000), roomNoise(2_100)));
      expect(result?.kind).toBe('speech');
    });
  });
});

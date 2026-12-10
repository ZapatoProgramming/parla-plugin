import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileLog } from '../../src/adapters/shared/file-log.js';

describe('fileLog', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vozalumbre-log-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('añade cada mensaje en su línea, con la hora', () => {
    const path = join(dir, 'vozalumbre.log');
    const log = fileLog(path, { now: () => new Date('2026-12-09T20:51:36.000Z') });

    log('primero');
    log('segundo');

    expect(readFileSync(path, 'utf8')).toBe(
      '2026-12-09T20:51:36.000Z primero\n2026-12-09T20:51:36.000Z segundo\n',
    );
  });

  it('conserva lo anterior y lo aparta en .1 cuando el archivo pasa del límite', () => {
    const path = join(dir, 'vozalumbre.log');
    writeFileSync(path, 'x'.repeat(20));

    fileLog(path, { maxBytes: 10, now: () => new Date(0) })('nuevo');

    expect(readFileSync(`${path}.1`, 'utf8')).toBe('x'.repeat(20));
    expect(readFileSync(path, 'utf8')).toBe('1970-01-01T00:00:00.000Z nuevo\n');
  });

  it('crea la carpeta si no existe', () => {
    const path = join(dir, 'datos', 'vozalumbre.log');

    fileLog(path)('hola');

    expect(readFileSync(path, 'utf8')).toMatch(/ hola\n$/);
  });

  it('si no puede escribir, no falla: el log nunca tumba la voz', () => {
    const log = fileLog(join(dir, 'archivo', 'vozalumbre.log'));
    writeFileSync(join(dir, 'archivo'), 'no es una carpeta');

    expect(() => log('hola')).not.toThrow();
  });
});

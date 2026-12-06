import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * La «Regla de dependencias» de docs/ARCHITECTURE.md, ejecutable: cada fila de la tabla es una regla sobre las
 * importaciones de `src/**\/*.ts`, de modo que una importación prohibida rompe `npm test` en lugar de esperar a que
 * alguien la vea en una revisión. Si una capa necesita importar algo nuevo, se cambian la tabla y la regla a la vez.
 *
 * Las capas de `src/` se controlan con lista blanca (la columna «Puede importar»). Node y las librerías externas
 * solo se prohíben donde la tabla lo dice.
 */

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

type Dependency =
  | { kind: 'node'; specifier: string }
  | { kind: 'package'; specifier: string }
  | { kind: 'source'; specifier: string; path: string };

interface Rule {
  /** La columna «Capa» de la tabla. */
  layer: string;
  /** Lo que la fila permite, para el mensaje de error. */
  mayImport: string;
  covers(file: string): boolean;
  allows(dependency: Dependency, file: string): boolean;
}

const isNode = (dependency: Dependency) => dependency.kind === 'node';
const isPackage = (dependency: Dependency) => dependency.kind === 'package';

/** Las rutas que acaban en `/` son carpetas; las demás, archivos concretos. */
const within = (dependency: Dependency, ...places: string[]) =>
  dependency.kind === 'source' &&
  places.some((place) => (place.endsWith('/') ? dependency.path.startsWith(place) : dependency.path === place));

/** `adapters/tts/kokoro.ts` y `adapters/tts/kokoro/voz.ts` son el mismo adaptador; `adapters/shared/` no es ninguno. */
const adapterOf = (path: string) => {
  const [root, kind, name] = path.split('/');
  if (root !== 'adapters' || kind === 'shared' || name === undefined) return undefined;
  return `${root}/${kind}/${name.replace(/\.ts$/, '')}`;
};

const isHookEntry = (file: string) => /^agents\/claude-code\/[^/]+-main\.ts$/.test(file);

const rules: Rule[] = [
  {
    layer: 'core/',
    mayImport: 'solo core/ (ni Node, ni librerías externas, ni adapters/, mcp/ o agents/)',
    covers: (file) => file.startsWith('core/'),
    allows: (dependency) => within(dependency, 'core/'),
  },
  {
    layer: 'adapters/',
    mayImport:
      'core/, librerías externas, adapters/shared y el registro de proveedores (ni mcp/, ni agents/, ni otros ' +
      'adaptadores salvo en adapters/builtin.ts)',
    covers: (file) => file.startsWith('adapters/'),
    allows: (dependency, file) =>
      isNode(dependency) ||
      isPackage(dependency) ||
      // El registro de proveedores es la infraestructura común con la que cada adaptador se declara.
      within(dependency, 'core/', 'adapters/shared/', 'adapters/registry.ts') ||
      (dependency.kind === 'source' && adapterOf(dependency.path) === adapterOf(file) && adapterOf(file) !== undefined) ||
      // El catálogo de proveedores incluidos es el único de adapters/ que conoce a todos.
      (file === 'adapters/builtin.ts' && within(dependency, 'adapters/')),
  },
  {
    layer: 'agents/profile.ts',
    mayImport: 'core/ (errores); ni MCP, ni proveedores de audio, ni Node',
    covers: (file) => file === 'agents/profile.ts',
    allows: (dependency) => within(dependency, 'core/errors.ts'),
  },
  {
    layer: 'conversation/',
    mayImport: 'el contrato y los perfiles de agents/profile.ts; ni MCP, ni Node, ni proveedores de audio',
    covers: (file) => file.startsWith('conversation/'),
    allows: (dependency) => within(dependency, 'agents/profile.ts', 'conversation/'),
  },
  {
    layer: 'agents/context.ts, agents/hosts.ts, agents/claude-code/',
    mayImport: 'perfil, flujo compartido, núcleo, APIs del host y Node; nada de adapters/',
    covers: (file) =>
      file === 'agents/context.ts' ||
      file === 'agents/hosts.ts' ||
      (file.startsWith('agents/claude-code/') && !isHookEntry(file)),
    allows: (dependency) =>
      isNode(dependency) || isPackage(dependency) || within(dependency, 'core/', 'agents/', 'conversation/'),
  },
  {
    layer: 'agents/claude-code/*-main.ts',
    mayImport: 'lo de agents/claude-code/ y los adaptadores de canal y reserva; ningún proveedor de audio',
    covers: isHookEntry,
    allows: (dependency) =>
      isNode(dependency) ||
      isPackage(dependency) ||
      within(dependency, 'core/', 'agents/', 'conversation/', 'adapters/channel/', 'adapters/lock/'),
  },
  {
    layer: 'agents/opencode/',
    mayImport: 'perfil, núcleo, contrato de resultados (mcp/results.ts) y SDK de MCP; nada de adapters/',
    covers: (file) => file.startsWith('agents/opencode/'),
    allows: (dependency) =>
      isNode(dependency) ||
      isPackage(dependency) ||
      within(dependency, 'core/', 'agents/profile.ts', 'agents/opencode/', 'mcp/results.ts'),
  },
  {
    layer: 'mcp/',
    mayImport: 'core/, perfil, flujo compartido, SDK de MCP y zod; ni adapters/, ni hooks concretos',
    covers: (file) => file.startsWith('mcp/'),
    allows: (dependency) =>
      isNode(dependency) ||
      isPackage(dependency) ||
      within(dependency, 'core/', 'agents/profile.ts', 'conversation/', 'mcp/'),
  },
  {
    layer: 'config.ts',
    mayImport: 'core/, adapters/, Node y librerías externas; ni mcp/, ni agents/, ni voice-app.ts: no sabe quién la usa',
    covers: (file) => file === 'config.ts',
    allows: (dependency) => isNode(dependency) || isPackage(dependency) || within(dependency, 'core/', 'adapters/'),
  },
  {
    layer: 'voice-app.ts',
    mayImport: 'core/, adapters/ y config.ts; ni mcp/, ni agents/: no sabe qué interfaz ni qué host la usa',
    covers: (file) => file === 'voice-app.ts',
    allows: (dependency) =>
      isNode(dependency) || isPackage(dependency) || within(dependency, 'core/', 'adapters/', 'config.ts'),
  },
  {
    layer: 'testing/',
    mayImport: 'core/ y vitest; ni adapters/, ni mcp/, ni agents/: son contratos que cumple cualquier adaptador',
    covers: (file) => file.startsWith('testing/'),
    allows: (dependency) =>
      isNode(dependency) || isPackage(dependency) || within(dependency, 'core/', 'testing/'),
  },
  {
    layer: 'index.ts',
    mayImport: 'todo salvo main.ts, que arranca el servidor al importarse',
    covers: (file) => file === 'index.ts',
    allows: (dependency) => !within(dependency, 'main.ts'),
  },
  {
    layer: 'main.ts',
    mayImport: 'todo',
    covers: (file) => file === 'main.ts',
    allows: () => true,
  },
];

const IMPORT = [
  /\b(?:import|export)\s[^;'"`]*?\bfrom\s*['"]([^'"]+)['"]/g, // import … from 'x', export … from 'x'
  /\bimport\s*['"]([^'"]+)['"]/g, // import 'x'
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, // import('x')
];

/** Las importaciones de un archivo, en el orden en que aparecen, sin repetir; las de tipos cuentan igual. */
function importsOf(source: string): string[] {
  const found = IMPORT.flatMap((pattern) =>
    [...source.matchAll(pattern)].map((match) => ({ at: match.index, specifier: match[1]! })),
  );
  return [...new Set(found.sort((a, b) => a.at - b.at).map(({ specifier }) => specifier))];
}

/** `file` es relativo a src/: `adapters/tts/kokoro.ts`. */
function resolve(specifier: string, file: string): Dependency {
  if (specifier.startsWith('.')) {
    const path = posix.normalize(posix.join(posix.dirname(file), specifier)).replace(/\.(js|ts|mjs|mts)$/, '');
    return { kind: 'source', specifier, path: `${path}.ts` };
  }
  if (isBuiltin(specifier)) return { kind: 'node', specifier };
  return { kind: 'package', specifier };
}

function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((path) => path.split('\\').join('/'))
    .filter((path) => path.endsWith('.ts') && !path.endsWith('.d.ts'))
    .sort();
}

function violationsOf(rule: Rule, files: string[]): string[] {
  return files.flatMap((file) =>
    importsOf(readFileSync(join(SRC, file), 'utf8'))
      .map((specifier) => resolve(specifier, file))
      .filter((dependency) => !rule.allows(dependency, file))
      .map((dependency) => `src/${file} importa "${dependency.specifier}": ${rule.layer} puede importar ${rule.mayImport}`),
  );
}

describe('Regla de dependencias (docs/ARCHITECTURE.md)', () => {
  const files = sourceFiles();

  for (const rule of rules) {
    it(`${rule.layer} puede importar ${rule.mayImport}`, () => {
      const covered = files.filter((file) => rule.covers(file));

      expect(covered, `la fila ${rule.layer} no cubre ningún archivo de src/`).not.toHaveLength(0);
      expect(violationsOf(rule, covered)).toEqual([]);
    });
  }

  it('cada archivo de src/ pertenece a una sola fila de la tabla', () => {
    const misplaced = files
      .map((file) => ({ file, rows: rules.filter((rule) => rule.covers(file)).map((rule) => rule.layer) }))
      .filter(({ rows }) => rows.length !== 1)
      .map(({ file, rows }) =>
        rows.length === 0 ? `src/${file} no pertenece a ninguna fila` : `src/${file} pertenece a ${rows.join(' y ')}`,
      );

    expect(misplaced).toEqual([]);
  });
});

describe('importsOf', () => {
  it('lee importaciones de valores y de tipos, también en varias líneas', () => {
    const source = [
      "import { readFile } from 'node:fs/promises';",
      'import type { Port } from "../core/ports.js";',
      'import {',
      '  type A,',
      '  b,',
      "} from './a.js';",
    ].join('\n');

    expect(importsOf(source)).toEqual(['node:fs/promises', '../core/ports.js', './a.js']);
  });

  it('lee reexportaciones, importaciones sin nombre y dinámicas', () => {
    const source = [
      "export * from './todo.js';",
      "export type { Session } from '../core/voice-session.js';",
      "import './efecto.js';",
      "const sdk = await import('@modelcontextprotocol/sdk/client/index.js');",
    ].join('\n');

    expect(importsOf(source)).toEqual([
      './todo.js',
      '../core/voice-session.js',
      './efecto.js',
      '@modelcontextprotocol/sdk/client/index.js',
    ]);
  });

  it('no confunde con una importación el texto que solo la menciona', () => {
    const source = "export const help = 'importa la voz desde el núcleo';\nexport function from() {}";

    expect(importsOf(source)).toEqual([]);
  });
});

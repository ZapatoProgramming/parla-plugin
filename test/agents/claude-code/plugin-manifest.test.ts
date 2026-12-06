import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LOCK_PATH } from '../../../src/adapters/lock/file-lock.js';
import { claudeCodeAgent, opencodeAgent } from '../../../src/agents/profile.js';
import { SERVER_NAME } from '../../../src/mcp/server.js';

/**
 * Claude Code nombra las herramientas `mcp__plugin_<plugin>_<servidor>__<herramienta>` y los comandos
 * `/<plugin>:<comando>`. El perfil, los hooks y el comando converse escriben esos nombres a mano: si el plugin o el
 * servidor cambian de nombre y ellos no, el plugin instalado deja de reconocer sus propias herramientas.
 */
const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const readJson = (path: string) => JSON.parse(readFileSync(repo(path), 'utf8'));

const plugin = readJson('plugins/claude-code/.claude-plugin/plugin.json');
const marketplace = readJson('.claude-plugin/marketplace.json');
const mcp = readJson('plugins/claude-code/.mcp.json');
const hooks = readJson('plugins/claude-code/hooks/hooks.json');
const pkg = readJson('package.json');

describe('el plugin de Claude Code', () => {
  it('se llama parla-plugin, como el paquete y su marketplace', () => {
    expect(plugin.name).toBe('parla-plugin');
    expect(pkg.name).toBe(plugin.name);
    expect(marketplace.name).toBe(plugin.name);
    expect(marketplace.plugins.map((entry: { name: string }) => entry.name)).toEqual([plugin.name]);
  });

  it('publica un único servidor MCP, el que anuncia el código', () => {
    expect(Object.keys(mcp.mcpServers)).toEqual([SERVER_NAME]);
  });

  it('lanza el servidor empaquetado que genera npm run build', () => {
    const [, entry] = mcp.mcpServers[SERVER_NAME].args as string[];
    expect(entry).toBe('${CLAUDE_PLUGIN_ROOT}/server/parla-plugin.mjs');
    expect(existsSync(repo(`plugins/claude-code/${entry!.replace('${CLAUDE_PLUGIN_ROOT}/', '')}`))).toBe(true);
  });

  it('el perfil de Claude Code usa los nombres que Claude Code da a sus herramientas y comandos', () => {
    expect(claudeCodeAgent.toolPrefix).toBe(`mcp__plugin_${plugin.name}_${SERVER_NAME}__`);
    expect(claudeCodeAgent.converseCommand).toBe(`/${plugin.name}:converse`);
  });

  it('los hooks escuchan a sus propias herramientas', () => {
    const matchers = Object.values(hooks.hooks as Record<string, { matcher?: string }[]>)
      .flat()
      .map((hook) => hook.matcher)
      .filter((matcher): matcher is string => matcher?.startsWith('mcp__') ?? false);
    expect(matchers).not.toHaveLength(0);
    for (const matcher of matchers) expect(matcher.startsWith(claudeCodeAgent.toolPrefix)).toBe(true);
  });

  it('los hooks de narración solo arrancan Node si existe el cerrojo de voz que escribe el servidor', () => {
    const commands = Object.values(hooks.hooks as Record<string, { hooks: { command: string }[] }[]>)
      .flat()
      .flatMap((entry) => entry.hooks.map((hook) => hook.command));
    const locks = commands.flatMap((command) =>
      [...command.matchAll(/\[ -f "\$HOME\/([^"]+)" \]/g)].map((match) => join(homedir(), match[1]!)),
    );
    expect(locks).not.toHaveLength(0);
    for (const lock of locks) expect(lock).toBe(DEFAULT_LOCK_PATH);
  });
});

describe('el servidor MCP en OpenCode', () => {
  it('se registra con el nombre del servidor, que OpenCode antepone a sus herramientas', () => {
    expect(opencodeAgent.toolPrefix).toBe(`${SERVER_NAME}_`);
  });
});

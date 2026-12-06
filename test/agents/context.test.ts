import { describe, expect, it } from 'vitest';
import { resolveAgentContext } from '../../src/agents/context.js';
import { builtinHosts, type AgentHost } from '../../src/agents/hosts.js';

describe('contexto del agente', () => {
  it('un cliente genérico no hereda variables de Claude Code del entorno', () => {
    const context = resolveAgentContext({ CLAUDE_PROJECT_DIR: '/repos/claude' }, '/repos/actual');
    expect(context.profile.id).toBe('generic');
    expect(context.projectDirectory).toBe('/repos/actual');
    expect(context.label).toBe('Asistente · actual');
  });

  it('el adaptador de Claude Code sigue leyendo su directorio de proyecto', () => {
    const context = resolveAgentContext(
      { CLAUDOICE_AGENT: 'claude-code', CLAUDE_PROJECT_DIR: '/repos/claude' },
      '/plugin/cache',
    );
    expect(context.projectDirectory).toBe('/repos/claude');
    expect(context.label).toBe('Claude Code · claude');
  });

  it('OpenCode usa el cwd del host, no la variable de Claude Code', () => {
    const context = resolveAgentContext(
      { CLAUDOICE_AGENT: 'opencode', CLAUDE_PROJECT_DIR: '/repos/claude' },
      '/repos/opencode',
    );
    expect(context.projectDirectory).toBe('/repos/opencode');
    expect(context.label).toBe('OpenCode · opencode');
  });

  it('el directorio explícito de Claudoice tiene prioridad en cualquier host', () => {
    for (const agent of ['generic', 'claude-code', 'opencode']) {
      const context = resolveAgentContext(
        { CLAUDOICE_AGENT: agent, CLAUDOICE_PROJECT_DIR: ' /repos/elegido ', CLAUDE_PROJECT_DIR: '/repos/claude' },
        '/cwd',
      );
      expect(context.projectDirectory).toBe('/repos/elegido');
    }
  });

  it('ignora variables vacías y rechaza agentes desconocidos con un error de configuración', () => {
    expect(resolveAgentContext({ CLAUDOICE_AGENT: ' ', CLAUDOICE_PROJECT_DIR: '' }, '/cwd').profile.id).toBe('generic');
    expect(() => resolveAgentContext({ CLAUDOICE_AGENT: 'typo' }, '/cwd')).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID', message: expect.stringContaining('CLAUDOICE_AGENT') }),
    );
  });

  it('Claude Code avisa de lo que escribe el usuario; los hosts sin transcript no', () => {
    expect(resolveAgentContext({ CLAUDOICE_AGENT: 'claude-code' }, '/cwd').host.typedInput).toBeTypeOf('function');
    for (const agent of ['generic', 'opencode']) {
      expect(resolveAgentContext({ CLAUDOICE_AGENT: agent }, '/cwd').host.typedInput).toBeUndefined();
    }
  });

  it('un host nuevo se añade a la lista sin tocar la entrada', () => {
    const mine: AgentHost = {
      profile: { id: 'mi-agente', displayName: 'Mi agente', assistantLabel: 'Asistente', toolPrefix: 'voz_', transcriptDisplay: 'assistant' },
    };
    const context = resolveAgentContext({ CLAUDOICE_AGENT: 'mi-agente' }, '/repos/proyecto', [...builtinHosts, mine]);
    expect(context.host).toBe(mine);
    expect(context.profile).toBe(mine.profile);
    expect(context.label).toBe('Mi agente · proyecto');
    expect(() => resolveAgentContext({ CLAUDOICE_AGENT: 'otro' }, '/cwd', [...builtinHosts, mine])).toThrow(
      expect.objectContaining({ message: expect.stringContaining('mi-agente') }),
    );
  });
});

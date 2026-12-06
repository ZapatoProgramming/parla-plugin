import type { TypedInput } from '../core/ports.js';
import { queuedInput } from './claude-code/queued-input.js';
import { claudeCodeAgent, genericAgent, opencodeAgent, resolveAgentProfile, type AgentProfile } from './profile.js';

/**
 * Un host con todo lo que aporta a la voz: su perfil y, si los tiene, sus propios avisos. La entrada usa lo que el host
 * declara y nunca pregunta cuál es: un host nuevo se añade a la lista sin tocarla.
 */
export interface AgentHost {
  readonly profile: AgentProfile;
  /**
   * El host anota en un transcript lo que escribe el usuario: `listen` y `ask` aceptan su ruta y se cortan en cuanto
   * llega un mensaje escrito. Sin él, el argumento no se publica.
   */
  readonly typedInput?: (transcriptPath: string) => TypedInput;
}

export const builtinHosts: readonly AgentHost[] = [
  { profile: genericAgent },
  { profile: claudeCodeAgent, typedInput: queuedInput },
  { profile: opencodeAgent },
];

/** Busca el host por el id de su perfil. `hosts` admite hosts propios además de los incluidos. */
export function resolveAgentHost(id: string, hosts: readonly AgentHost[] = builtinHosts): AgentHost {
  const profile = resolveAgentProfile(id, hosts.map((host) => host.profile));
  return hosts.find((host) => host.profile === profile)!;
}

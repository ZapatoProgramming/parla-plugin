import { basename } from 'node:path';
import { builtinHosts, resolveAgentHost, type AgentHost } from './hosts.js';
import type { AgentProfile } from './profile.js';

export interface AgentContext {
  readonly host: AgentHost;
  readonly profile: AgentProfile;
  readonly projectDirectory: string;
  readonly label: string;
}

/** El contexto del host se resuelve en la entrada, nunca dentro del núcleo de voz. `hosts` admite hosts propios. */
export function resolveAgentContext(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  hosts: readonly AgentHost[] = builtinHosts,
): AgentContext {
  const read = (key: string) => env[key]?.trim() || undefined;
  const host = resolveAgentHost(read('CLAUDOICE_AGENT') ?? 'generic', hosts);
  const { profile } = host;
  const projectDirectory =
    read('CLAUDOICE_PROJECT_DIR') ??
    (profile.projectDirectoryEnv ? read(profile.projectDirectoryEnv) : undefined) ??
    cwd;
  return {
    host,
    profile,
    projectDirectory,
    label: `${profile.displayName} · ${basename(projectDirectory) || projectDirectory}`,
  };
}

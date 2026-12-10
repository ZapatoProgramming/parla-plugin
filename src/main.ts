#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { channelPathFor, listenChannel, reapChannels, type Channel } from './adapters/channel/socket-channel.js';
import { fileLog } from './adapters/shared/file-log.js';
import { DATA_LAYOUT, PACKAGE_VERSION } from './adapters/shared/paths.js';
import { resolveAgentContext } from './agents/context.js';
import { createDotEnv } from './config.js';
import { messageOf } from './core/errors.js';
import { createVoiceMcpServer } from './mcp/server.js';
import { createVoiceApp } from './voice-app.js';

/** Entrada MCP por stdio: une la voz montada, el host que la usa y el ciclo de vida del proceso. */
async function main(): Promise<void> {
  // El .env puede fijar el host (PARLA_AGENT): se aplica antes de saber quién pide la voz.
  const dotEnv = createDotEnv();
  dotEnv.refresh();
  const agent = resolveAgentContext(process.env, process.cwd());

  // Un host cuyos hooks narran los pasos los envía por un socket, que se anuncia con la reserva de la voz.
  const channelPath = agent.profile.narratesSteps ? channelPathFor(process.pid) : undefined;
  let channel: Channel | undefined;

  // Una sesión por conexión stdio. Un host que comparte MCP entre chats necesita un adaptador por conversación.
  const { session, releaseSync } = createVoiceApp({ label: agent.label, channel: channelPath, dotEnv, log });
  process.on('exit', () => {
    releaseSync();
    channel?.closeSync();
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => process.exit(0));
  process.stdin.once('end', () => process.exit(0));

  /** La sesión del host a la que sirve este servidor: el canal solo atiende sus mensajes, no los de otros chats. */
  let hostSession: string | undefined;
  if (channelPath) {
    // Un servidor que murió de golpe pudo dejar su socket.
    reapChannels().catch(() => {});
    listenChannel(channelPath, (message) => {
      if (!hostSession || message.session !== hostSession) return;
      if (message.type === 'step') session.step(message.text);
      else session.interrupt();
    }).then(
      (opened) => {
        channel = opened;
      },
      (error) => log(`sin narración de pasos: ${messageOf(error)}`),
    );
  }

  const server = createVoiceMcpServer(session, {
    version: PACKAGE_VERSION,
    agent: agent.profile,
    // Un host sin transcript avisa de lo escrito por su cuenta.
    typedInput: agent.host.typedInput,
    onSession: channelPath
      ? (sessionId) => {
        hostSession = sessionId;
      }
      : undefined,
  });

  await server.connect(new StdioServerTransport());
  log(`listo (agente: ${agent.profile.id})`);
}

// stdout pertenece al protocolo MCP: todo log va a stderr y, como el host solo guarda el del arranque, a un archivo.
const toFile = fileLog(DATA_LAYOUT.logFile);
const log = (message: string) => {
  console.error(`[vozalumbre] ${message}`);
  toFile(message);
};

main().catch((error: unknown) => {
  log(messageOf(error));
  process.exit(1);
});

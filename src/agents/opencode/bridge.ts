import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { z } from 'zod';
import type { NativeVoice } from '../../core/native-conversation.js';
import type { StartResult } from '../../core/voice-session.js';
import {
  endedResultSchema,
  inputModeResultSchema,
  listenResultSchema,
  selectMicrophoneResultSchema,
  spokenResultSchema,
  startResultSchema,
} from '../../mcp/results.js';

export interface OpenCodeVoiceBridge extends NativeVoice {
  start(takeover?: boolean): Promise<StartResult>;
}

/** Un proceso privado por conversación nativa: no usa el MCP compartido del proyecto. */
export async function connectVoiceBridge(directory: string, nodeBinary = 'node', signal?: AbortSignal): Promise<OpenCodeVoiceBridge> {
  const client = new Client({ name: 'parla-plugin-opencode-tui', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: nodeBinary,
    args: [fileURLToPath(new URL('../../main.js', import.meta.url))],
    cwd: directory,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      CLAUDOICE_AGENT: 'opencode',
      CLAUDOICE_PROJECT_DIR: directory,
    },
    stderr: 'pipe',
  });
  let stderr = '';
  const connecting = client.connect(transport, { timeout: 10_000, signal });
  transport.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2_000); });
  try {
    await connecting;
  } catch (error) {
    await transport.close();
    throw new Error(`No se pudo iniciar Claudoice. ${stderr.trim() || String(error)}`, { cause: error });
  }

  async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const result = await client.callTool({ name, arguments: args }, undefined, {
      signal,
      timeout: name === 'set_input_mode' || name === 'end_voice' ? 3_000 : 900_000,
    });
    const text = (result.content as { type: string; text?: string }[])
      .filter((block) => block.type === 'text').map((block) => block.text ?? '').join('\n');
    if (result.isError) throw new Error(text);
    return schema.parse(JSON.parse(text));
  }

  return {
    start: (takeover = false) => call('start_voice', { takeover }, startResultSchema),
    async setInputMode(mode) {
      await call('set_input_mode', { mode }, inputModeResultSchema);
    },
    listen: ({ signal, maxSeconds } = {}) => call('listen', maxSeconds ? { maxSeconds } : {}, listenResultSchema, signal),
    speak: ({ text, listenAfter, wait, signal }) => call('speak', { text, listenAfter, ...(wait ? { wait } : {}) }, spokenResultSchema, signal),
    selectMicrophone: (name) => call('set_microphone', { name }, selectMicrophoneResultSchema),
    async end() { await call('end_voice', {}, endedResultSchema); },
    close: () => client.close(),
  };
}

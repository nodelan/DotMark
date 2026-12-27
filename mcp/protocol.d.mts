import type { KnowledgeStoreProvider } from './knowledge-store.mjs';

export const SERVER_INFO: { name: string; version: string };
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[];
export const DEFAULT_MAX_FRAME_BYTES: number;
export const MCP_TOOLS: ReadonlyArray<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}>;
export const MCP_RESOURCES: ReadonlyArray<{
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}>;

export type FramingMode = 'jsonl' | 'content-length';

export function createMcpHandler(
  storeProvider: KnowledgeStoreProvider,
): (rawMessage: unknown) => Promise<Record<string, unknown> | Array<Record<string, unknown>> | null>;

export function formatFramedMessage(message: unknown, framing?: FramingMode): string;

export interface MessageFramerOptions {
  maxBufferBytes?: number;
}

export function createMessageFramer(
  onMessage: (message: unknown, framing: FramingMode) => void,
  onParseError?: (errorReply: Record<string, unknown>, framing: FramingMode) => void,
  options?: MessageFramerOptions,
): {
  push(chunk: Buffer | string): void;
  flush(): void;
};

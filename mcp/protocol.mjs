export const SERVER_INFO = {
  name: 'dotmark-mcp',
  version: '1.0.0',
};

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BLOCK_BYTES = 64 * 1024;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const MCP_TOOLS = [
  {
    name: 'dotmark_get_overview',
    description:
      'Get a high-level summary of the user\'s non-private DotMark knowledge base (boards, reading progress, notes, highlights, bookmarks, top domains, and recent saves). Privacy Mode data is strictly excluded.',
    inputSchema: {
      type: 'object',
      properties: {
        topDomainsLimit: { type: 'integer', minimum: 1, maximum: 30, default: 10 },
        recentLimit: { type: 'integer', minimum: 1, maximum: 20, default: 8 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'dotmark_list_boards',
    description:
      'List all non-private DotMark project boards and their sub-groups with page counts, note counts, and reading progress.',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: { type: 'boolean', default: false },
        includeUnsorted: { type: 'boolean', default: true },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'dotmark_search_pages',
    description:
      'Search non-private saved DotMark pages across titles, summaries, URLs, Markdown companion notes, AI summaries, and paragraph highlights. Filter by board, sub-group, domain, readState, archive status, dashboard pin, or note presence.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword(s) to match across title, summary, URL, notes, and highlights' },
        board: { type: 'string', description: 'Filter by board ID or board name (case-insensitive); use "unsorted" for unfiled pages' },
        group: { type: 'string', description: 'Filter by sub-group ID or name' },
        domain: { type: 'string', description: 'Filter by domain/hostname substring (e.g. "github.com")' },
        readState: { type: 'string', enum: ['unread', 'reading', 'read'] },
        includeArchived: { type: 'boolean', default: false },
        hasNote: { type: 'boolean', description: 'Only return pages with companion notes or highlights' },
        inDashboard: { type: 'boolean', description: 'Only return pages pinned to Dashboard' },
        sort: { type: 'string', enum: ['relevance', 'recent', 'updated', 'title'], default: 'relevance' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'dotmark_get_page_detail',
    description:
      'Get full metadata, companion Markdown note, AI summary, and paragraph highlights/anchors for a specific non-private DotMark page by ID or URL.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'DotMark item ID' },
        url: { type: 'string', description: 'Page URL or canonical URL' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'dotmark_list_highlights',
    description:
      'Aggregate highlighted passages, anchored quotes, and companion note excerpts across non-private boards for study, synthesis, and citation.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword filter across quote, point, heading, page title, or note' },
        board: { type: 'string', description: 'Optional board ID or board name filter' },
        includeNoteOnly: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'dotmark_search_bookmarks',
    description:
      'Search non-private browser bookmarks by keyword, folder path, root folder, or domain. Privacy Mode bookmark folders and their descendants are strictly excluded.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword(s) to match across bookmark title, URL, or folder path' },
        folder: { type: 'string', description: 'Filter by folder name or folder path substring' },
        rootFolder: { type: 'string', enum: ['bookmarks-bar', 'other', 'mobile'] },
        domain: { type: 'string', description: 'Filter by domain substring' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

export const MCP_RESOURCES = [
  {
    uri: 'dotmark://overview',
    name: 'DotMark Knowledge Overview',
    description: 'High-level JSON overview of the user\'s non-private DotMark boards, pages, notes, and bookmarks.',
    mimeType: 'application/json',
  },
  {
    uri: 'dotmark://boards',
    name: 'DotMark Project Boards',
    description: 'Structured JSON list of all non-private DotMark boards, sub-groups, and reading progress.',
    mimeType: 'application/json',
  },
  {
    uri: 'dotmark://highlights',
    name: 'DotMark Highlights & Notes Digest',
    description: 'Readable Markdown digest of highlighted passages and companion notes across non-private boards.',
    mimeType: 'text/markdown',
  },
];

const SERVER_INSTRUCTIONS = [
  'DotMark MCP provides read-only access to the user\'s non-private saved webpages, project boards, Markdown companion notes, paragraph highlights, and browser bookmarks.',
  'Privacy Mode boards and Privacy Mode bookmark folders are strictly excluded and cannot be queried.',
  'Always cite original page titles and source URLs when referencing retrieved knowledge.',
].join(' ');

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function asObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
}

function toolJsonResponse(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

export function createMcpHandler(storeProvider) {
  async function executeTool(name, args) {
    const store = await storeProvider.getStore();
    switch (name) {
      case 'dotmark_get_overview':
        return toolJsonResponse(store.getOverview(args));
      case 'dotmark_list_boards':
        return toolJsonResponse(store.listBoards(args));
      case 'dotmark_search_pages':
        return toolJsonResponse(store.searchPages(args));
      case 'dotmark_get_page_detail': {
        const detail = store.getPageDetail(args);
        return toolJsonResponse(detail, !detail.found);
      }
      case 'dotmark_list_highlights':
        return toolJsonResponse(store.listHighlights(args));
      case 'dotmark_search_bookmarks':
        return toolJsonResponse(store.searchBookmarks(args));
      default:
        return null;
    }
  }

  async function readResource(uri) {
    const store = await storeProvider.getStore();
    if (uri === 'dotmark://overview') {
      return {
        contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(store.getOverview(), null, 2) }],
      };
    }
    if (uri === 'dotmark://boards') {
      return {
        contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(store.listBoards(), null, 2) }],
      };
    }
    if (uri === 'dotmark://highlights') {
      return {
        contents: [{ uri, mimeType: 'text/markdown', text: store.renderHighlightsMarkdown() }],
      };
    }
    return null;
  }

  async function handleSingleMessage(message) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }

    const hasId = Object.hasOwn(message, 'id');
    const id = hasId ? message.id : undefined;
    const validId = id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method || (hasId && !validId)) {
      return jsonRpcError(hasId && validId ? id : null, -32600, 'Invalid Request');
    }

    const { method } = message;
    const params = asObject(message.params);

    // JSON-RPC notifications (no id) never return a response.
    if (!hasId) {
      return null;
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: SERVER_INFO,
        instructions: SERVER_INSTRUCTIONS,
      });
    }

    if (method === 'ping') {
      return jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, { tools: MCP_TOOLS });
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName) {
        return jsonRpcError(id, -32602, 'Invalid params: missing tool "name"');
      }
      const known = MCP_TOOLS.some(t => t.name === toolName);
      if (!known) {
        return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
      }
      try {
        const result = await executeTool(toolName, asObject(params.arguments));
        return jsonRpcResult(id, result);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return jsonRpcResult(id, toolJsonResponse({ error: msg }, true));
      }
    }

    if (method === 'resources/list') {
      return jsonRpcResult(id, { resources: MCP_RESOURCES });
    }

    if (method === 'resources/read') {
      const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
      if (!uri) {
        return jsonRpcError(id, -32602, 'Invalid params: missing resource "uri"');
      }
      const known = MCP_RESOURCES.some(r => r.uri === uri);
      if (!known) {
        return jsonRpcError(id, -32002, `Resource not found: ${uri}`);
      }
      try {
        const resource = await readResource(uri);
        return jsonRpcResult(id, resource);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return jsonRpcError(id, -32603, msg);
      }
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  return async function handleMessage(rawMessage) {
    if (Array.isArray(rawMessage)) {
      if (rawMessage.length === 0) return jsonRpcError(null, -32600, 'Invalid Request');
      const replies = [];
      for (const entry of rawMessage) {
        const reply = await handleSingleMessage(entry);
        if (reply !== null) replies.push(reply);
      }
      return replies.length > 0 ? replies : null;
    }
    return handleSingleMessage(rawMessage);
  };
}

export function formatFramedMessage(message, framing = 'jsonl') {
  const json = JSON.stringify(message);
  if (framing === 'content-length') {
    const byteLength = Buffer.byteLength(json, 'utf8');
    return `Content-Length: ${byteLength}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

/**
 * Dual-framing stdio parser supporting both MCP-standard newline-delimited JSON (JSONL)
 * and LSP-style Content-Length headers (with arbitrary header ordering, e.g. Content-Type first).
 */
export function createMessageFramer(onMessage, onParseError, options = {}) {
  const maxBufferBytes =
    typeof options?.maxBufferBytes === 'number' && Number.isFinite(options.maxBufferBytes) && options.maxBufferBytes >= 64
      ? Math.floor(options.maxBufferBytes)
      : DEFAULT_MAX_FRAME_BYTES;
  let buffer = Buffer.alloc(0);
  let lastFraming = 'jsonl';
  let droppingUntilNewline = false;

  function findHeaderSeparator(buf) {
    const sepCrlf = buf.indexOf('\r\n\r\n');
    const sepLf = buf.indexOf('\n\n');
    if (sepCrlf >= 0 && (sepLf < 0 || sepCrlf < sepLf)) {
      return { sepIdx: sepCrlf, sepLen: 4 };
    }
    if (sepLf >= 0) {
      return { sepIdx: sepLf, sepLen: 2 };
    }
    return { sepIdx: -1, sepLen: 0 };
  }

  function parseContentLengthHeader(headerText) {
    let foundLength = null;
    for (const rawLine of headerText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^content-length\s*:\s*(\S+)$/i.exec(line);
      if (!match) continue;
      if (!/^\d+$/.test(match[1])) return -1;
      const parsed = Number(match[1]);
      if (!Number.isSafeInteger(parsed) || parsed < 0) return -1;
      foundLength = parsed;
    }
    return foundLength;
  }

  function drain() {
    while (buffer.length > 0) {
      if (droppingUntilNewline) {
        const nl = buffer.indexOf(0x0a);
        if (nl < 0) {
          buffer = Buffer.alloc(0);
          return;
        }
        buffer = buffer.subarray(nl + 1);
        droppingUntilNewline = false;
      }

      // Skip leading blank lines / whitespace between messages.
      let offset = 0;
      while (offset < buffer.length && (buffer[offset] === 0x0a || buffer[offset] === 0x0d || buffer[offset] === 0x20 || buffer[offset] === 0x09)) {
        offset++;
      }
      if (offset > 0) buffer = buffer.subarray(offset);
      if (buffer.length === 0) return;

      const firstByte = buffer[0];
      const maybeJsonStart = firstByte === 0x7b || firstByte === 0x5b; // '{' or '['

      if (!maybeJsonStart) {
        const newlineIdx = buffer.indexOf(0x0a);
        if (newlineIdx < 0) {
          // Wait for either the rest of the header block or the trailing newline.
          return;
        }
        const firstLine = buffer.subarray(0, newlineIdx).toString('ascii').replace(/\r$/, '');
        if (/^(?:content-length|content-type)\s*:/i.test(firstLine)) {
          lastFraming = 'content-length';
          const { sepIdx, sepLen } = findHeaderSeparator(buffer);
          if (sepIdx < 0) {
            if (buffer.length > Math.min(MAX_HEADER_BLOCK_BYTES, maxBufferBytes)) {
              buffer = Buffer.alloc(0);
              onParseError?.(jsonRpcError(null, -32700, 'Parse error: header block exceeds limit'), 'content-length');
            }
            return;
          }

          const headerText = buffer.subarray(0, sepIdx).toString('ascii');
          const length = parseContentLengthHeader(headerText);
          const bodyStart = sepIdx + sepLen;
          if (length === null || length < 0) {
            buffer = buffer.subarray(bodyStart);
            onParseError?.(jsonRpcError(null, -32700, 'Parse error: invalid Content-Length header'), 'content-length');
            continue;
          }
          if (length > maxBufferBytes) {
            buffer = Buffer.alloc(0);
            onParseError?.(jsonRpcError(null, -32700, 'Parse error: frame exceeds maximum buffer size'), 'content-length');
            return;
          }
          if (buffer.length < bodyStart + length) return;

          const bodyText = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
          buffer = buffer.subarray(bodyStart + length);
          try {
            onMessage(JSON.parse(bodyText), 'content-length');
          } catch {
            onParseError?.(jsonRpcError(null, -32700, 'Parse error'), 'content-length');
          }
          continue;
        }
      }

      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx < 0) return;
      const line = buffer.subarray(0, newlineIdx).toString('utf8').trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (!line) continue;
      lastFraming = 'jsonl';
      try {
        onMessage(JSON.parse(line), 'jsonl');
      } catch {
        onParseError?.(jsonRpcError(null, -32700, 'Parse error'), 'jsonl');
      }
    }
  }

  return {
    push(chunk) {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (droppingUntilNewline) {
        const nl = next.indexOf(0x0a);
        if (nl < 0) return;
        droppingUntilNewline = false;
        const remainder = next.subarray(nl + 1);
        if (remainder.length > 0) this.push(remainder);
        return;
      }
      if (buffer.length + next.length > maxBufferBytes) {
        // Check whether a Content-Length header already fits before overflowing.
        buffer = Buffer.alloc(0);
        const nl = next.indexOf(0x0a);
        onParseError?.(jsonRpcError(null, -32700, 'Parse error: frame exceeds maximum buffer size'), lastFraming);
        if (nl >= 0) {
          const remainder = next.subarray(nl + 1);
          if (remainder.length > 0) this.push(remainder);
        } else {
          droppingUntilNewline = true;
        }
        return;
      }
      buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);
      drain();
    },
    flush() {
      if (droppingUntilNewline) {
        droppingUntilNewline = false;
        buffer = Buffer.alloc(0);
        return;
      }
      const remaining = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (!remaining) return;
      const framing = /^[A-Za-z][A-Za-z0-9-]*\s*:/.test(remaining) ? 'content-length' : lastFraming;
      try {
        onMessage(JSON.parse(remaining), framing);
      } catch {
        onParseError?.(jsonRpcError(null, -32700, 'Parse error'), framing);
      }
    },
  };
}

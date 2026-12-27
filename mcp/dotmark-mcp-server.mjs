#!/usr/bin/env node
import { createLiveKnowledgeProvider } from './knowledge-store.mjs';
import { createMcpHandler, createMessageFramer, formatFramedMessage, SERVER_INFO } from './protocol.mjs';

function parseCliArgs(argv) {
  const result = {
    dataPath: process.env.DOTMARK_DATA_PATH ?? '',
    excludeBoards: process.env.DOTMARK_EXCLUDE_BOARDS ?? '',
    excludeFolders: process.env.DOTMARK_EXCLUDE_FOLDERS ?? '',
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--version' || arg === '-v') {
      result.version = true;
    } else if (arg === '--data' && i + 1 < argv.length) {
      result.dataPath = argv[++i];
    } else if (arg.startsWith('--data=')) {
      result.dataPath = arg.slice('--data='.length);
    } else if (arg === '--exclude-boards' && i + 1 < argv.length) {
      result.excludeBoards = argv[++i];
    } else if (arg.startsWith('--exclude-boards=')) {
      result.excludeBoards = arg.slice('--exclude-boards='.length);
    } else if (arg === '--exclude-folders' && i + 1 < argv.length) {
      result.excludeFolders = argv[++i];
    } else if (arg.startsWith('--exclude-folders=')) {
      result.excludeFolders = arg.slice('--exclude-folders='.length);
    }
  }
  return result;
}

const HELP_TEXT = `DotMark Local MCP Server (${SERVER_INFO.name} v${SERVER_INFO.version})

Read-only Model Context Protocol (stdio JSON-RPC 2.0) server for querying your
non-private DotMark boards, pages, Markdown notes, highlights, and bookmarks.
Privacy Mode data is strictly excluded.

Usage:
  node mcp/dotmark-mcp-server.mjs --data <path> [options]

Options:
  --data <path>               Path to dotmark-ai-knowledge.json (recommended),
                              .dotmark.json, remote sync dir, or Obsidian Vault dir
                              (env: DOTMARK_DATA_PATH)
  --exclude-boards <csv>      Extra board IDs or names to exclude (env: DOTMARK_EXCLUDE_BOARDS)
  --exclude-folders <csv>     Extra bookmark folder names/paths to exclude (env: DOTMARK_EXCLUDE_FOLDERS)
  -v, --version               Print server version
  -h, --help                  Show this help message
`;

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stderr.write(HELP_TEXT);
    process.exit(0);
  }
  if (opts.version) {
    process.stdout.write(`${SERVER_INFO.name} ${SERVER_INFO.version}\n`);
    process.exit(0);
  }

  const provider = createLiveKnowledgeProvider({
    dataPath: opts.dataPath,
    excludeBoards: opts.excludeBoards,
    excludeFolders: opts.excludeFolders,
  });
  const handleMessage = createMcpHandler(provider);

  let stdoutBroken = false;
  process.stdout.on('error', error => {
    stdoutBroken = true;
    if (error && (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED')) {
      process.exitCode = 0;
      process.stdin.pause();
      return;
    }
    process.stderr.write(`[dotmark-mcp] stdout error: ${error instanceof Error ? error.message : String(error)}\n`);
  });

  function writeStdout(chunk) {
    if (stdoutBroken || process.stdout.destroyed || !process.stdout.writable) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        process.stdout.off('drain', done);
        process.stdout.off('error', done);
        process.stdout.off('close', done);
        resolve();
      };
      try {
        if (process.stdout.write(chunk)) {
          done();
          return;
        }
      } catch {
        stdoutBroken = true;
        done();
        return;
      }
      process.stdout.once('drain', done);
      process.stdout.once('error', done);
      process.stdout.once('close', done);
    });
  }

  let writeChain = Promise.resolve();
  const enqueueReply = (replyPromise, framing) => {
    // Attach rejection handling immediately so concurrent in-flight errors never trigger UnhandledPromiseRejection.
    const settledReply = Promise.resolve(replyPromise).then(
      value => ({ ok: true, value }),
      error => ({ ok: false, error }),
    );
    writeChain = writeChain
      .then(async () => {
        const outcome = await settledReply;
        if (!outcome.ok) {
          process.stderr.write(
            `[dotmark-mcp] Internal error: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}\n`,
          );
          return;
        }
        if (outcome.value !== null && outcome.value !== undefined) {
          await writeStdout(formatFramedMessage(outcome.value, framing));
        }
      })
      .catch(error => {
        process.stderr.write(`[dotmark-mcp] Internal error: ${error instanceof Error ? error.message : String(error)}\n`);
      });
  };

  const framer = createMessageFramer(
    (message, framing) => {
      enqueueReply(handleMessage(message), framing);
    },
    (parseErr, framing) => {
      enqueueReply(Promise.resolve(parseErr), framing);
    },
  );

  process.stdin.on('data', chunk => {
    if (stdoutBroken) return;
    framer.push(chunk);
  });
  process.stdin.on('end', () => {
    if (!stdoutBroken) framer.flush();
    void writeChain;
  });
  process.stdin.on('error', error => {
    process.stderr.write(`[dotmark-mcp] stdin error: ${error.message}\n`);
  });
}

main();

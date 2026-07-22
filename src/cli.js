'use strict';

const path = require('node:path');

const { DEFAULT_CHUNK_SIZE, serve } = require('./server');

const VERSION = '0.2.4';

function buildHelp() {
  return [
    'Usage: web-fss [port] [options]',
    '',
    'Simple file server with directory listing, range download and resumable upload.',
    '',
    'Options:',
    '  -b, --bind <addr>          Bind address (default: 0.0.0.0)',
    '  -d, --directory <path>     Directory to serve (default: current working directory)',
    '  --base-path <url-path>     Public URL path prefix when served behind a reverse proxy, for example /files',
    `  --chunk-size <bytes>      Upload chunk size in bytes (default: ${DEFAULT_CHUNK_SIZE})`,
    '  --no-upload                Disable upload endpoints and upload button',
    '  --show-hidden              Show hidden files (dotfiles) in directory listing',
    '  --serve-index-html         Auto-serve index.html/index.htm for directory requests',
    '  -h, --help                 Show help message',
    '  --version                  Show version',
  ].join('\n');
}

function takeNext(args, index, flag) {
  const value = args[index + 1];
  if (value == null || value.startsWith('-')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseArgs(argv) {
  const args = Array.from(argv || []);

  const options = {
    port: 8000,
    bind: '0.0.0.0',
    directory: process.cwd(),
    publicBasePath: '',
    chunkSize: DEFAULT_CHUNK_SIZE,
    enableUpload: true,
    showHidden: false,
    serveIndexHtml: false,
  };

  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];

    if (arg === '-h' || arg === '--help') {
      return { help: true };
    }
    if (arg === '--version') {
      return { version: true };
    }

    if (arg === '-b' || arg === '--bind') {
      options.bind = takeNext(args, i, arg);
      i += 1;
      continue;
    }

    if (arg === '-d' || arg === '--directory') {
      options.directory = path.resolve(takeNext(args, i, arg));
      i += 1;
      continue;
    }

    if (arg === '--base-path' || arg === '--url-base') {
      options.publicBasePath = takeNext(args, i, arg);
      i += 1;
      continue;
    }

    if (arg === '--chunk-size') {
      const value = Number.parseInt(takeNext(args, i, arg), 10);
      if (!Number.isFinite(value)) {
        throw new Error('--chunk-size must be an integer');
      }
      options.chunkSize = value;
      i += 1;
      continue;
    }

    if (arg === '--no-upload') {
      options.enableUpload = false;
      continue;
    }

    if (arg === '--show-hidden') {
      options.showHidden = true;
      continue;
    }

    if (arg === '--serve-index-html') {
      options.serveIndexHtml = true;
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }

    positional.push(arg);
  }

  if (positional.length > 1) {
    throw new Error('Only one positional argument is supported: [port]');
  }

  if (positional.length === 1) {
    const parsedPort = Number.parseInt(positional[0], 10);
    if (!Number.isFinite(parsedPort)) {
      throw new Error('port must be an integer');
    }
    options.port = parsedPort;
  }

  if (options.port < 1 || options.port > 65535) {
    throw new Error('port must be between 1 and 65535');
  }

  if (options.chunkSize <= 0) {
    throw new Error('--chunk-size must be > 0');
  }

  return { options };
}

function setupGracefulShutdown(server, options = {}) {
  const processRef = options.processRef || process;
  const forceExitAfterMs = Math.max(100, Number.parseInt(options.forceExitAfterMs, 10) || 1500);
  const sockets = new Set();

  let shuttingDown = false;
  let forceTimer = null;
  let stopped = false;

  const cleanup = () => {
    server.removeListener('connection', onConnection);
    processRef.removeListener('SIGINT', onSigint);
    processRef.removeListener('SIGTERM', onSigterm);
    if (forceTimer) {
      clearTimeout(forceTimer);
      forceTimer = null;
    }
  };

  const stopWithCode = (exitCode) => {
    if (stopped) {
      return;
    }
    stopped = true;
    cleanup();
    processRef.exit(exitCode);
  };

  const closeOpenSockets = (destroy) => {
    for (const socket of sockets) {
      if (destroy) {
        if (typeof socket.destroy === 'function') {
          socket.destroy();
        }
      } else if (typeof socket.end === 'function') {
        socket.end();
      }
    }
  };

  const onConnection = (socket) => {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
  };

  const onSigint = () => {
    if (shuttingDown) {
      // eslint-disable-next-line no-console
      console.log('\nForce stopping server...');
      closeOpenSockets(true);
      stopWithCode(130);
      return;
    }

    shuttingDown = true;
    // eslint-disable-next-line no-console
    console.log('\nStopping server...');

    server.close((error) => {
      if (error) {
        // eslint-disable-next-line no-console
        console.error(`Close server failed: ${error.message}`);
        stopWithCode(1);
        return;
      }
      stopWithCode(0);
    });

    closeOpenSockets(false);
    forceTimer = setTimeout(() => {
      closeOpenSockets(true);
      stopWithCode(130);
    }, forceExitAfterMs);
    if (typeof forceTimer.unref === 'function') {
      forceTimer.unref();
    }
  };

  const onSigterm = () => {
    onSigint();
  };

  server.on('connection', onConnection);
  processRef.on('SIGINT', onSigint);
  processRef.on('SIGTERM', onSigterm);

  return cleanup;
}

async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(`Error: ${error.message}`);
    // eslint-disable-next-line no-console
    console.error('Use --help to view available options.');
    return 1;
  }

  if (parsed.help) {
    // eslint-disable-next-line no-console
    console.log(buildHelp());
    return 0;
  }

  if (parsed.version) {
    // eslint-disable-next-line no-console
    console.log(`web-fss ${VERSION}`);
    return 0;
  }

  const server = await serve(parsed.options);
  setupGracefulShutdown(server);

  return 0;
}

module.exports = {
  VERSION,
  buildHelp,
  main,
  parseArgs,
  setupGracefulShutdown,
};

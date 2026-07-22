'use strict';

const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');

const { parseArgs, setupGracefulShutdown } = require('../src/cli');

function createProcessStub() {
  const processStub = new EventEmitter();
  processStub.exitCode = null;
  processStub.exit = (code) => {
    processStub.exitCode = code;
  };
  return processStub;
}

function createSocketStub() {
  const socket = new EventEmitter();
  socket.endCallCount = 0;
  socket.destroyCallCount = 0;
  socket.end = () => {
    socket.endCallCount += 1;
  };
  socket.destroy = () => {
    socket.destroyCallCount += 1;
    socket.emit('close');
  };
  return socket;
}

test('setupGracefulShutdown exits cleanly when server closes', () => {
  const server = new EventEmitter();
  const processStub = createProcessStub();

  let closeCallback = null;
  server.close = (callback) => {
    closeCallback = callback;
  };

  const cleanup = setupGracefulShutdown(server, {
    processRef: processStub,
    forceExitAfterMs: 200,
  });

  const socket = createSocketStub();
  server.emit('connection', socket);

  processStub.emit('SIGINT');
  assert.equal(socket.endCallCount, 1);
  assert.equal(processStub.exitCode, null);

  closeCallback();
  assert.equal(processStub.exitCode, 0);

  cleanup();
});

test('setupGracefulShutdown force exits when close callback hangs', async () => {
  const server = new EventEmitter();
  const processStub = createProcessStub();

  server.close = () => {};

  const cleanup = setupGracefulShutdown(server, {
    processRef: processStub,
    forceExitAfterMs: 120,
  });

  const socket = createSocketStub();
  server.emit('connection', socket);

  processStub.emit('SIGINT');
  assert.equal(socket.endCallCount, 1);
  assert.equal(processStub.exitCode, null);

  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(socket.destroyCallCount, 1);
  assert.equal(processStub.exitCode, 130);

  cleanup();
});

test('setupGracefulShutdown exits immediately on second SIGINT', () => {
  const server = new EventEmitter();
  const processStub = createProcessStub();

  server.close = () => {};

  const cleanup = setupGracefulShutdown(server, {
    processRef: processStub,
    forceExitAfterMs: 200,
  });

  const socket = createSocketStub();
  server.emit('connection', socket);

  processStub.emit('SIGINT');
  assert.equal(processStub.exitCode, null);

  processStub.emit('SIGINT');
  assert.equal(processStub.exitCode, 130);
  assert.ok(socket.destroyCallCount >= 1);

  cleanup();
});

test('parseArgs accepts public reverse proxy base path', () => {
  const parsed = parseArgs(['9000', '--base-path', '/files/']);

  assert.equal(parsed.options.port, 9000);
  assert.equal(parsed.options.publicBasePath, '/files/');
});

test('parseArgs accepts hidden url-base compatibility alias', () => {
  const parsed = parseArgs(['--url-base', '/files']);

  assert.equal(parsed.options.publicBasePath, '/files');
});

test('parseArgs does not expose Python-incompatible short version flag', () => {
  assert.throws(() => parseArgs(['-v']), /Unknown option: -v/);
});

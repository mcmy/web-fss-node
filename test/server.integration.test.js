'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createWebFSServer, normalizePublicBasePath, normalizeUrlBasePath } = require('../src/server');

async function createTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'web-fss-test-'));
}

async function removeTempDir(dir) {
  await fs.rm(dir, { recursive: true, force: true });
}

async function startServer(basePath, options = {}) {
  const server = createWebFSServer({
    basePath,
    publicBasePath: options.publicBasePath,
    urlBasePath: options.urlBasePath,
    enableUpload: options.enableUpload !== false,
    defaultChunkSize: options.defaultChunkSize || 4,
    showHidden: Boolean(options.showHidden),
    serveIndexHtml: Boolean(options.serveIndexHtml),
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { server, baseUrl };
}

async function closeServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function postJson(baseUrl, pathname, payload) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  return { status: response.status, data };
}

async function postChunk(baseUrl, pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    body,
  });
  const data = await response.json();
  return { status: response.status, data };
}

test('upload flow + range download works', async () => {
  const tempDir = await createTempDir();
  const { server, baseUrl } = await startServer(tempDir, { defaultChunkSize: 4 });

  try {
    const check = await postJson(baseUrl, '/.upload/check', {
      filename: 'a.bin',
      file_size: 6,
      directory: '/',
    });
    assert.equal(check.status, 200);
    assert.equal(check.data.exists, false);
    assert.equal(check.data.can_resume, false);

    const init = await postJson(baseUrl, '/.upload/init', {
      filename: 'a.bin',
      file_size: 6,
      directory: '/',
      mode: 'overwrite',
      chunk_size: 3,
    });
    assert.equal(init.status, 200);
    assert.equal(init.data.bytes_received, 0);

    const chunk1 = await postChunk(
      baseUrl,
      '/.upload/chunk?filename=a.bin&directory=/&start=0&end=3&file_size=6',
      Buffer.from('abc', 'utf8'),
    );
    assert.equal(chunk1.status, 200);
    assert.equal(chunk1.data.bytes_received, 3);

    const chunk2 = await postChunk(
      baseUrl,
      '/.upload/chunk?filename=a.bin&directory=/&start=3&end=6&file_size=6',
      Buffer.from('def', 'utf8'),
    );
    assert.equal(chunk2.status, 200);
    assert.equal(chunk2.data.completed, true);

    const rangeResp = await fetch(`${baseUrl}/a.bin`, {
      headers: { Range: 'bytes=1-4' },
    });
    const rangeBody = Buffer.from(await rangeResp.arrayBuffer());

    assert.equal(rangeResp.status, 206);
    assert.equal(rangeBody.toString('utf8'), 'bcde');

    const directResp = await fetch(`${baseUrl}/a.bin`);
    assert.equal(directResp.status, 200);
    assert.equal(directResp.headers.get('content-disposition'), null);

    const forcedDownloadResp = await fetch(`${baseUrl}/a.bin?download=1`);
    assert.equal(forcedDownloadResp.status, 200);
    const disposition = forcedDownloadResp.headers.get('content-disposition') || '';
    assert.match(disposition, /^attachment;/);
    assert.match(disposition, /filename\*=UTF-8''a\.bin/);

    const fileBytes = await fs.readFile(path.join(tempDir, 'a.bin'));
    assert.equal(fileBytes.toString('utf8'), 'abcdef');

    await assert.rejects(fs.access(path.join(tempDir, 'a.bin.upload')));
  } finally {
    await closeServer(server);
    await removeTempDir(tempDir);
  }
});

test('list API hides hidden files by default and shows parent in subdir', async () => {
  const tempDir = await createTempDir();
  const { server, baseUrl } = await startServer(tempDir, { defaultChunkSize: 4 });

  try {
    await fs.mkdir(path.join(tempDir, 'folder'));
    await fs.writeFile(path.join(tempDir, 'folder', 'child.txt'), 'child', 'utf8');
    await fs.writeFile(path.join(tempDir, 'root.txt'), 'hello', 'utf8');
    await fs.writeFile(path.join(tempDir, '.hidden.txt'), 'secret', 'utf8');

    const rootResp = await fetch(`${baseUrl}/.api/list?directory=/`);
    const rootPayload = await rootResp.json();
    assert.equal(rootResp.status, 200);

    const names = rootPayload.entries.map((item) => item.name);
    assert.ok(names.includes('folder'));
    assert.ok(names.includes('root.txt'));
    assert.ok(!names.includes('.hidden.txt'));
    const folderEntry = rootPayload.entries.find((item) => item.name === 'folder');
    const fileEntry = rootPayload.entries.find((item) => item.name === 'root.txt');
    assert.equal(folderEntry.href, 'folder/');
    assert.equal(fileEntry.href, 'root.txt?download=1');

    const subResp = await fetch(`${baseUrl}/.api/list?directory=/folder/`);
    const subPayload = await subResp.json();
    assert.equal(subResp.status, 200);
    assert.equal(subPayload.path, '/folder/');
    assert.equal(subPayload.entries[0].is_parent, true);
    assert.equal(subPayload.entries[0].href, '../');
  } finally {
    await closeServer(server);
    await removeTempDir(tempDir);
  }
});

test('list API can show hidden files and rejects invalid directory', async () => {
  const tempDir = await createTempDir();
  const { server, baseUrl } = await startServer(tempDir, {
    defaultChunkSize: 4,
    showHidden: true,
  });

  try {
    await fs.writeFile(path.join(tempDir, '.env'), 'A=B', 'utf8');
    await fs.writeFile(path.join(tempDir, '.hidden.txt'), 'secret', 'utf8');

    const rootResp = await fetch(`${baseUrl}/.api/list?directory=/`);
    const rootPayload = await rootResp.json();
    assert.equal(rootResp.status, 200);
    const names = rootPayload.entries.map((item) => item.name);
    assert.ok(names.includes('.env'));
    assert.ok(names.includes('.hidden.txt'));

    const invalidResp = await fetch(`${baseUrl}/.api/list?directory=/missing`);
    const invalidPayload = await invalidResp.json();
    assert.equal(invalidResp.status, 400);
    assert.match(invalidPayload.message, /invalid directory/);
  } finally {
    await closeServer(server);
    await removeTempDir(tempDir);
  }
});

test('delete endpoint removes files and directories including trailing slash route', async () => {
  const tempDir = await createTempDir();
  const { server, baseUrl } = await startServer(tempDir, { defaultChunkSize: 4 });

  try {
    await fs.mkdir(path.join(tempDir, 'to-delete'));
    await fs.writeFile(path.join(tempDir, 'to-delete', 'child.txt'), 'hello', 'utf8');
    await fs.writeFile(path.join(tempDir, 'file-to-delete.txt'), 'x', 'utf8');

    const dirDelete = await postJson(baseUrl, '/.upload/delete', {
      filename: 'to-delete',
      directory: '/',
    });
    assert.equal(dirDelete.status, 200);
    assert.match(dirDelete.data.message, /Deleted directory/);
    await assert.rejects(fs.access(path.join(tempDir, 'to-delete')));

    const fileDelete = await postJson(baseUrl, '/.upload/delete/', {
      filename: 'file-to-delete.txt',
      directory: '/',
    });
    assert.equal(fileDelete.status, 200);
    assert.match(fileDelete.data.message, /Deleted file/);
    await assert.rejects(fs.access(path.join(tempDir, 'file-to-delete.txt')));
  } finally {
    await closeServer(server);
    await removeTempDir(tempDir);
  }
});

test('upload check rename suggestions match Python suffix behavior', async () => {
  const tempDir = await createTempDir();
  const { server, baseUrl } = await startServer(tempDir, { defaultChunkSize: 4 });

  try {
    await fs.writeFile(path.join(tempDir, 'movie.mp4'), 'x', 'utf8');
    let check = await postJson(baseUrl, '/.upload/check', {
      filename: 'movie.mp4',
      file_size: 1,
      directory: '/',
    });
    assert.equal(check.status, 200);
    assert.equal(check.data.rename_suggestion, 'movie (1).mp4');

    await fs.writeFile(path.join(tempDir, 'movie (2).mp4'), 'x', 'utf8');
    check = await postJson(baseUrl, '/.upload/check', {
      filename: 'movie.mp4',
      file_size: 1,
      directory: '/',
    });
    assert.equal(check.status, 200);
    assert.equal(check.data.rename_suggestion, 'movie (3).mp4');

    await fs.rm(path.join(tempDir, 'movie.mp4'));
    await fs.writeFile(path.join(tempDir, 'movie (1).mp4'), 'x', 'utf8');
    await fs.writeFile(path.join(tempDir, 'movie (3).mp4.upload'), 'meta', 'utf8');
    check = await postJson(baseUrl, '/.upload/check', {
      filename: 'movie (1).mp4',
      file_size: 1,
      directory: '/',
    });
    assert.equal(check.status, 200);
    assert.equal(check.data.rename_suggestion, 'movie (4).mp4');
  } finally {
    await closeServer(server);
    await removeTempDir(tempDir);
  }
});

test('reverse proxy public base path is stripped before routing', async () => {
  const tempDir = await createTempDir();
  const { server, baseUrl } = await startServer(tempDir, {
    defaultChunkSize: 4,
    publicBasePath: '/files',
  });

  try {
    await fs.writeFile(path.join(tempDir, 'a.bin'), 'abcdef', 'utf8');
    await fs.mkdir(path.join(tempDir, 'folder'));

    const rootResp = await fetch(`${baseUrl}/files/`);
    const rootBody = await rootResp.text();
    assert.equal(rootResp.status, 200);
    assert.ok(rootBody.includes('File Browser'));

    const listResp = await fetch(`${baseUrl}/files/.api/list?directory=/`);
    const listPayload = await listResp.json();
    assert.equal(listResp.status, 200);
    assert.ok(listPayload.entries.some((item) => item.name === 'a.bin'));

    const fileResp = await fetch(`${baseUrl}/files/a.bin`);
    assert.equal(fileResp.status, 200);
    assert.equal(await fileResp.text(), 'abcdef');

    const baseWithoutSlashResp = await fetch(`${baseUrl}/files`, { redirect: 'manual' });
    assert.equal(baseWithoutSlashResp.status, 301);
    assert.equal(baseWithoutSlashResp.headers.get('location'), 'files/');

    const dirResp = await fetch(`${baseUrl}/files/folder`, { redirect: 'manual' });
    assert.equal(dirResp.status, 301);
    assert.equal(dirResp.headers.get('location'), 'folder/');

    const outsideResp = await fetch(`${baseUrl}/other/.api/list?directory=/`);
    assert.equal(outsideResp.status, 404);
  } finally {
    await closeServer(server);
    await removeTempDir(tempDir);
  }
});

test('public base path normalization matches Python implementation', () => {
  assert.equal(normalizeUrlBasePath(''), '');
  assert.equal(normalizeUrlBasePath('/'), '');
  assert.equal(normalizeUrlBasePath('files/'), '/files');
  assert.equal(normalizeUrlBasePath('/files/'), '/files');
  assert.equal(normalizeUrlBasePath('https://example.test/files/'), '/files');
  assert.equal(normalizeUrlBasePath('//example.test/files/'), '/files');
  assert.equal(normalizeUrlBasePath('/files/?x=1#top'), '/files');
  assert.equal(normalizePublicBasePath('/files/nested/'), '/files/nested');
  assert.throws(() => normalizePublicBasePath('/files/../admin'), /public base path/);
});

test('urlBasePath compatibility alias configures public base path', async () => {
  const tempDir = await createTempDir();
  const server = createWebFSServer({
    basePath: tempDir,
    urlBasePath: 'https://example.test/files/',
    defaultChunkSize: 4,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    assert.equal(server.webFssState.publicBasePath, '/files');
    assert.equal(server.webFssState.urlBasePath, '/files');

    await fs.writeFile(path.join(tempDir, 'hello.txt'), 'hello', 'utf8');
    const resp = await fetch(`${baseUrl}/files/hello.txt`);
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), 'hello');
  } finally {
    await closeServer(server);
    await removeTempDir(tempDir);
  }
});

test('snake_case server options match Python configuration names', async () => {
  const tempDir = await createTempDir();
  const server = createWebFSServer({
    base_path: tempDir,
    public_base_path: '//example.test/files/',
    default_chunk_size: 4,
    enable_upload: true,
    show_hidden: true,
    serve_index_html: false,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    assert.equal(server.webFssState.basePath, path.resolve(tempDir));
    assert.equal(server.webFssState.publicBasePath, '/files');
    assert.equal(server.webFssState.defaultChunkSize, 64 * 1024);
    assert.equal(server.webFssState.enableUpload, true);
    assert.equal(server.webFssState.showHidden, true);
    assert.equal(server.webFssState.serveIndexHtml, false);

    await fs.writeFile(path.join(tempDir, '.env'), 'A=B', 'utf8');
    const resp = await fetch(`${baseUrl}/files/.api/list?directory=/`);
    const payload = await resp.json();
    assert.equal(resp.status, 200);
    assert.ok(payload.entries.some((item) => item.name === '.env'));
  } finally {
    await closeServer(server);
    await removeTempDir(tempDir);
  }
});

test('directory request can serve index.html when enabled', async () => {
  const tempDir = await createTempDir();
  const content = '<html><body>home</body></html>';
  await fs.writeFile(path.join(tempDir, 'index.html'), content, 'utf8');

  const { server: serverA, baseUrl: baseUrlA } = await startServer(tempDir, {
    defaultChunkSize: 4,
    serveIndexHtml: false,
  });

  try {
    const resp = await fetch(`${baseUrlA}/`);
    const body = await resp.text();
    assert.equal(resp.status, 200);
    assert.ok(body.includes('File Browser'));
    assert.ok(body.includes('/.api/list'));
    assert.ok(body.includes('id="open-mode-preview"'));
    assert.ok(body.includes('id="open-mode-download"'));
  } finally {
    await closeServer(serverA);
  }

  const { server: serverB, baseUrl: baseUrlB } = await startServer(tempDir, {
    defaultChunkSize: 4,
    serveIndexHtml: true,
  });

  try {
    const resp = await fetch(`${baseUrlB}/`);
    const body = await resp.text();
    assert.equal(resp.status, 200);
    assert.equal(body, content);
  } finally {
    await closeServer(serverB);
    await removeTempDir(tempDir);
  }
});

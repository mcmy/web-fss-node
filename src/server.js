'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { lookup: mimeLookup } = require('mime-types');

const { renderDirectoryPage, renderUploadPanel } = require('./html-pages');
const {
  addRange,
  countCoveredBytes,
  isUploadComplete,
  normalizeRanges,
  parseSingleRangeHeader,
  rangeIsCovered,
} = require('./ranges');
const { buildStartupUrls } = require('./startup-urls');

const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_JSON_BODY = 1024 * 1024;
const READ_BUFFER_SIZE = 64 * 1024;
const LIST_API_PATHS = new Set(['/.api/list', '/.api/list/']);

function normalizePublicBasePath(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === '/') {
    return '';
  }

  let publicPath = raw;
  const schemeUrlMatch = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/.exec(raw);
  if (schemeUrlMatch) {
    publicPath = raw.slice(schemeUrlMatch[0].length) || '/';
  } else if (raw.startsWith('//')) {
    const authorityEnd = raw.indexOf('/', 2);
    publicPath = authorityEnd >= 0 ? raw.slice(authorityEnd) : '/';
  }
  const queryIndex = publicPath.indexOf('?');
  if (queryIndex >= 0) {
    publicPath = publicPath.slice(0, queryIndex);
  }
  const hashIndex = publicPath.indexOf('#');
  if (hashIndex >= 0) {
    publicPath = publicPath.slice(0, hashIndex);
  }

  if (!publicPath || publicPath === '/') {
    return '';
  }

  const withLeadingSlash = publicPath.startsWith('/') ? publicPath : `/${publicPath}`;
  const parts = withLeadingSlash.split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) {
    throw new Error('public base path cannot contain . or .. segments');
  }

  return `/${parts.join('/')}`;
}

function stripPublicBasePath(state, pathname) {
  const input = pathname || '/';
  const publicBasePath = state.publicBasePath;
  if (!publicBasePath) {
    return {
      matched: true,
      pathname: input,
      needsSlashRedirect: false,
    };
  }

  if (input === publicBasePath) {
    return {
      matched: true,
      pathname: '/',
      needsSlashRedirect: true,
    };
  }

  if (input.startsWith(`${publicBasePath}/`)) {
    return {
      matched: true,
      pathname: input.slice(publicBasePath.length) || '/',
      needsSlashRedirect: false,
    };
  }

  return {
    matched: false,
    pathname: input,
    needsSlashRedirect: false,
  };
}

function relativeDirectoryRedirect(pathname, search) {
  const segments = String(pathname || '/').split('/').filter(Boolean);
  const lastSegment = segments[segments.length - 1] || '.';
  let redirectTarget = `${lastSegment}/`;
  if (search) {
    redirectTarget += search;
  }
  return redirectTarget;
}

class AsyncMutex {
  constructor() {
    this.locked = false;
    this.waiters = [];
  }

  acquire() {
    return new Promise((resolve) => {
      if (!this.locked) {
        this.locked = true;
        resolve(this.release.bind(this));
        return;
      }
      this.waiters.push(resolve);
    });
  }

  release() {
    const next = this.waiters.shift();
    if (next) {
      next(this.release.bind(this));
      return;
    }
    this.locked = false;
  }
}

class UploadLockManager {
  constructor() {
    this.locks = new Map();
  }

  getLock(filePath) {
    const key = String(filePath);
    let lock = this.locks.get(key);
    if (!lock) {
      lock = new AsyncMutex();
      this.locks.set(key, lock);
    }
    return lock;
  }
}

function utcNowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isRelativeTo(targetPath, parentPath) {
  const relative = path.relative(parentPath, targetPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function pathExists(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function firstQueryValue(urlSearchParams, key) {
  const value = urlSearchParams.get(key);
  if (value == null) {
    return null;
  }
  return value;
}

function formatExceptionMessage(prefix, error) {
  const message = String(error && error.message ? error.message : error || '')
    .trim()
    .replace(/[\r\n]+/g, ' ');
  if (!message) {
    return `${prefix}: Error`;
  }
  return `${prefix}: ${message}`;
}

function parseDownloadQuery(search) {
  if (!search) {
    return false;
  }

  const params = new URLSearchParams(search);
  if (!params.has('download')) {
    return false;
  }

  const value = String(params.get('download') || '').trim().toLowerCase();
  return value === '' || value === '1' || value === 'true' || value === 'yes';
}

function buildAttachmentDisposition(filePath) {
  const fileName = path.basename(filePath) || 'download';
  const fallbackName = fileName
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_');
  const encodedName = encodeURIComponent(fileName)
    .replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/\*/g, '%2A');

  return `attachment; filename="${fallbackName || 'download'}"; filename*=UTF-8''${encodedName}`;
}

function humanSize(size) {
  if (size < 1024) {
    return `${size} B`;
  }

  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = Number(size);
  for (const unit of units) {
    value /= 1024;
    if (value < 1024) {
      return `${value.toFixed(1)} ${unit}`;
    }
  }

  return `${(value / 1024).toFixed(1)} PB`;
}

function validUploadFilename(filename) {
  if (!filename) {
    return false;
  }
  if (filename === '.' || filename === '..') {
    return false;
  }
  if (filename.includes('/') || filename.includes('\\')) {
    return false;
  }
  if (filename.endsWith('.upload')) {
    return false;
  }
  return true;
}

function sendJson(res, payload, statusCode) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function sendPlainError(res, statusCode, message) {
  const reason = message || http.STATUS_CODES[statusCode] || 'Error';
  const body = Buffer.from(`${statusCode} ${reason}\n`, 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function sendFriendlyHtmlError(res, statusCode, title, message) {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const content =
    '<!DOCTYPE html>' +
    "<html><head><meta charset='utf-8' /><meta name='viewport' content='width=device-width, initial-scale=1' />" +
    `<title>${safeTitle}</title>` +
    '<style>' +
    "body{margin:0;font-family:'Segoe UI','Helvetica Neue','Noto Sans',sans-serif;background:#f5f8fc;color:#1e2a3d;}" +
    '.wrap{max-width:760px;margin:48px auto;padding:0 14px;}' +
    '.card{background:#fff;border:1px solid #d8e1ed;border-radius:14px;padding:18px 20px;box-shadow:0 10px 25px rgba(25,46,80,.08);}' +
    'h1{margin:0 0 10px;font-size:22px;}p{margin:0;color:#52657d;line-height:1.5;word-break:break-word;}' +
    '</style></head><body><div class="wrap"><div class="card">' +
    `<h1>${safeTitle}</h1><p>${safeMessage}</p>` +
    '</div></div></body></html>';

  const body = Buffer.from(content, 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function readExactBody(req, expectedLength) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    let done = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };

    const onData = (chunk) => {
      if (done) {
        return;
      }
      received += chunk.length;
      if (received > expectedLength) {
        done = true;
        cleanup();
        reject(new Error('request body exceeds content-length'));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (done) {
        return;
      }
      done = true;
      cleanup();
      const body = Buffer.concat(chunks);
      if (body.length !== expectedLength) {
        reject(new Error('incomplete request body'));
        return;
      }
      resolve(body);
    };

    const onError = (error) => {
      if (done) {
        return;
      }
      done = true;
      cleanup();
      reject(error);
    };

    const onAborted = () => {
      onError(new Error('request aborted'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

async function readJsonBody(req, res) {
  const lengthHeader = req.headers['content-length'];
  if (lengthHeader == null) {
    sendJson(res, { message: 'missing Content-Length' }, 400);
    return null;
  }

  const length = Number.parseInt(lengthHeader, 10);
  if (!Number.isFinite(length)) {
    sendJson(res, { message: 'invalid Content-Length' }, 400);
    return null;
  }

  if (length < 0 || length > MAX_JSON_BODY) {
    sendJson(res, { message: 'request body too large' }, 413);
    return null;
  }

  let raw;
  try {
    raw = await readExactBody(req, length);
  } catch {
    sendJson(res, { message: 'incomplete request body' }, 400);
    return null;
  }

  let data;
  try {
    data = JSON.parse(raw.toString('utf8'));
  } catch {
    sendJson(res, { message: 'invalid json payload' }, 400);
    return null;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    sendJson(res, { message: 'json payload must be an object' }, 400);
    return null;
  }

  return data;
}

function splitFilenameSuffix(filename) {
  const dotIndex = filename.lastIndexOf('.');
  if (dotIndex <= 0) {
    return [filename, ''];
  }
  return [filename.slice(0, dotIndex), filename.slice(dotIndex)];
}

function splitRenameIndex(stem) {
  const matched = /^(.*) \((\d+)\)$/.exec(stem);
  if (!matched) {
    return [stem, 1];
  }
  return [matched[1], Number.parseInt(matched[2], 10) + 1];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function nextRenamedFilename(targetDir, filename) {
  const [stem, ext] = splitFilenameSuffix(filename);
  const [baseName, initialNextIndex] = splitRenameIndex(stem);
  let maxIndex = Math.max(0, initialNextIndex - 1);

  const pattern = new RegExp(`^${escapeRegExp(baseName)} \\((\\d+)\\)${escapeRegExp(ext)}$`);

  let entries = [];
  try {
    entries = await fsp.readdir(targetDir);
  } catch {
    entries = [];
  }

  for (const entryName of entries) {
    const logicalName = entryName.endsWith('.upload') ? entryName.slice(0, -7) : entryName;
    const matched = pattern.exec(logicalName);
    if (!matched) {
      continue;
    }
    const index = Number.parseInt(matched[1], 10);
    if (index > maxIndex) {
      maxIndex = index;
    }
  }

  let nextIndex = maxIndex + 1;
  for (let i = 0; i < 100000; i += 1) {
    const candidate = `${baseName} (${nextIndex})${ext}`;
    const candidatePath = path.join(targetDir, candidate);
    const candidateMeta = `${candidatePath}.upload`;
    // eslint-disable-next-line no-await-in-loop
    const candidateExists = await pathExists(candidatePath);
    // eslint-disable-next-line no-await-in-loop
    const metaExists = await pathExists(candidateMeta);
    if (!candidateExists && !metaExists) {
      return candidate;
    }
    nextIndex += 1;
  }

  throw new Error('unable to generate renamed filename');
}

function formatLocalDate(dateValue) {
  const d = new Date(dateValue);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hours = String(d.getHours()).padStart(2, '0');
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const seconds = String(d.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

async function assertPathWithinBase(state, candidatePath) {
  const baseRealPath = state.baseRealPath;

  let realCandidate;
  try {
    realCandidate = await fsp.realpath(candidatePath);
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      throw error;
    }
    realCandidate = null;
  }

  if (realCandidate) {
    if (!isRelativeTo(realCandidate, baseRealPath)) {
      throw new Error('path escapes root');
    }
    return;
  }

  let realParent;
  try {
    realParent = await fsp.realpath(path.dirname(candidatePath));
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      throw error;
    }
    realParent = path.resolve(path.dirname(candidatePath));
  }

  if (!isRelativeTo(realParent, baseRealPath)) {
    throw new Error('path escapes root');
  }
}

async function resolveUrlPath(state, requestPath) {
  let cleaned;
  try {
    cleaned = decodeURIComponent(requestPath || '/');
  } catch {
    throw new Error('invalid path encoding');
  }

  const normalized = path.posix.normalize(cleaned);
  const parts = normalized.split('/').filter((part) => part && part !== '.' && part !== '..');

  const candidate = path.resolve(state.basePath, ...parts);
  if (!isRelativeTo(candidate, state.basePath)) {
    throw new Error('path escapes root');
  }
  await assertPathWithinBase(state, candidate);
  return candidate;
}

async function resolveUploadDirectory(state, directory) {
  let input = String(directory || '/').trim() || '/';
  if (!input.startsWith('/')) {
    input = `/${input}`;
  }

  const resolved = await resolveUrlPath(state, input);

  let statInfo;
  try {
    statInfo = await fsp.stat(resolved);
  } catch {
    throw new Error('invalid directory');
  }

  if (!statInfo.isDirectory()) {
    throw new Error('invalid directory');
  }

  return resolved;
}

async function requestPathForLocalDir(state, localDir) {
  const absolutePath = path.resolve(localDir);
  await assertPathWithinBase(state, absolutePath);

  const relative = path.relative(state.basePath, absolutePath);
  if (!relative || relative === '') {
    return '/';
  }

  const parts = relative.split(path.sep).filter(Boolean).map((part) => encodeURIComponent(part));
  return `/${parts.join('/')}/`;
}

async function readMeta(metaPath) {
  try {
    const raw = await fsp.readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writeMeta(metaPath, payload) {
  const tempPath = `${metaPath}.tmp`;
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  await fsp.writeFile(tempPath, body, 'utf8');
  await fsp.rename(tempPath, metaPath);
}

async function removeMetaFile(metaPath) {
  try {
    await fsp.unlink(metaPath);
  } catch (error) {
    if (!error || (error.code !== 'ENOENT' && error.code !== 'EPERM')) {
      // Ignore all cleanup errors to preserve Python server behavior.
    }
  }
}

async function buildUploadStatus(state, targetDir, filename, fileSize) {
  const targetFile = path.join(targetDir, filename);
  const metaFile = `${targetFile}.upload`;

  const exists = await pathExists(targetFile);
  const metaExists = await pathExists(metaFile);

  const info = {
    exists,
    meta_exists: metaExists,
    can_resume: false,
    bytes_received: 0,
    uploaded_ranges: [],
    message: '',
    rename_suggestion: '',
  };

  if (!exists && !metaExists) {
    return info;
  }

  info.rename_suggestion = await nextRenamedFilename(targetDir, filename);

  if (exists && !metaExists) {
    info.message = 'same name file exists but no .upload metadata; resume unavailable';
    return info;
  }

  const meta = await readMeta(metaFile);
  if (!meta) {
    info.message = 'invalid .upload metadata; resume unavailable';
    return info;
  }

  if (Number.parseInt(meta.file_size, 10) !== fileSize) {
    info.message = 'file_size mismatch with .upload metadata; resume unavailable';
    return info;
  }

  if (!exists) {
    info.message = 'data file missing but .upload exists; resume unavailable';
    return info;
  }

  let onDisk;
  try {
    onDisk = (await fsp.stat(targetFile)).size;
  } catch {
    info.message = 'existing file size mismatch; possible external modification; resume unavailable';
    return info;
  }

  if (onDisk !== fileSize) {
    info.message = 'existing file size mismatch; possible external modification; resume unavailable';
    return info;
  }

  const ranges = normalizeRanges(meta.uploaded_ranges, fileSize);
  const bytesReceived = countCoveredBytes(ranges);

  info.uploaded_ranges = ranges;
  info.bytes_received = bytesReceived;

  if (isUploadComplete(ranges, fileSize)) {
    info.message = 'same file appears fully uploaded already; use overwrite to re-upload';
    return info;
  }

  info.can_resume = true;
  return info;
}

async function buildDirectoryEntries(state, localDir, requestPath) {
  const names = await fsp.readdir(localDir);
  names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

  const out = [];

  if (requestPath !== '/') {
    out.push({
      name: '..',
      display_name: '../ (Parent Directory)',
      href: '../',
      size: '-',
      modified: '-',
      is_parent: true,
      can_delete: false,
    });
  }

  for (const name of names) {
    if (!state.showHidden && name.startsWith('.')) {
      continue;
    }

    const entryPath = path.join(localDir, name);

    let statInfo = null;
    let mtime = '-';
    let isDir = false;
    let isFile = false;
    let isSymlink = false;

    try {
      const lstatInfo = await fsp.lstat(entryPath);
      isSymlink = lstatInfo.isSymbolicLink();
      try {
        statInfo = await fsp.stat(entryPath);
      } catch {
        statInfo = lstatInfo;
      }

      mtime = formatLocalDate(statInfo.mtime);
      isDir = statInfo.isDirectory();
      isFile = statInfo.isFile();
    } catch {
      statInfo = null;
    }

    let displayName = name;
    let href = encodeURIComponent(name);
    let sizeText = '-';

    if (isDir) {
      displayName += '/';
      href += '/';
    } else {
      if (isSymlink) {
        displayName += '@';
      }
      href += '?download=1';
    }

    if (statInfo && isFile) {
      sizeText = humanSize(statInfo.size);
    }

    out.push({
      name,
      display_name: displayName,
      href,
      size: sizeText,
      modified: mtime,
      is_parent: false,
      can_delete: state.enableUpload,
    });
  }

  return out;
}

async function sendDirectoryListing(state, req, res, localDir, requestPath, headOnly) {
  try {
    const iterator = await fsp.opendir(localDir);
    await iterator.close();
  } catch {
    sendPlainError(res, 404, 'No permission to list directory');
    return;
  }

  const uploadPanel = state.enableUpload
    ? renderUploadPanel({ requestPath, chunkSize: state.defaultChunkSize })
    : '';

  const page = renderDirectoryPage({
    title: 'File Browser',
    requestPath,
    uploadPanel,
  });

  const payload = Buffer.from(page, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(payload.length),
  });

  if (headOnly) {
    res.end();
    return;
  }

  res.end(payload);
}

async function sendFile(req, res, filePath, headOnly, options = {}) {
  const statInfo = await fsp.stat(filePath);
  const fileSize = statInfo.size;

  let rangeStart = 0;
  let rangeEnd = fileSize;
  let statusCode = 200;

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    try {
      [rangeStart, rangeEnd] = parseSingleRangeHeader(String(rangeHeader), fileSize);
      statusCode = 206;
    } catch {
      res.writeHead(416, {
        'Content-Range': `bytes */${fileSize}`,
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }
  }

  const contentLength = rangeEnd - rangeStart;
  const contentType = mimeLookup(filePath) || 'application/octet-stream';

  const headers = {
    'Content-Type': contentType,
    'Content-Length': String(contentLength),
    'Accept-Ranges': 'bytes',
    'Last-Modified': statInfo.mtime.toUTCString(),
  };

  if (options.forceDownload) {
    headers['Content-Disposition'] = buildAttachmentDisposition(filePath);
  }

  if (statusCode === 206) {
    headers['Content-Range'] = `bytes ${rangeStart}-${rangeEnd - 1}/${fileSize}`;
  }

  res.writeHead(statusCode, headers);

  if (headOnly) {
    res.end();
    return;
  }

  if (contentLength === 0) {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath, {
    start: rangeStart,
    end: Math.max(rangeStart, rangeEnd - 1),
    highWaterMark: READ_BUFFER_SIZE,
  });

  stream.on('error', () => {
    if (!res.headersSent) {
      sendPlainError(res, 500, 'Read file failed');
      return;
    }
    res.destroy();
  });

  stream.pipe(res);
}

async function servePath(state, req, res, headOnly, pathname, search) {
  const forceDownload = parseDownloadQuery(search);

  let localPath;
  try {
    localPath = await resolveUrlPath(state, pathname || '/');
  } catch {
    sendPlainError(res, 403, 'Forbidden path');
    return;
  }

  let statInfo;
  try {
    statInfo = await fsp.stat(localPath);
  } catch {
    sendPlainError(res, 404, 'File not found');
    return;
  }

  if (statInfo.isDirectory()) {
    if (!pathname.endsWith('/')) {
      res.writeHead(301, { Location: relativeDirectoryRedirect(pathname, search) });
      res.end();
      return;
    }

    if (state.serveIndexHtml) {
      for (const indexName of ['index.html', 'index.htm']) {
        const indexPath = path.join(localPath, indexName);
        // eslint-disable-next-line no-await-in-loop
        if (await pathExists(indexPath)) {
          // eslint-disable-next-line no-await-in-loop
          const indexStat = await fsp.stat(indexPath);
          if (indexStat.isFile()) {
            // eslint-disable-next-line no-await-in-loop
            await sendFile(req, res, indexPath, headOnly, { forceDownload });
            return;
          }
        }
      }
    }

    await sendDirectoryListing(state, req, res, localPath, pathname, headOnly);
    return;
  }

  if (!statInfo.isFile()) {
    sendPlainError(res, 404, 'File not found');
    return;
  }

  await sendFile(req, res, localPath, headOnly, { forceDownload });
}

async function handleListEntries(state, res, searchParams) {
  let directory = firstQueryValue(searchParams, 'directory');
  if (directory == null) {
    directory = firstQueryValue(searchParams, 'path');
  }
  if (directory == null) {
    directory = '/';
  }

  let targetDir;
  try {
    targetDir = await resolveUploadDirectory(state, directory);
  } catch {
    sendJson(res, { message: 'invalid directory' }, 400);
    return;
  }

  let requestPath;
  try {
    requestPath = await requestPathForLocalDir(state, targetDir);
  } catch {
    sendJson(res, { message: 'invalid directory' }, 400);
    return;
  }

  let entries;
  try {
    entries = await buildDirectoryEntries(state, targetDir, requestPath);
  } catch {
    sendJson(res, { message: 'No permission to list directory' }, 404);
    return;
  }

  sendJson(
    res,
    {
      path: requestPath,
      item_count: entries.length,
      entries,
    },
    200,
  );
}

async function handleUploadStatus(state, res, searchParams) {
  const filename = firstQueryValue(searchParams, 'filename');
  const fileSizeText = firstQueryValue(searchParams, 'file_size');
  const directory = firstQueryValue(searchParams, 'directory') || '/';

  const fileSize = Number.parseInt(fileSizeText, 10);
  if (!Number.isFinite(fileSize)) {
    sendJson(res, { message: 'invalid file_size' }, 400);
    return;
  }

  if (!validUploadFilename(filename)) {
    sendJson(res, { message: 'invalid filename' }, 400);
    return;
  }

  let targetDir;
  try {
    targetDir = await resolveUploadDirectory(state, directory);
  } catch {
    sendJson(res, { message: 'invalid directory' }, 400);
    return;
  }

  const info = await buildUploadStatus(state, targetDir, filename, fileSize);
  sendJson(res, info, 200);
}

async function handleUploadCheck(state, req, res) {
  const payload = await readJsonBody(req, res);
  if (payload == null) {
    return;
  }

  const filename = String(payload.filename || '');
  const directory = String(payload.directory || '/');
  const fileSize = Number.parseInt(payload.file_size, 10);

  if (!Number.isFinite(fileSize)) {
    sendJson(res, { message: 'invalid file_size' }, 400);
    return;
  }

  if (fileSize < 0) {
    sendJson(res, { message: 'file_size cannot be negative' }, 400);
    return;
  }

  if (!validUploadFilename(filename)) {
    sendJson(res, { message: 'invalid filename' }, 400);
    return;
  }

  let targetDir;
  try {
    targetDir = await resolveUploadDirectory(state, directory);
  } catch {
    sendJson(res, { message: 'invalid directory' }, 400);
    return;
  }

  const info = await buildUploadStatus(state, targetDir, filename, fileSize);
  sendJson(res, info, 200);
}

async function handleUploadInit(state, req, res) {
  const payload = await readJsonBody(req, res);
  if (payload == null) {
    return;
  }

  const filename = String(payload.filename || '');
  const directory = String(payload.directory || '/');
  const mode = String(payload.mode || 'overwrite').toLowerCase();

  const fileSize = Number.parseInt(payload.file_size, 10);
  if (!Number.isFinite(fileSize)) {
    sendJson(res, { message: 'invalid file_size' }, 400);
    return;
  }

  let chunkSize = Number.parseInt(payload.chunk_size, 10);
  if (!Number.isFinite(chunkSize)) {
    chunkSize = state.defaultChunkSize;
  }
  if (chunkSize < 64 * 1024) {
    chunkSize = 64 * 1024;
  }

  if (fileSize < 0) {
    sendJson(res, { message: 'file_size cannot be negative' }, 400);
    return;
  }

  if (mode !== 'overwrite' && mode !== 'resume') {
    sendJson(res, { message: 'mode must be overwrite or resume' }, 400);
    return;
  }

  if (!validUploadFilename(filename)) {
    sendJson(res, { message: 'invalid filename' }, 400);
    return;
  }

  let targetDir;
  try {
    targetDir = await resolveUploadDirectory(state, directory);
  } catch {
    sendJson(res, { message: 'invalid directory' }, 400);
    return;
  }

  const targetFile = path.join(targetDir, filename);
  const metaFile = `${targetFile}.upload`;

  const lock = state.uploadLocks.getLock(targetFile);
  const release = await lock.acquire();

  let meta;
  try {
    if (mode === 'overwrite') {
      const fileHandle = await fsp.open(targetFile, 'w');
      try {
        await fileHandle.truncate(fileSize);
      } finally {
        await fileHandle.close();
      }

      meta = {
        version: 1,
        filename,
        file_size: fileSize,
        chunk_size: chunkSize,
        uploaded_ranges: [],
        bytes_received: 0,
        completed: fileSize === 0,
        created_at: utcNowIso(),
        updated_at: utcNowIso(),
      };
      await writeMeta(metaFile, meta);
      if (meta.completed) {
        await removeMetaFile(metaFile);
      }
    } else {
      const hasTargetFile = await pathExists(targetFile);
      const hasMetaFile = await pathExists(metaFile);
      if (!hasTargetFile || !hasMetaFile) {
        sendJson(
          res,
          {
            message: 'cannot resume: data file or .upload metadata is missing; choose overwrite',
          },
          409,
        );
        return;
      }

      meta = await readMeta(metaFile);
      if (!meta) {
        sendJson(res, { message: 'cannot resume: invalid .upload metadata' }, 409);
        return;
      }

      if (Number.parseInt(meta.file_size, 10) !== fileSize) {
        sendJson(
          res,
          {
            message: 'cannot resume: file_size mismatch (possible file changed), choose overwrite',
          },
          409,
        );
        return;
      }

      const onDisk = (await fsp.stat(targetFile)).size;
      if (onDisk !== fileSize) {
        sendJson(
          res,
          {
            message: 'cannot resume: existing file size mismatch (possible file changed), choose overwrite',
          },
          409,
        );
        return;
      }

      const ranges = normalizeRanges(meta.uploaded_ranges, fileSize);
      const bytesReceived = countCoveredBytes(ranges);
      meta.uploaded_ranges = ranges;
      meta.bytes_received = bytesReceived;
      meta.completed = isUploadComplete(ranges, fileSize);
      meta.updated_at = utcNowIso();
      await writeMeta(metaFile, meta);
      if (meta.completed) {
        await removeMetaFile(metaFile);
      }
    }
  } finally {
    release();
  }

  const outRanges = normalizeRanges(meta.uploaded_ranges, fileSize);
  const outBytes = countCoveredBytes(outRanges);

  sendJson(
    res,
    {
      message: 'upload initialized',
      mode,
      uploaded_ranges: outRanges,
      bytes_received: outBytes,
      completed: isUploadComplete(outRanges, fileSize),
    },
    200,
  );
}

async function handleUploadChunk(state, req, res, searchParams) {
  const filename = firstQueryValue(searchParams, 'filename');
  const directory = firstQueryValue(searchParams, 'directory') || '/';
  const startText = firstQueryValue(searchParams, 'start');
  const endText = firstQueryValue(searchParams, 'end');
  const fileSizeText = firstQueryValue(searchParams, 'file_size');

  if (!validUploadFilename(filename)) {
    sendJson(res, { message: 'invalid filename' }, 400);
    return;
  }

  const start = Number.parseInt(startText, 10);
  const end = Number.parseInt(endText, 10);
  const fileSize = Number.parseInt(fileSizeText, 10);

  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(fileSize)) {
    sendJson(res, { message: 'invalid chunk params' }, 400);
    return;
  }

  if (fileSize < 0 || start < 0 || end < 0 || end < start || end > fileSize) {
    sendJson(res, { message: 'invalid chunk bounds' }, 400);
    return;
  }

  const lengthHeader = req.headers['content-length'];
  if (lengthHeader == null) {
    sendJson(res, { message: 'missing Content-Length' }, 400);
    return;
  }

  const bodySize = Number.parseInt(lengthHeader, 10);
  if (!Number.isFinite(bodySize)) {
    sendJson(res, { message: 'invalid Content-Length' }, 400);
    return;
  }
  if (bodySize < 0) {
    sendJson(res, { message: 'invalid chunk size' }, 400);
    return;
  }

  let body;
  try {
    body = await readExactBody(req, bodySize);
  } catch {
    sendJson(res, { message: 'incomplete request body' }, 400);
    return;
  }

  const expectedSize = end - start;
  if (expectedSize !== bodySize) {
    sendJson(
      res,
      { message: `chunk size mismatch: expected ${expectedSize} got ${bodySize}` },
      400,
    );
    return;
  }

  let targetDir;
  try {
    targetDir = await resolveUploadDirectory(state, directory);
  } catch {
    sendJson(res, { message: 'invalid directory' }, 400);
    return;
  }

  const targetFile = path.join(targetDir, filename);
  const metaFile = `${targetFile}.upload`;

  const lock = state.uploadLocks.getLock(targetFile);
  const release = await lock.acquire();

  let ranges;
  let bytesReceived;
  let completed;

  try {
    const hasTargetFile = await pathExists(targetFile);
    const hasMetaFile = await pathExists(metaFile);
    if (!hasTargetFile || !hasMetaFile) {
      sendJson(
        res,
        {
          message: 'upload is not initialized; call /.upload/init first',
        },
        409,
      );
      return;
    }

    const meta = await readMeta(metaFile);
    if (!meta) {
      sendJson(res, { message: 'invalid .upload metadata' }, 409);
      return;
    }

    if (Number.parseInt(meta.file_size, 10) !== fileSize) {
      sendJson(
        res,
        {
          message: 'file_size mismatch with .upload metadata; choose overwrite',
        },
        409,
      );
      return;
    }

    const onDisk = (await fsp.stat(targetFile)).size;
    if (onDisk !== fileSize) {
      sendJson(
        res,
        {
          message: 'existing file size mismatch (possible external modification); choose overwrite',
        },
        409,
      );
      return;
    }

    ranges = normalizeRanges(meta.uploaded_ranges, fileSize);

    if (!rangeIsCovered(ranges, start, end)) {
      const fileHandle = await fsp.open(targetFile, 'r+');
      try {
        await fileHandle.write(body, 0, body.length, start);
      } finally {
        await fileHandle.close();
      }
      ranges = addRange(ranges, start, end, fileSize);
    }

    bytesReceived = countCoveredBytes(ranges);
    completed = isUploadComplete(ranges, fileSize);

    meta.uploaded_ranges = ranges;
    meta.bytes_received = bytesReceived;
    meta.completed = completed;
    meta.updated_at = utcNowIso();
    await writeMeta(metaFile, meta);

    if (completed) {
      await removeMetaFile(metaFile);
    }
  } finally {
    release();
  }

  sendJson(
    res,
    {
      message: 'chunk stored',
      uploaded_ranges: ranges,
      bytes_received: bytesReceived,
      completed,
    },
    200,
  );
}

async function handleDeleteEntry(state, req, res) {
  const payload = await readJsonBody(req, res);
  if (payload == null) {
    return;
  }

  const filename = String(payload.filename || '');
  const directory = String(payload.directory || '/');

  if (!validUploadFilename(filename)) {
    sendJson(res, { message: 'Invalid filename.' }, 400);
    return;
  }

  let targetDir;
  try {
    targetDir = await resolveUploadDirectory(state, directory);
  } catch {
    sendJson(res, { message: 'Invalid directory.' }, 400);
    return;
  }

  const targetPath = path.join(targetDir, filename);

  if (!(await pathExists(targetPath))) {
    sendJson(res, { message: 'Target does not exist.' }, 404);
    return;
  }

  const lock = state.uploadLocks.getLock(targetPath);
  const release = await lock.acquire();

  let deletedType;
  try {
    const statInfo = await fsp.lstat(targetPath);
    if (statInfo.isDirectory() && !statInfo.isSymbolicLink()) {
      await fsp.rm(targetPath, { recursive: true, force: false });
      deletedType = 'directory';
    } else {
      await fsp.unlink(targetPath);
      deletedType = 'file';
      await removeMetaFile(`${targetPath}.upload`);
    }
  } catch (error) {
    sendJson(res, { message: formatExceptionMessage('Delete failed', error) }, 500);
    return;
  } finally {
    release();
  }

  sendJson(
    res,
    {
      message: `Deleted ${deletedType}: ${filename}`,
      deleted_type: deletedType,
      name: filename,
    },
    200,
  );
}

async function handleGet(state, req, res, parsed) {
  const pathname = parsed.pathname || '/';
  try {
    if (LIST_API_PATHS.has(pathname)) {
      await handleListEntries(state, res, parsed.searchParams);
      return;
    }

    if (pathname.startsWith('/.upload/')) {
      if (!state.enableUpload) {
        sendJson(res, { message: 'Upload feature is disabled on this server.' }, 403);
        return;
      }

      if (pathname === '/.upload/status' || pathname === '/.upload/status/') {
        await handleUploadStatus(state, res, parsed.searchParams);
        return;
      }
      if (pathname === '/.upload/delete' || pathname === '/.upload/delete/') {
        sendJson(res, { message: 'Use POST or DELETE method for this endpoint.' }, 405);
        return;
      }

      sendJson(res, { message: 'Endpoint not found.' }, 404);
      return;
    }

    await servePath(state, req, res, false, pathname, parsed.search);
  } catch (error) {
    if (LIST_API_PATHS.has(pathname)) {
      sendJson(res, { message: formatExceptionMessage('List request failed', error) }, 500);
      return;
    }
    if (pathname.startsWith('/.upload/')) {
      sendJson(res, { message: formatExceptionMessage('Upload request failed', error) }, 500);
      return;
    }

    sendFriendlyHtmlError(
      res,
      500,
      'Request Failed',
      formatExceptionMessage('Unable to render this page', error),
    );
  }
}

async function handleHead(state, req, res, parsed) {
  try {
    await servePath(state, req, res, true, parsed.pathname || '/', parsed.search);
  } catch {
    res.writeHead(500);
    res.end();
  }
}

async function handlePost(state, req, res, parsed) {
  try {
    if (!state.enableUpload) {
      sendJson(res, { message: 'Upload feature is disabled on this server.' }, 403);
      return;
    }

    const pathname = parsed.pathname || '/';
    if (pathname === '/.upload/check' || pathname === '/.upload/check/') {
      await handleUploadCheck(state, req, res);
      return;
    }
    if (pathname === '/.upload/init' || pathname === '/.upload/init/') {
      await handleUploadInit(state, req, res);
      return;
    }
    if (pathname === '/.upload/chunk' || pathname === '/.upload/chunk/') {
      await handleUploadChunk(state, req, res, parsed.searchParams);
      return;
    }
    if (pathname === '/.upload/delete' || pathname === '/.upload/delete/') {
      await handleDeleteEntry(state, req, res);
      return;
    }

    sendJson(res, { message: 'Endpoint not found.' }, 404);
  } catch (error) {
    sendJson(res, { message: formatExceptionMessage('Upload request failed', error) }, 500);
  }
}

async function handleDelete(state, req, res, parsed) {
  try {
    if (!state.enableUpload) {
      sendJson(res, { message: 'Upload feature is disabled on this server.' }, 403);
      return;
    }

    const pathname = parsed.pathname || '/';
    if (pathname === '/.upload/delete' || pathname === '/.upload/delete/') {
      await handleDeleteEntry(state, req, res);
      return;
    }

    sendJson(res, { message: 'Endpoint not found.' }, 404);
  } catch (error) {
    sendJson(res, { message: formatExceptionMessage('Delete request failed', error) }, 500);
  }
}

function createWebFSServer(options = {}) {
  const basePath = path.resolve(String(options.basePath || options.base_path || '.'));
  const baseRealPath = fs.existsSync(basePath) ? fs.realpathSync(basePath) : basePath;
  const publicBasePath = normalizePublicBasePath(
    options.publicBasePath || options.public_base_path || options.urlBasePath || options.url_base_path,
  );
  const enableUpload = options.enableUpload !== undefined ? options.enableUpload : options.enable_upload;
  const defaultChunkSize = options.defaultChunkSize !== undefined
    ? options.defaultChunkSize
    : options.default_chunk_size;
  const showHidden = options.showHidden !== undefined ? options.showHidden : options.show_hidden;
  const serveIndexHtml = options.serveIndexHtml !== undefined
    ? options.serveIndexHtml
    : options.serve_index_html;

  const state = {
    basePath,
    baseRealPath,
    publicBasePath,
    urlBasePath: publicBasePath,
    enableUpload: enableUpload !== false,
    defaultChunkSize: Math.max(64 * 1024, Number.parseInt(defaultChunkSize, 10) || DEFAULT_CHUNK_SIZE),
    showHidden: Boolean(showHidden),
    serveIndexHtml: Boolean(serveIndexHtml),
    uploadLocks: new UploadLockManager(),
  };

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://localhost');
    const stripped = stripPublicBasePath(state, parsed.pathname || '/');
    if (!stripped.matched) {
      sendPlainError(res, 404, 'File not found');
      return;
    }
    if (stripped.needsSlashRedirect) {
      res.writeHead(301, { Location: relativeDirectoryRedirect(parsed.pathname, parsed.search) });
      res.end();
      return;
    }
    parsed.pathname = stripped.pathname;

    if (req.method === 'GET') {
      void handleGet(state, req, res, parsed);
      return;
    }
    if (req.method === 'HEAD') {
      void handleHead(state, req, res, parsed);
      return;
    }
    if (req.method === 'POST') {
      void handlePost(state, req, res, parsed);
      return;
    }
    if (req.method === 'DELETE') {
      void handleDelete(state, req, res, parsed);
      return;
    }

    sendPlainError(res, 405, 'Method not allowed');
  });

  server.webFssState = state;
  return server;
}

async function listenServer(server, bind, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };

    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, bind);
  });
}

async function serve(options = {}) {
  const bind = String(options.bind || '0.0.0.0');
  const port = Number.parseInt(options.port, 10) || 8000;
  const publicBasePath =
    options.publicBasePath || options.public_base_path || options.urlBasePath || options.url_base_path;
  const enableUpload = options.enableUpload !== undefined ? options.enableUpload : options.enable_upload;
  const chunkSize = options.chunkSize !== undefined ? options.chunkSize : options.chunk_size;
  const showHidden = options.showHidden !== undefined ? options.showHidden : options.show_hidden;
  const serveIndexHtml = options.serveIndexHtml !== undefined
    ? options.serveIndexHtml
    : options.serve_index_html;

  const server = createWebFSServer({
    basePath: options.directory || options.base_path || '.',
    publicBasePath,
    enableUpload: enableUpload !== false,
    defaultChunkSize: chunkSize,
    showHidden,
    serveIndexHtml,
  });

  await listenServer(server, bind, port);

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const root = server.webFssState.basePath;

  // Keep startup logs aligned with the Python implementation.
  // eslint-disable-next-line no-console
  console.log(`Serving HTTP on ${bind} port ${actualPort} (root: ${root})`);
  // eslint-disable-next-line no-console
  console.log('Available URLs:');
  for (const url of buildStartupUrls(bind, Number(actualPort))) {
    // eslint-disable-next-line no-console
    console.log(`  - ${url}`);
  }
  // eslint-disable-next-line no-console
  console.log('List API enabled: /.api/list');
  if (server.webFssState.publicBasePath) {
    // eslint-disable-next-line no-console
    console.log(`Public base path: ${server.webFssState.publicBasePath}`);
  }
  if (server.webFssState.showHidden) {
    // eslint-disable-next-line no-console
    console.log('Hidden files: visible');
  } else {
    // eslint-disable-next-line no-console
    console.log('Hidden files: hidden (use --show-hidden to display)');
  }
  if (server.webFssState.serveIndexHtml) {
    // eslint-disable-next-line no-console
    console.log('Directory index file: auto-serve enabled (index.html/index.htm)');
  } else {
    // eslint-disable-next-line no-console
    console.log('Directory index file: auto-serve disabled (always show file manager)');
  }
  if (server.webFssState.enableUpload) {
    // eslint-disable-next-line no-console
    console.log('Upload API enabled: /.upload/check, /.upload/init, /.upload/chunk, /.upload/delete');
  } else {
    // eslint-disable-next-line no-console
    console.log('Upload API disabled');
  }

  return server;
}

module.exports = {
  DEFAULT_CHUNK_SIZE,
  buildStartupUrls,
  createWebFSServer,
  normalizePublicBasePath,
  normalizeUrlBasePath: normalizePublicBasePath,
  serve,
};

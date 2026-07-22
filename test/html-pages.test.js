'use strict';

const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const { renderDirectoryPage, renderUploadPanel } = require('../src/html-pages');

test('rendered page scripts are valid JavaScript', () => {
  const html = renderDirectoryPage({
    title: 'File Browser',
    requestPath: '/',
    uploadPanel: renderUploadPanel({ requestPath: '/', chunkSize: 1024 }),
  });

  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map((match) => match[1]);
  assert.equal(scripts.length, 2);

  scripts.forEach((scriptSource, index) => {
    assert.doesNotThrow(() => {
      new vm.Script(scriptSource, { filename: `rendered-script-${index}.js` });
    });
  });
});

test('rendered page scripts build API URLs from current browser path', () => {
  const html = renderDirectoryPage({
    title: 'File Browser',
    requestPath: '/sub/',
    uploadPanel: renderUploadPanel({ requestPath: '/sub/', chunkSize: 1024 }),
  });

  assert.ok(html.includes('function getApiBasePath()'));
  assert.ok(html.includes("apiUrl('/.api/list?"));
  assert.ok(html.includes("apiUrl('/.upload/check')"));
  assert.ok(!html.includes("fetch('/.api/list"));
  assert.ok(!html.includes("postJson('/.upload/"));
});

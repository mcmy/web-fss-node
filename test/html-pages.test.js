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

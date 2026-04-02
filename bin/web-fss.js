#!/usr/bin/env node
'use strict';

const { main } = require('../src/cli');

main().then((exitCode) => {
  if (exitCode && exitCode !== 0) {
    process.exitCode = exitCode;
  }
}).catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});

'use strict';

const os = require('node:os');

function formatHttpUrl(host, port) {
  let cleanHost = String(host || '').trim();
  if (cleanHost.includes(':') && !cleanHost.startsWith('[')) {
    cleanHost = `[${cleanHost}]`;
  }
  return `http://${cleanHost}:${port}/`;
}

function discoverLocalIPv4Addresses() {
  const addresses = new Set(['127.0.0.1']);

  const interfaces = os.networkInterfaces();
  for (const group of Object.values(interfaces)) {
    if (!Array.isArray(group)) {
      continue;
    }

    for (const info of group) {
      if (!info || info.family !== 'IPv4' || !info.address) {
        continue;
      }
      addresses.add(info.address);
    }
  }

  const loopback = [];
  const regular = [];
  for (const ip of Array.from(addresses).sort()) {
    if (ip.startsWith('127.')) {
      loopback.push(ip);
    } else {
      regular.push(ip);
    }
  }

  return [...loopback, ...regular];
}

function buildStartupUrls(bind, port) {
  const cleanBind = String(bind || '').trim() || '0.0.0.0';
  if (cleanBind === '0.0.0.0' || cleanBind === '::' || cleanBind === '[::]') {
    return discoverLocalIPv4Addresses().map((ip) => formatHttpUrl(ip, port));
  }
  return [formatHttpUrl(cleanBind, port)];
}

module.exports = {
  buildStartupUrls,
  discoverLocalIPv4Addresses,
  formatHttpUrl,
};

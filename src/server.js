#!/usr/bin/env node

// node:sqlite emits an ExperimentalWarning on every process start. MCP clients
// treat stderr as diagnostics, but the noise confuses users, so filter just that
// warning before the module is loaded.
const originalEmit = process.emit;
process.emit = function filteredEmit(name, value, ...rest) {
  if (
    name === 'warning' &&
    value?.name === 'ExperimentalWarning' &&
    /SQLite/i.test(String(value?.message ?? ''))
  ) {
    return false;
  }
  return originalEmit.call(this, name, value, ...rest);
};

const { runStdioServer } = await import('./protocol.js');

runStdioServer();

#!/usr/bin/env node
// cli.mjs — AssetVault MCP Server 标准 stdio 启动入口（严禁向 stdout 打印非 JSON-RPC 日志）。

import { createAssetVaultMcpServer } from './AssetVaultMcpServer.js';

function parseCliRoot(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root' && typeof argv[i + 1] === 'string') {
      return argv[i + 1];
    }
    if (argv[i].startsWith('--root=')) {
      return argv[i].slice('--root='.length);
    }
  }
  return undefined;
}

const explicitRoot = parseCliRoot(process.argv.slice(2));
const server = createAssetVaultMcpServer({ vaultRoot: explicitRoot });
server.attachStdio(process.stdin, process.stdout);

process.stdin.on('end', () => {
  process.exitCode = 0;
});

process.stderr.write('[ft-asset-vault-mcp] stdio JSON-RPC 2.0 server ready\n');

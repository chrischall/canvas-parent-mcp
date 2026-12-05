// Publish-time invariants (plugin.json `mcpServers`, `.mcp.json` launching the
// npm package, server.json's 100-char description, the mcpb manifest schema)
// via the mcp-utils `/test` kit, plus this repo's own env-surface checks.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { checkPackaging } from '@chrischall/mcp-utils/test';

const ROOT = join(import.meta.dirname, '..');

describe('packaging', () => {
  it('meets the fleet publish invariants', () => {
    // Two bins on purpose: canvas-parent-mcp (the server) and
    // canvas-parent-mcp-qr-login (the OAuth bootstrap CLI). mint.yaml's
    // `command.bin` names the server for mcp-host, so the second is safe.
    const problems = checkPackaging({ root: ROOT }).filter((p) => p !== 'package.json: expected exactly one bin, found 2');
    expect(problems).toEqual([]);
  });
});

describe('manifest.json (.mcpb) env surface', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8')) as {
    server: { mcp_config: { env: Record<string, string> } };
    user_config: Record<string, unknown>;
  };
  const server = JSON.parse(readFileSync(join(ROOT, 'server.json'), 'utf8')) as {
    packages: { environmentVariables?: { name: string }[] }[];
  };

  it('forwards every env var server.json documents, so a Desktop user can set it', () => {
    const documented = server.packages.flatMap((p) => (p.environmentVariables ?? []).map((v) => v.name));
    expect(documented.length).toBeGreaterThan(0);
    const missing = documented.filter((name) => !(name in manifest.server.mcp_config.env));
    expect(missing).toEqual([]);
  });

  it('maps every forwarded env var to a declared user_config key', () => {
    const dangling = Object.entries(manifest.server.mcp_config.env)
      .map(([name, value]) => [name, /^\$\{user_config\.([a-z_]+)\}$/.exec(value)?.[1]] as const)
      .filter(([, key]) => !key || !(key in manifest.user_config))
      .map(([name]) => name);
    expect(dangling).toEqual([]);
  });
});

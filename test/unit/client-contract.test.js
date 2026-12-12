import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client.js');
const source = readFileSync(file, 'utf8');

test('client registers the expected panel tabs and playbook actions', () => {
  assert.match(source, /__ModuleLoader__\.load/);
  for (const tab of ['self', 'search', 'timeline', 'working', 'emotion', 'life', 'graph', 'playbook', 'audit', 'retention', 'health', 'evolution', 'settings']) {
    assert.match(source, new RegExp(`\\['${tab}', t\\('`), `tab ${tab}`);
  }
  assert.match(source, /api\('\/playbook\?status=candidate'\)/);
  assert.match(source, /act\('approve'/);
  assert.match(source, /api\('\/permissions'/);
  assert.match(source, /window\.confirm/);
  assert.match(source, /vectorDisabled/);
  assert.match(source, /autoFacts/);
});

test('client module id equals the package name', () => {
  // DSH's Client module loader asks for a module by the package name. A mismatch
  // makes the host load fine while the client half silently never registers, which
  // is how the panel vanished for a while (2026-12-12). Pin the contract here.
  const pkg = JSON.parse(readFileSync(path.join(path.dirname(file), 'package.json'), 'utf8'));
  const match = source.match(/id: '([^']+)'/);
  assert.ok(match, 'client.js must declare a module id');
  assert.equal(match[1], pkg.name, 'module id must equal package.json name');
});

test('client keeps keyboard and aria wiring for the panel', () => {
  assert.match(source, /role: 'tablist'/);
  assert.match(source, /aria-selected/);
  assert.match(source, /ArrowRight/);
  assert.match(source, /role: 'tabpanel'/);
});



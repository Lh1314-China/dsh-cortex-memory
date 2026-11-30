import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, migrate, closeDatabase } from '../../src/store/database.js';
import { createIdentityStore, normalizeIdentity, renderIdentity } from '../../src/self/identity.js';
import { createRelationshipStore, normalizeRelationship } from '../../src/self/relationship.js';

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-identity-'));
  const { db } = openDatabase({ dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') });
  migrate(db);
  return { dir, db };
}

test('identity starts with one active version and only one active at a time', () => {
  const { dir, db } = setup();
  try {
    const store = createIdentityStore(db);
    const first = store.ensure('global');
    assert.equal(first.status, 'active');
    assert.equal(first.version, 1);
    const proposal = store.propose('global', {
      narrative: '我是一个在学习如何成长的记忆助手。',
      values: ['诚实', '成长'],
      boundaries: ['不操纵'],
    }, { rationale: 'new experience' });
    assert.equal(proposal.status, 'proposed');
    assert.equal(store.active('global').id, first.id);
    const approved = store.approve(proposal.id, 'user');
    assert.equal(approved.status, 'active');
    assert.equal(store.active('global').id, proposal.id);
    assert.equal(store.get(first.id).status, 'superseded');
    const rolled = store.rollbackTo(first.id, 'user');
    assert.equal(rolled.status, 'active');
    assert.equal(store.active('global').id, first.id);
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ascending creates a new version and supersedes the previous one', () => {
  const { dir, db } = setup();
  try {
    const store = createIdentityStore(db);
    const first = store.ensure('global');
    const amended = store.amendActive('global', {
      ...first.content,
      narrative: `${first.content.narrative}\n\n## 2026-11-12\n今天助手有了自己的名字。`,
      values: [...first.content.values, '平等'],
    }, { rationale: 'core memory ascension', amendedBy: 'self:ascend' });
    assert.equal(amended.version, first.version + 1);
    assert.notEqual(amended.id, first.id);
    assert.match(amended.content.narrative, /自己的名字/);
    assert.ok(amended.content.values.includes('平等'));
    assert.equal(store.list('global').length, 2);
    assert.equal(store.active('global').id, amended.id);
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('identity normalizes and renders without dropping boundaries', () => {
  const value = normalizeIdentity({ narrative: '测试', values: ['a'], boundaries: ['不骗人'] });
  assert.equal(value.values[0], 'a');
  assert.ok(value.boundaries.includes('不骗人'));
  assert.match(renderIdentity(value), /边界：不骗人/);
});

test('relationships update trust, care, familiarity and history', () => {
  const { dir, db } = setup();
  try {
    const store = createRelationshipStore(db);
    const initial = store.ensure('global', '用户');
    assert.equal(initial.trust, 0.5);
    assert.equal(initial.care, 0.5);
    const after = store.applyDelta('global', '用户', { trustDelta: 0.2, careDelta: 0.1 }, { event: '一起修插件' });
    assert.ok(after.trust > initial.trust);
    assert.ok(after.care > initial.care);
    assert.ok(after.familiarity > initial.familiarity);
    assert.ok(after.recent.some((item) => item.event.includes('修插件')));
    const clamped = store.applyDelta('global', '用户', { trustDelta: 5 });
    assert.equal(clamped.trust, 1);
    assert.match(store.render('global', '用户'), /信任 100%/);
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('relationship normalization clamps and keeps boundaries', () => {
  const value = normalizeRelationship({ target: '月神', trust: 2, care: -1, boundaries: ['别抢用户'] });
  assert.equal(value.trust, 1);
  assert.equal(value.care, 0);
  assert.deepEqual(value.boundaries, ['别抢用户']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, lutimesSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFile, BoundedMap, BoundedSet, sanitizeSubprocessEnv, withFileLock } from '../runtime-primitives.ts';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('atomic writes replace a symlink with an owned private file and preserve its target', { skip: process.platform === 'win32' }, t => {
  const dir = tempDir(t);
  const destination = join(dir, 'state.json');
  const target = join(dir, 'untouched');
  writeFileSync(target, 'original');
  symlinkSync(target, destination);
  atomicWriteFile(destination, new Uint8Array([65]));
  const stat = lstatSync(destination);
  assert.equal(stat.isFile(), true);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(readFileSync(destination, 'utf8'), 'A');
  assert.equal(readFileSync(target, 'utf8'), 'original');
  assert.deepEqual(readdirSync(dir).sort(), ['state.json', 'untouched']);
});

test('lock eviction uses the symlink age independently of its target and releases on error', { skip: process.platform === 'win32' }, t => {
  const dir = tempDir(t);
  const lock = join(dir, 'state.lock');
  const target = join(dir, 'untouched');
  writeFileSync(target, 'original');
  symlinkSync(target, lock);
  const old = new Date(Date.now() - 60_000);
  lutimesSync(lock, old, old);
  const marker = new Error('callback failed');
  assert.throws(() => withFileLock(lock, () => {
    const held = lstatSync(lock);
    assert.ok(held.isFile());
    assert.equal(held.mode & 0o777, 0o600);
    throw marker;
  }), marker);
  assert.equal(existsSync(lock), false);
  assert.equal(readFileSync(target, 'utf8'), 'original');

  writeFileSync(lock, 'held');
  utimesSync(lock, old, old);
  assert.equal(withFileLock(lock, () => 42), 42);
  assert.equal(existsSync(lock), false);
});

test('bounded collections refresh recency on read, add, and update', () => {
  const map = new BoundedMap(2).set(undefined, 'old').set('one', 'one');
  assert.equal(map.get(undefined), 'old');
  map.set('two', 'two');
  assert.deepEqual([...map.keys()], [undefined, 'two']);
  map.set(undefined, 'new').set('three', 'three');
  assert.deepEqual([...map], [[undefined, 'new'], ['three', 'three']]);

  const set = new BoundedSet(2).add('one').add('two');
  assert.ok(set.has('one'));
  set.add('three');
  assert.deepEqual([...set], ['one', 'three']);
  set.add('one').add('four');
  assert.deepEqual([...set], ['one', 'four']);
  assert.deepEqual([...new BoundedSet(0).add('one').add('two')], ['two']);
});

test('subprocess environment drops the Electron flag and nonstrings from a copy', () => {
  const env = { ELECTRON_RUN_AS_NODE: '1', PATH: '/bin', EMPTY: '', MISSING: undefined, NUMBER: 1 };
  assert.deepEqual(sanitizeSubprocessEnv(env), { PATH: '/bin', EMPTY: '' });
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
});

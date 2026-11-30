import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  providerHealthResultSchema,
  providerInstallationRunResultSchema,
  providerInstallationStatusSchema,
} from '@get-bb/plugin-sdk/provider-bridge';
import { BB_SUBAGENT_DELEGATION_INSTRUCTIONS } from '../subagents.ts';
import { sessionParams, setupFakeAgy, withHost } from './host-bridge-fixture.mjs';

const recorder = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
const fakeAcp = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url));
const hostFile = fileURLToPath(new URL('../host.ts', import.meta.url));
const posix = { skip: process.platform === 'win32' };

function readRestores(path) {
  return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(message => ['session/load', 'session/resume'].includes(message.method));
}

test('resume and auth reload forward enriched subagent instructions to the proxy worker', posix, async t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const recordPath = join(root, 'acp.jsonl');
  const base = sessionParams(root, 'subagent-resume');
  const pending = join(stateDir, 'acp-proxy', 'instructions', 'pending', 'subagent-resume.json');
  await withHost({ ...env, RECORD_FILE: recordPath }, async ({ call, waitFor }) => {
    const started = await call('thread/start', {
      ...base,
      options: {
        ...base.options,
        providerOptions: { ...base.options.providerOptions, subagentsDisabled: true },
      },
    });
    const providerThreadId = started.result?.providerThreadId;
    assert.ok(providerThreadId, JSON.stringify(started));
    assert.equal((await call('thread/stop', { threadId: base.threadId, providerThreadId: started.result.providerThreadId, intent: 'release', activeTurnId: null })).result?.ok, true);
    const restored = { ...base, providerThreadId };
    const resumed = await call('thread/resume', restored);
    assert.equal(resumed.result?.providerThreadId, providerThreadId, JSON.stringify(resumed));
    const instructionsAtResume = readRestores(recordPath).at(-1)?.params._meta?.antigravity?.systemPrompt?.append;
    assert.equal(instructionsAtResume, BB_SUBAGENT_DELEGATION_INSTRUCTIONS);
    assert.equal(existsSync(pending), false, 'proxy consumes the pending file');

    const turn = await call('turn/start', {
      ...restored,
      options: { ...base.options, envVars: { BB_ANTIGRAVITY_AUTH_EPOCH: 'test-auth-reload' } },
      clientRequestId: 'creq_23456789ab',
      input: [{ type: 'text', text: 'Continue' }],
    });
    assert.ok(turn.result, JSON.stringify(turn));
    await waitFor(message => message.params?.deltas?.some(delta => delta.kind === 'turn.boundary'));
    const restores = readRestores(recordPath);
    assert.equal(restores.length, 2);
    assert.equal(restores[1].params._meta?.antigravity?.systemPrompt?.append, BB_SUBAGENT_DELEGATION_INSTRUCTIONS);
    assert.equal(existsSync(pending), false);
  });
});

test('a throw after staging rolls back profile and auth state and allows the same thread to retry', posix, async t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const params = { ...sessionParams(root, 'retriable'), providerThreadId: 'legacy-session' };
  params.options.instructions = 'Keep this instruction.';
  const pending = join(stateDir, 'acp-proxy', 'instructions', 'pending', 'retriable.json');
  await withHost({ ...env, BB_TEST_THROW_AFTER_STAGING: '1' }, async ({ call }) => {
    const failed = await call('thread/resume', params);
    assert.deepEqual(failed.error, { code: -32000, message: 'Test forwarding failure after staging' });
    assert.equal(existsSync(pending), false, 'failed request leaves no staged launch record');
    const retry = await call('thread/resume', params);
    assert.equal(retry.result?.providerThreadId, params.providerThreadId, JSON.stringify(retry));
  });
});

test('unreadable and corrupt pending launches reject session/new and remove the file', posix, t => {
  const { root, env } = setupFakeAgy(t, recorder);
  const stateDir = join(root, 'instructions');
  const pendingDir = join(stateDir, 'pending');
  mkdirSync(pendingDir, { recursive: true });
  const file = join(pendingDir, 'retriable.json');

  function requestNewSession() {
    const result = spawnSync(process.execPath,
      ['--experimental-strip-types', hostFile, '--agy-acp-proxy', process.execPath, recorder], {
        env: { ...env, BB_AGY_ACP_PROXY_THREAD_ID: 'retriable', BB_AGY_ACP_PROXY_STATE_DIR: stateDir },
        input: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'session/new', params: { cwd: root, mcpServers: [] } }) + '\n',
        encoding: 'utf8',
        timeout: 5_000,
      });
    assert.equal(result.status, 0, result.stderr);
    return { reply: JSON.parse(result.stdout), stderr: result.stderr };
  }

  for (const createFile of [
    () => writeFileSync(file, '{bad JSON'),
    () => writeFileSync(file, JSON.stringify({ version: 1, requireRestore: 'true' })),
    () => symlinkSync(join(root, 'missing'), file),
  ]) {
    createFile();
    const { reply, stderr } = requestNewSession();
    assert.equal(reply.id, 9);
    assert.match(reply.error?.message, /Refusing to start an empty session/);
    assert.match(stderr, /requiring session restore/);
    assert.throws(() => lstatSync(file), { code: 'ENOENT' });
  }
  assert.ok(requestNewSession().reply.result?.sessionId);
});

test('maintenance RPCs use the configured agy without ELECTRON_RUN_AS_NODE and only plan updates', posix, async t => {
  const { root, env } = setupFakeAgy(t, recorder);
  const logPath = join(root, 'probes.jsonl');
  const command = join(root, 'agy');
  writeFileSync(command, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, electron: process.env.ELECTRON_RUN_AS_NODE ?? null }) + '\\n');
console.log(args[0] === '--version' ? 'agy 1.5.20' : 'not signed in');
`, { mode: 0o755 });
  const params = {
    cwd: root,
    envVars: { ELECTRON_RUN_AS_NODE: '1' },
    providerOptions: { acpLaunchSpec: { command: 'agy', displayName: 'Fake agy', args: ['acp'] } },
    checkUpdates: false,
  };
  await withHost({ ...env, ELECTRON_RUN_AS_NODE: '1' }, async ({ call }) => {
    const health = providerHealthResultSchema.parse((await call('provider/health', params)).result);
    assert.equal(health.health?.status, 'unauthenticated');
    const status = providerInstallationStatusSchema.parse((await call('provider/installation/status', params)).result);
    assert.equal(status.currentVersion, '1.5.20');
    const plan = providerInstallationRunResultSchema.parse((await call('provider/installation/run', { ...params, action: 'update' })).result);
    assert.equal(plan.available, true);
    assert.deepEqual(plan.command.args, ['update']);
  });
  const probes = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(probes.map(probe => probe.args[0]), ['--version', '-p', '--version', '--version']);
  assert.ok(probes.every(probe => probe.electron === null));
});

test('the registered SDK dialect preserves long command cards and honors the thread description setting', posix, async t => {
  const { root, env } = setupFakeAgy(t, fakeAcp);
  const expected = 'printf ' + 'a'.repeat(300);
  await withHost({ ...env, FAKE_ACP_SESSION_ID: 'command-wire-session' }, async ({ call, waitFor, messages }) => {
    for (const enabled of [true, false]) {
      const base = sessionParams(root);
      base.options.providerOptions.commandDescriptionsEnabled = enabled;
      const started = await call('thread/start', base);
      assert.equal(started.result?.providerThreadId, 'command-wire-session', JSON.stringify(started));
      const from = messages.length;
      const turn = await call('turn/start', {
        ...base,
        providerThreadId: started.result.providerThreadId,
        clientRequestId: enabled ? 'creq_23456789ab' : 'creq_3456789abc',
        input: [{ type: 'text', text: 'phantom-stdout-test long-command-test' }],
      });
      assert.ok(turn.result, JSON.stringify(turn));
      await waitFor(message => messages.indexOf(message) >= from &&
        message.params?.deltas?.some(delta => delta.kind === 'turn.boundary'));
      const close = messages.slice(from).flatMap(message => message.params?.deltas ?? [])
        .find(delta => delta.kind === 'item.close' && delta.item?.type === 'command');
      assert.equal(close?.item.command, expected);
      assert.equal(close.presentation.title, enabled ? 'Read upstream PR #31' : expected);
      assert.equal(close.presentation.detail, enabled ? expected.slice(0, 277) + '...' : undefined);
      assert.equal((await call('thread/stop', { threadId: base.threadId, providerThreadId: started.result.providerThreadId, intent: 'release', activeTurnId: null })).result?.ok, true);
    }
  });
});

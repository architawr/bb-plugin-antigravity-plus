import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { sessionParams, setupFakeAgy, withHost } from './host-bridge-fixture.mjs';

const agentFixture = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url));

test('real bridge fixture rejects fake agy sessions without an isolated state directory', { skip: process.platform === 'win32' }, async t => {
  const { env } = setupFakeAgy(t, agentFixture);
  delete env.BB_ANTIGRAVITY_TASK_STATE_DIR;
  const run = promisify(execFile);
  await assert.rejects(
    run(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('./host-bridge-fixture.mjs', import.meta.url))],
      { timeout: 5_000, env }),
    /requires BB_ANTIGRAVITY_TASK_STATE_DIR/,
  );
  assert.equal(existsSync(join(env.HOME, '.bb', 'plugin-data')), false);
});

for (const enabled of [true, false]) {
  test(`ACP proxy approval with autoApprove=${enabled} and background task deltas`, { skip: process.platform === 'win32' }, async t => {
    const { root, env, stateDir } = setupFakeAgy(t, agentFixture);
    await withHost(env, async ({ call, waitFor, reply, messages }) => {
      const params = sessionParams(root);
      const { options } = params;
      options.providerOptions.autoApprove = enabled;
      const started = await call('thread/start', params);
      assert.ok(started.result?.providerThreadId, JSON.stringify(started));
      await call('turn/start', { threadId: 'thread', providerThreadId: started.result.providerThreadId, clientRequestId: 'creq_23456789ab', input: [{ type: 'text', text: 'test' }], options });
      if (!enabled) {
        const interaction = await waitFor(m => m.method === 'interaction/request');
        reply(interaction.id, { decision: 'allow_once', grantedPermissions: null });
      }
      await waitFor(m => JSON.stringify(m).includes('optionId'));
      await waitFor(m => m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
      assert.equal(messages.some(m => m.method === 'interaction/request'), !enabled);
      assert.match(JSON.stringify(messages), /yes/);
      assert.match(JSON.stringify(messages), /"type":"backgroundTask"/);
      assert.match(JSON.stringify(messages), /"familyId":"fake-session\/task-1"/);
      assert.match(JSON.stringify(messages), /"Outside of sandbox"/);

      if (enabled) {
        const subagentOptions = {
          ...options,
          providerOptions: { ...options.providerOptions, subagentsDisabled: true },
        };
        const beforeSubagent = messages.length;
        await call('turn/start', {
          threadId: 'thread',
          providerThreadId: started.result.providerThreadId,
          clientRequestId: 'creq_3456789abc',
          input: [{ type: 'text', text: 'subagent-test' }],
          options: subagentOptions,
        });
        const subagentResult = await waitFor(m => messages.indexOf(m) >= beforeSubagent &&
          m.params?.deltas?.some(d => d.kind === 'item.textDelta'));
        assert.match(JSON.stringify(subagentResult), /\\"optionId\\":\\"no\\"/);
        await waitFor(m => messages.indexOf(m) >= beforeSubagent && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));

        // Real end-to-end test: BypassSandbox: true with empty content MUST NOT be auto-approved under promptOnSandboxEscape
        const guardedOptions = {
          ...options,
          providerOptions: { ...options.providerOptions, autoApprove: true, promptOnSandboxEscape: true },
        };
        await call('turn/start', {
          threadId: 'thread',
          providerThreadId: started.result.providerThreadId,
          clientRequestId: 'creq_456789abcd',
          input: [{ type: 'text', text: 'sandbox-escape-test' }],
          options: guardedOptions,
        });
        const escapeInteraction = await waitFor(
          m => m.method === 'interaction/request' && m.params?.payload?.subject?.itemId === 'escape-tool',
        );
        const beforeEscapeBoundaryCount = messages.length;
        reply(escapeInteraction.id, { decision: 'deny', grantedPermissions: null });
        await waitFor(m => messages.indexOf(m) >= beforeEscapeBoundaryCount && m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));

        // Real end-to-end negative control: synchronous command stdout mentioning background task headers must NOT open a backgroundTask.
        const beforePhantomBoundaryCount = messages.length;
        await call('turn/start', {
          threadId: 'thread',
          providerThreadId: started.result.providerThreadId,
          clientRequestId: 'creq_56789abcde',
          input: [{ type: 'text', text: 'phantom-stdout-test' }],
          options,
        });
        await waitFor(m => m.method === 'thread/delta' && JSON.stringify(m).includes('phantom-checked'));
        await waitFor(m => messages.indexOf(m) >= beforePhantomBoundaryCount && m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
        const phantomDeltas = messages.slice(beforePhantomBoundaryCount)
          .flatMap(m => (m.method === 'thread/delta' && Array.isArray(m.params?.deltas) ? m.params.deltas : []));
        const phantomBg = phantomDeltas.filter(d => d.item?.type === 'backgroundTask' && (d.item.familyId === 'fake/phantom-1' || d.key?.parentRef === 'phantom-call-1'));
        assert.deepEqual(phantomBg, [], 'synchronous stdout must never register a phantom backgroundTask');

        const phantomClose = phantomDeltas.find(d => d.kind === 'item.close' && d.key?.providerItemId === 'phantom-call-1');
        assert.equal(phantomClose?.presentation?.label?.completed, 'Ran command');
        assert.equal(phantomClose.aggregatedOutput,
          'Tool is running as a background task with task id: fake/phantom-1\nTask logs are available at: /tmp/phantom.log\n');

        const thoughtIndex = phantomDeltas.findIndex(d => d.kind === 'item.textDelta' && d.text === 'phantom-reasoning');
        assert.ok(thoughtIndex > 0);
        assert.deepEqual(phantomDeltas[thoughtIndex - 1], {
          kind: 'item.textClose', key: { channel: 'assistant' }, channel: 'agentMessage',
        });
        assert.equal(phantomDeltas[thoughtIndex - 2]?.text, 'phantom-before-thought');

        // Real end-to-end Case 2 replay: run_command left in_progress at prompt end_turn opens an orphan banner without holding the turn, then settles on late update.
        const beforeOrphanCount = messages.length;
        await call('turn/start', {
          threadId: 'thread',
          providerThreadId: started.result.providerThreadId,
          clientRequestId: 'creq_6789abcdef',
          input: [{ type: 'text', text: 'orphan-command-test' }],
          options,
        });
        await waitFor(m => m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'item.open' && d.item?.type === 'backgroundTask' && d.item?.familyId === 'orphan-call-1'));
        await waitFor(m => messages.indexOf(m) >= beforeOrphanCount && m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'turn.boundary' && d.status === 'completed'));
        const lateSettle = await waitFor(m => m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'item.close' && d.item?.type === 'backgroundTask' && d.item?.familyId === 'orphan-call-1'));
        const closedOrphan = lateSettle.params.deltas.find(d => d.kind === 'item.close' && d.item?.type === 'backgroundTask' && d.item?.familyId === 'orphan-call-1');
        assert.equal(closedOrphan.status, 'completed');
        assert.match(closedOrphan.item.summary, /42 passed/);
      }
    });
    const persisted = JSON.parse(readFileSync(join(stateDir, 'background-tasks.json'), 'utf8'));
    assert.ok(!persisted.tasks.some(task => task.taskId === 'fake/phantom-1'), 'phantom task must never be persisted');
    assert.ok(!persisted.tasks.some(task => task.taskId === 'orphan-call-1'), 'settled orphan task must be removed from disk');
  });
}

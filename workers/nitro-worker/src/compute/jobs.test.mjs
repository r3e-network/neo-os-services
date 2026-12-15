import test from 'node:test';
import assert from 'node:assert/strict';
import { ComputeHistory } from './jobs.js';

const args = (request_id = 'job', scope = 'a'.repeat(64), token = 'token') => ({
  request: new Request('http://local/testnet/compute/execute', {
    method: 'POST',
    headers: { 'x-morpheus-job-scope': scope, authorization: 'Bearer ' + token },
  }),
  payload: { network: 'testnet', request_id },
});
const success = () => Response.json({ secret: 'not retained' });
test('running work is visible before completion and expires from completion, not from admission', async () => {
  let now = 100;
  const history = new ComputeHistory(() => now);
  const { promise, resolve } = Promise.withResolvers();
  const running = history.execute(args(), () => promise);
  const read = () => history.read(args(), 'job');
  assert.equal((await read().json()).status, 'running');
  assert.equal(history.read(args('job', 'a'.repeat(64), 'other'), 'job').status, 404);
  assert.equal((await history.execute(args(), success)).status, 409);
  now += 900000;
  assert.equal((await read().json()).status, 'running');
  resolve(success());
  assert.equal((await running).status, 200);
  now += 899999;
  const completed = await read().json();
  assert.equal(completed.status, 'completed');
  assert.equal(completed.finished_at_ms - completed.started_at_ms, 900000);
  assert.ok(!JSON.stringify(completed).includes('not retained'));
  now++;
  assert.equal(read().status, 404);
  await assert.rejects(
    history.execute(args(), () => {
      throw new Error('private failure');
    })
  );
  const failed = await read().json();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, undefined);
});

test('bounded history cannot evict running work, even under session and global pressure', async () => {
  const history = new ComputeHistory();
  const tasks = Array.from({ length: 32 }, () => Promise.withResolvers());
  const running = tasks.map((task, i) => history.execute(args('active-' + i), () => task.promise));
  assert.equal((await history.execute(args('overflow'), success)).status, 503);
  tasks[1].resolve(success());
  await running[1];
  assert.equal((await history.execute(args('overflow'), success)).status, 200);
  assert.equal(history.read(args(), 'active-1').status, 404);
  assert.equal((await history.read(args()).json()).jobs.length, 32);
  for (let i = 0; i < 256; i++)
    await history.execute(args('test-' + i, String(i).padStart(64, '0')), success);
  assert.equal(history.read(args('test-0', '0'.repeat(64)), 'test-0').status, 404);
  assert.equal((await history.read(args(), 'active-0').json()).status, 'running');
  for (const task of tasks) task.resolve(success());
  await Promise.all(running);
});

test('malformed and conflicting tracking selectors never start compute', async () => {
  const history = new ComputeHistory();
  for (const id of ['', 'a/b', 'a'.repeat(97), '.', '💧', 7]) {
    await assert.rejects(
      history.execute(args(id), () => assert.fail('unexpected execution')),
      /request_id/
    );
  }
  const input = args();
  input.payload.morpheus_network = 'mainnet';
  await assert.rejects(history.execute(input, success), /mismatch/);
});

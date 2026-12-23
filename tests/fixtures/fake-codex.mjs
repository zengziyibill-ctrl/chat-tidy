// This fixture only handles the isolated JSON state supplied by the tests.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const file = process.env.FAKE_CODEX_STATE;
assert.ok(file);
assert.deepEqual(process.argv.slice(2), ['app-server']);
const state = JSON.parse(readFileSync(file, 'utf8'));
const send = message => console.log(JSON.stringify(message));
const log = event => appendFileSync(file + '.log', JSON.stringify(event) + '\n');
const lines = createInterface({ input: process.stdin });
let phase = 'start';
console.error('FAKE_PRIVATE_STDERR');
if (state.mode === 'exit') process.exit(18);

for await (const line of lines) {
  const message = JSON.parse(line);
  const { method, params, id } = message;
  log(message);
  if (state.mode === 'timeout') continue;
  if (method === 'initialized') {
    assert.equal(phase, 'initialize');
    assert.deepEqual(message, { method: 'initialized' });
    phase = 'ready';
    continue;
  }
  assert.equal(typeof id, 'number');
  send({ method: 'thread/status/changed', params: { status: 'active' } });
  send({ id: id + 2000, error: { message: 'unrelated error' } });
  send({ id: id + 3000, result: { data: [] } });
  if (method === 'initialize') {
    assert.equal(phase, 'start');
    assert.deepEqual(params, {
      clientInfo: { name: 'chat-tidy', title: 'Chat Tidy', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    phase = 'initialize';
    send({ id, result: {} });
    continue;
  }
  assert.equal(phase, 'ready');
  if (method === 'thread/list') {
    const exec = !!params.sourceKinds;
    assert.deepEqual(params, {
      limit: 100, cursor: params.cursor, archived: false, useStateDbOnly: true,
      sortKey: 'updated_at', ...(exec ? { sourceKinds: ['exec'] } : {}),
    });
    const visible = state.threads.filter(t => !t.archived && (t.source === 'exec') === exec);
    const offset = params.cursor === null ? 0 : Number(params.cursor.slice(5));
    const end = offset + Math.min(params.limit, state.pageSize ?? 100);
    const nextCursor = state.mode === 'loop' ? 'page-0' : end < visible.length ? 'page-' + end : null;
    send({ id, result: { data: visible.slice(offset, end), nextCursor } });
    continue;
  }
  assert.ok(['thread/archive', 'thread/unarchive'].includes(method));
  assert.deepEqual(params, { threadId: params.threadId });
  const thread = state.threads.find(t => t.id === params.threadId);
  const archive = method === 'thread/archive';
  if (archive && state.pauseAt === thread?.id) {
    writeFileSync(file + '.paused', String(process.pid));
    continue;
  }
  if (!thread || !!thread.archived === archive || state.fail?.includes(thread.id)) {
    send({ id, error: { code: -1, message: '模拟单条操作失败' } });
    continue;
  }
  thread.archived = archive;
  if (archive) {
    for (const child of state.threads) if (child.parentThreadId === thread.id) child.archived = true;
  }
  writeFileSync(file, JSON.stringify(state));
  send({ id, result: {} });
}
log({ method: 'stdin-closed' });

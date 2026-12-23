import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const scripts = join(root, 'plugins', 'chat-tidy', 'skills', 'chat-tidy', 'scripts');
const cli = join(scripts, 'chat-tidy.mjs');
const fake = join(root, 'tests', 'fixtures', 'fake-codex.mjs');
const windows = process.platform === 'win32';
const nodePath = windows ? dirname(process.execPath) : [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(file, JSON.stringify(data));
const now = Math.floor(Date.now() / 1000);
const thread = (id, days = 7, extra = {}) => ({
  id, name: '纸船 ' + id, updatedAt: now - days * 86400,
  status: { type: 'notLoaded' }, section: null, parentThreadId: null, source: 'appServer', ...extra,
});
const defaultPins = { 'pinned-thread-ids': [] };

function fixture(t, threads = [], state = {}, pins = defaultPins) {
  const dir = mkdtempSync(join(root, '.chat-tidy-test 纸船 '));
  t.after(() => {
    assert.equal(dirname(dir), resolve(root));
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const file = join(dir, 'fake state.json');
  const codex = join(dir, 'codex-data');
  const home = join(dir, 'tidy-data');
  mkdirSync(codex);
  write(file, { threads, ...state });
  const pinFile = join(codex, '.codex-global-state.json');
  if (pins !== null) write(pinFile, pins);
  const env = {
    HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
    CODEX_HOME: codex, CHAT_TIDY_HOME: home, CHAT_TIDY_CODEX: fake, FAKE_CODEX_STATE: file,
    PATH: '',
    ...(windows ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
  };

  function run(args, expected = 0, program = process.execPath) {
    const result = spawnSync(program, args, {
      encoding: 'utf8', cwd: dir, windowsHide: true, timeout: 12000, env,
      windowsVerbatimArguments: windows && program === process.env.ComSpec,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /FAKE_PRIVATE_STDERR/);
    return result.stdout + (expected ? result.stderr : '');
  }
  const call = (...args) => run([cli, ...args]);
  const fail = (...args) => run([cli, ...args], 1);
  const scan = (...args) => JSON.parse(call('scan', '--json', ...args));
  const history = () => JSON.parse(call('history', '--json'));
  const batch = id => read(join(home, 'batches', id + '.json'));
  const stateNow = () => read(file);
  const log = () => existsSync(file + '.log')
    ? readFileSync(file + '.log', 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const events = method => log().filter(row => row.method === method);
  const ids = method => events('thread/' + method).map(row => row.params.threadId);
  return { dir, codex, home, env, file, pinFile, run, call, fail, scan, history, batch, stateNow, log, events, ids };
}

test('scan 翻完主列表和后台分页，忽略通知、无关 ID 和 stderr，全程只读', t => {
  const main = Array.from({ length: 102 }, (_, i) => thread('m' + i));
  const exec = Array.from({ length: 101 }, (_, i) => thread('e' + i, 5, { source: 'exec' }));
  const f = fixture(t, [...main, ...exec]);
  const plan = f.scan();
  assert.equal(plan.items.length, 102);
  assert.deepEqual(f.events('thread/list').map(row => row.params.cursor), [null, 'page-100']);
  assert.ok(f.events('thread/list').every(row => !('sourceKinds' in row.params)));
  assert.deepEqual(read(join(f.home, 'plans', plan.planId + '.json')), plan);
  assert.equal(plan.items.at(-1).updatedAt, main[101].updatedAt);
  const both = f.scan('--include-exec');
  assert.equal(both.items.length, 203);
  assert.equal(both.items.at(-1).source, '后台任务');
  assert.equal(both.items.at(-1).number, 203);
  assert.equal(f.events('thread/list').length, 6);
  assert.deepEqual(f.ids('archive'), []);
  assert.deepEqual(f.ids('unarchive'), []);
  assert.equal(f.events('stdin-closed').length, 2);
});

test('scan 保护当前、排除、活跃、近一天和嵌套置顶，分组及未到期只列可选', t => {
  const f = fixture(t, [
    thread('current'), thread('skip1'), thread('skip2'), thread('busy', 12, { status: { type: 'active' } }),
    thread('recent', 0.5, { name: '测试' }), thread('pin-a'), thread('pin-b'), thread('pin-c'),
    thread('grouped', 9, { name: 'hello', section: { name: '云朵邮局' } }),
    thread('young', 2), thread('old', 3), thread('another', 8, { status: { type: 'idle' } }),
  ], {}, {
    ui: [{ 'pinned-thread-ids': ['pin-a', 4] }],
    nested: { 'app-server-pinned-thread-order-v1': ['remote:pin-b:1'] },
    'unified-sidebar-pinned-order-v1': ['scope:pin-c'],
  });
  f.env.CODEX_THREAD_ID = 'current';
  const plan = f.scan('--exclude', 'skip1,skip2');
  const byId = Object.fromEntries(plan.items.map(i => [i.id, i]));
  for (const [id, reason] of Object.entries({
    current: /当前/, skip1: /排除/, skip2: /排除/, busy: /运行/, recent: /24 小时/,
    'pin-a': /置顶/, 'pin-b': /置顶/, 'pin-c': /置顶/,
  })) {
    assert.equal(byId[id].category, 'protected');
    assert.match(byId[id].reason, reason);
    assert.equal(byId[id].number, undefined);
  }
  assert.equal(byId.grouped.category, 'optional');
  assert.match(byId.grouped.reason, /云朵邮局/);
  assert.equal(byId.young.category, 'optional');
  assert.match(byId.young.reason, /未满 3 天/);
  assert.equal(byId.old.category, 'suggested');
  assert.match(byId.old.reason, /闲置 3 天/);
  assert.deepEqual(plan.items.slice(0, 4).map(i => i.number), [1, 2, 3, 4]);
  assert.equal(f.scan('--days', '6').items.find(i => i.id === 'old').category, 'optional');
  const table = f.call('scan');
  for (const word of ['建议归档', '可选', '不动', '编号', '来源', '理由', 'planId']) assert.ok(table.includes(word));
  assert.deepEqual(f.ids('archive'), []);
});

test('满 24 小时才建议测试或问候，避免误判长标题，预览清理并按 Unicode 码点截断', t => {
  const suggest = ['测试', '连通性测试', '测试 17', 'test: sample', 'HELLO!', 'Hi', '你好！'];
  const keep = ['hello world', 'hill', '你好，明天', 'Testimony', '内测报告', 'hello' + ' '.repeat(50) + 'else'];
  const f = fixture(t, [
    ...[...suggest, ...keep].map((name, i) => thread(String(i), 1, { name })),
    thread('preview', 1, { name: ' ', preview: '纸\u0001\t船' + '🌿'.repeat(42) + '\n后续内容' }),
    thread('unnamed', 1, { name: null }),
  ]);
  const plan = f.scan();
  const tests = plan.items.filter(i => i.category === 'suggested');
  assert.deepEqual(tests.map(i => i.title), suggest);
  assert.ok(tests.every(item => /测试或问候/.test(item.reason)));
  assert.equal(plan.items.find(i => i.id === 'preview').title, '纸船' + '🌿'.repeat(38));
  assert.equal(plan.items.at(-1).title, '（无标题）');
});

test('置顶未知时无建议、保留保护项，空数组是有效来源', t => {
  const f = fixture(t, [thread('old'), thread('new', 0.25)], {}, null);
  const plan = f.scan();
  assert.match(plan.warning, /无法确认置顶状态/);
  assert.deepEqual(plan.items.map(i => i.category), ['optional', 'protected']);
  assert.match(f.call('scan'), /无法确认置顶状态/);
  f.call('apply', '--plan', plan.planId, '--suggested');
  assert.deepEqual(f.ids('archive'), []);
  write(f.pinFile, defaultPins);
  assert.equal(f.scan().items[0].category, 'suggested');
});

test('SQLite 只读补充文件置顶，单独可用，缺少 is_pinned 时降级', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const f = fixture(t, [thread('stored'), thread('normal'), thread('ui')], {}, { 'pinned-thread-ids': ['ui'] });
  const dbFile = join(f.codex, 'state_5.sqlite');
  const db = new DatabaseSync(dbFile);
  db.exec("CREATE TABLE threads (id TEXT, is_pinned INTEGER); INSERT INTO threads VALUES ('stored',1),('normal',0)");
  db.close();
  const before = readFileSync(dbFile);
  const plan = f.scan();
  assert.deepEqual(plan.items.filter(i => i.category === 'protected').map(i => i.id), ['stored', 'ui']);
  assert.deepEqual(readFileSync(dbFile), before);
  writeFileSync(f.pinFile, '{');
  assert.equal(f.scan().warning, undefined);
  const oldDb = new DatabaseSync(dbFile);
  oldDb.exec('ALTER TABLE threads RENAME COLUMN is_pinned TO legacy_flag');
  oldDb.close();
  assert.match(f.scan().warning, /无法确认置顶状态/);
});

test('未选择、重复选项、越界编号、计划不存在、路径穿越均在连接前拒绝', t => {
  const f = fixture(t, [thread('one'), thread('two', 0.5)]);
  const { planId } = f.scan();
  for (const args of [
    [], ['--suggested', '--items', '1'], ['--items', '0'], ['--items', '2'],
    ['--items', '1,1'], ['--items', '1,'], ['--items', '1.5'], ['--items', '1', '--items', '1'],
    ['--suggested', '--except', '999'], ['--items', '1', '--except', '1,0'],
  ]) f.fail('apply', '--plan', planId, ...args);
  assert.match(f.fail('apply', '--plan', '00000000-0000-0000-0000-000000000000', '--suggested'), /不存在/);
  const input = join(f.dir, 'claude.json');
  write(input, [{ id: 'c1', title: '雨滴收集器' }]);
  for (const id of ['../x', '..\\x', planId + '/..', 'abc.json']) {
    assert.match(f.fail('apply', '--plan', id, '--suggested'), /格式无效/);
    assert.match(f.fail('undo', '--batch', id), /格式无效/);
    assert.match(f.fail('record-claude', '--file', input, '--batch', id), /格式无效/);
    assert.match(f.fail('mark-restored', '--batch', id, '--ids', 'c1'), /格式无效/);
  }
  assert.equal(f.events('initialize').length, 1);
  assert.deepEqual(f.ids('archive'), []);
  assert.deepEqual(f.history(), []);
});

test('apply 复核全部分页，跳过更新、活跃、置顶、消失、当前和新分组条目，保留 --except', t => {
  const f = fixture(t, ['first', 'changed', 'running', 'pin', 'absent', 'self', 'group', 'omit', 'last']
    .map(id => thread(id)), { pageSize: 2 });
  const { planId } = f.scan();
  const state = f.stateNow();
  state.threads[1].updatedAt++;
  state.threads[2].status.type = 'active';
  state.threads[4].archived = true;
  state.threads[6].section = { name: '纸飞机' };
  f.env.CODEX_THREAD_ID = 'self';
  write(f.pinFile, { 'pinned-thread-ids': ['pin'] });
  write(f.file, state);
  const output = f.call('apply', '--plan', planId, '--suggested', '--except', '8');
  assert.match(output, /成功 2 条，跳过 6 条，失败 0 条/);
  for (const reason of ['更新时间', '正在运行', '已置顶', '已不在列表', '当前对话', '加入分组']) {
    assert.ok(output.includes(reason), output);
  }
  assert.deepEqual(f.ids('archive'), ['first', 'last']);
  const [summary] = f.history();
  assert.equal(summary.count, 2);
  assert.equal(summary.restored, false);
  assert.equal(f.batch(summary.batchId).planId, planId);
});

test('明确选编号可包含分组和后台任务，建议模式不包含可选', t => {
  const f = fixture(t, [
    thread('main'), thread('group', 10, { section: { name: '花园' } }),
    thread('task', 6, { source: 'exec' }), thread('young', 2),
  ]);
  const plan = f.scan('--include-exec');
  f.call('apply', '--plan', plan.planId, '--items', '1,2,3,4', '--except', '1,4');
  assert.deepEqual(f.ids('archive'), ['task', 'group']);
  f.call('apply', '--plan', plan.planId, '--suggested');
  assert.deepEqual(f.ids('archive'), ['task', 'group', 'main']);
  assert.equal(f.history().length, 2);
});

test('已知子任务被保护、未获选择或归档失败时，不连带归档父对话', t => {
  const family = [thread('parent'), thread('child', 6, { parentThreadId: 'parent', source: 'exec' })];
  const f = fixture(t, family);
  const protectedPlan = f.scan('--include-exec', '--exclude', 'child');
  assert.ok(protectedPlan.items.every(i => i.category === 'protected'));
  const { planId } = f.scan('--include-exec');
  assert.match(f.call('apply', '--plan', planId, '--items', '1'), /子任务/);
  write(f.file, { threads: family, fail: ['child'] });
  assert.match(f.fail('apply', '--plan', planId, '--suggested'), /跳过 1 条，失败 1 条/);
  assert.deepEqual(f.ids('archive'), ['child']);
  write(f.file, { threads: family });
  f.call('apply', '--plan', planId, '--suggested');
  assert.deepEqual(f.ids('archive'), ['child', 'child', 'parent']);
});

test('无法创建批次目录时在归档前停止', t => {
  const f = fixture(t, [thread('old')]);
  const { planId } = f.scan();
  writeFileSync(join(f.home, 'batches'), 'occupied');
  f.fail('apply', '--plan', planId, '--suggested');
  assert.deepEqual(f.ids('archive'), []);
  assert.equal(f.events('initialize').length, 1);
});

test('置顶信息在确认后失效时本次跳过', t => {
  const f = fixture(t, [thread('old')]);
  const plan = f.scan();
  write(f.pinFile, {});
  assert.match(f.call('apply', '--plan', plan.planId, '--suggested'), /无法确认置顶状态/);
  assert.deepEqual(f.ids('archive'), []);
});

test('单条归档失败后仍继续，重试只补失败项，恢复后同计划仍不可重复归档', t => {
  const f = fixture(t, [thread('a'), thread('b'), thread('c')], { fail: ['b'] });
  const { planId } = f.scan();
  const args = ['apply', '--plan', planId, '--suggested'];
  const output = f.fail(...args);
  assert.match(output, /成功 2 条，跳过 0 条，失败 1 条/);
  assert.match(output, /模拟单条操作失败/);
  assert.deepEqual(f.ids('archive'), ['a', 'b', 'c']);
  const [batch] = f.history();
  assert.deepEqual(f.batch(batch.batchId).items.map(i => i.id), ['a', 'c']);
  write(f.file, { ...f.stateNow(), fail: [] });
  assert.match(f.call(...args), /成功 1 条，跳过 2 条/);
  f.call('undo');
  f.call('undo');
  assert.match(f.call(...args), /成功 0 条，跳过 3 条/);
  assert.deepEqual(f.ids('archive'), ['a', 'b', 'c', 'b']);
  assert.equal(f.history().length, 2);
});

test('第二条请求停住时第一条已原子落盘，终止进程后能恢复，拒绝并发写入', async t => {
  const f = fixture(t, [thread('done'), thread('paused')], { pauseAt: 'paused' });
  const { planId } = f.scan();
  const args = [cli, 'apply', '--plan', planId, '--suggested'];
  const child = spawn(process.execPath, args, {
    cwd: f.dir, env: f.env, stdio: 'ignore', windowsHide: true,
  });
  const closed = once(child, 'close');
  try {
    const stopAt = Date.now() + 6000;
    while (Date.now() < stopAt && !existsSync(f.file + '.paused')) await delay(30);
    assert.ok(existsSync(f.file + '.paused'), '未到达第二条请求');
    const files = readdirSync(join(f.home, 'batches'));
    assert.equal(files.length, 1);
    assert.match(files[0], /\.json$/);
    assert.deepEqual(f.batch(files[0].slice(0, -5)).items.map(i => i.id), ['done']);
    assert.match(f.run(args, 1), /正在进行/);
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
  assert.match(f.call('undo'), /恢复成功 1 条/);
  assert.deepEqual(f.ids('unarchive'), ['done']);
  assert.equal(f.history()[0].restored, true);
});

test('undo 按批次编号逐条落盘，跳过已恢复条目，失败可重试，默认取最近未完成批次', t => {
  const f = fixture(t, [thread('a'), thread('b'), thread('c'), thread('d')]);
  const { planId } = f.scan();
  f.call('apply', '--plan', planId, '--items', '1');
  f.call('apply', '--plan', planId, '--items', '2,3,4');
  const [recent, earlier] = f.history();
  f.fail('undo', '--batch', recent.batchId, '--items', '1,4');
  assert.deepEqual(f.ids('unarchive'), []);
  f.call('undo', '--items', '2');
  assert.deepEqual(f.batch(recent.batchId).items.map(i => i.restored), [false, true, false]);
  write(f.file, { ...f.stateNow(), fail: ['b'] });
  assert.match(f.fail('undo', '--batch', recent.batchId), /成功 1 条，跳过 1 条，失败 1 条/);
  assert.deepEqual(f.ids('unarchive'), ['c', 'b', 'd']);
  assert.equal(f.history()[0].restoredCount, 2);
  write(f.file, { ...f.stateNow(), fail: [] });
  f.call('undo');
  assert.equal(f.history()[0].restored, true);
  assert.equal(f.batch(earlier.batchId).items[0].restored, false);
  f.call('undo');
  assert.deepEqual(f.ids('unarchive'), ['c', 'b', 'd', 'b', 'a']);
  assert.match(f.call('history'), /已全部恢复/);
  assert.match(f.call('undo'), /没有尚待恢复/);
});

test('record-claude 合并同一批次，undo 列出 Claude，校验成功后才 mark-restored', t => {
  const f = fixture(t, [thread('cx')]);
  f.call('apply', '--plan', f.scan().planId, '--suggested');
  const [{ batchId }] = f.history();
  const file = join(f.dir, '云影 记录.json');
  write(file, [{ id: 'cl-a', title: '云影' }, { id: 'cl-b', title: '泡泡屋' }]);
  const args = ['record-claude', '--file', file, '--batch', batchId];
  assert.match(f.call(...args), /记录 Claude 对话 2 条/);
  f.fail(...args);
  assert.equal(f.history()[0].count, 3);
  const output = f.call('undo', '--batch', batchId);
  assert.match(output, /cl-a\t云影/);
  assert.match(output, /cl-b\t泡泡屋/);
  assert.deepEqual(f.ids('archive'), ['cx']);
  assert.deepEqual(f.ids('unarchive'), ['cx']);
  assert.equal(f.history()[0].restoredCount, 1);
  f.fail('mark-restored', '--batch', batchId, '--ids', 'cl-a,cx');
  assert.equal(f.history()[0].restoredCount, 1);
  const count = f.log().length;
  f.call('mark-restored', '--batch', batchId, '--ids', 'cl-a');
  assert.doesNotMatch(f.call('undo'), /云影/);
  f.call('mark-restored', '--batch', batchId, '--ids', 'cl-b');
  assert.equal(f.history()[0].restored, true);
  assert.equal(f.log().length, count);
});

test('纯 Claude 批次校验输入、忽略额外字段，不启动 app-server', t => {
  const f = fixture(t);
  const file = join(f.dir, 'sessions.json');
  const row = { id: 'c1', title: '泡泡屋', detail: '不保存' };
  for (const bad of [{}, [], [null], [row, row], [row, { id: 2 }], [{ id: 'c', title: ' ' }], [{ id: '1,2', title: 'x' }]]) {
    write(file, bad);
    f.fail('record-claude', '--file', file);
  }
  assert.deepEqual(f.history(), []);
  write(file, [row]);
  f.call('record-claude', '--file', file);
  const [{ batchId }] = f.history();
  assert.equal(f.batch(batchId).items[0].detail, undefined);
  assert.match(f.call('undo'), /泡泡屋/);
  f.call('mark-restored', '--batch', batchId, '--ids', 'c1');
  assert.equal(f.history()[0].restored, true);
  assert.deepEqual(f.log(), []);
});

test('app-server 启动即退出、无回复超时、找不到可执行文件、重复游标都有明确错误', t => {
  const f = fixture(t, [], { mode: 'exit' });
  assert.match(f.fail('scan'), /app-server 提前退出.*18/);
  write(f.file, { threads: [], mode: 'loop' });
  assert.match(f.fail('scan'), /重复的分页游标/);
  write(f.file, { threads: [], mode: 'timeout' });
  f.env.CHAT_TIDY_TIMEOUT_MS = '350';
  assert.match(f.fail('scan'), /app-server.*initialize.*超时/);
  f.env.CHAT_TIDY_CODEX = join(f.dir, 'missing-codex');
  assert.match(f.fail('scan'), /无法启动 Codex app-server/);
  assert.deepEqual(f.ids('archive'), []);
});

test('清单名称、版本、插件来源和启动器换行符', () => {
  for (const folder of ['.claude-plugin', '.codex-plugin']) {
    const plugin = read(join(root, 'plugins', 'chat-tidy', folder, 'plugin.json'));
    assert.equal(plugin.name, 'chat-tidy');
    assert.equal(plugin.version, '0.1.0');
    if (folder === '.codex-plugin') assert.equal(plugin.skills, './skills/');
  }
  const codex = read(join(root, '.agents', 'plugins', 'marketplace.json'));
  const claude = read(join(root, '.claude-plugin', 'marketplace.json'));
  assert.equal(codex.name, claude.name);
  assert.equal(claude.name, 'chat-tidy');
  assert.equal(codex.plugins[0].source.path, './plugins/chat-tidy');
  assert.equal(claude.plugins[0].source, codex.plugins[0].source.path);
  assert.doesNotMatch(readFileSync(join(scripts, 'chat-tidy.sh'), 'utf8'), /\r/);
  assert.doesNotMatch(readFileSync(join(scripts, 'chat-tidy.cmd'), 'utf8'), /(?<!\r)\n/);
});

test('启动器支持空格、中文和带标点参数，原样传递退出码，缺少 Node 有提示', t => {
  const f = fixture(t);
  const dir = join(f.dir, '云朵 launch');
  mkdirSync(dir);
  const name = windows ? 'chat-tidy.cmd' : 'chat-tidy.sh';
  const launcher = join(dir, name);
  copyFileSync(join(scripts, name), launcher);
  const probe = join(dir, 'chat-tidy.mjs');
  writeFileSync(probe, [
    'console.log(JSON.stringify({ args: process.argv.slice(2), node: process.execPath }));',
    'process.exitCode = 37;',
  ].join('\n'));
  const params = ['--file', join(f.dir, '记录 ! A&B.json'), '--items', '1,3,5'];
  function launch(expected) {
    return windows
      ? f.run(['/d', '/v:off', '/s', '/c', `""${launcher}" --file "${params[1]}" --items 1,3,5"`], expected, process.env.ComSpec)
      : f.run([launcher, ...params], expected, '/bin/sh');
  }
  f.env.PATH = '';
  assert.match(launch(1), /Node\.js 20/);
  if (windows) {
    const base = join(f.dir, 'OpenAI', 'Codex', 'runtimes', 'cua_node');
    const bundled = join(base, 'newer', 'bin', 'node.exe');
    mkdirSync(dirname(bundled), { recursive: true });
    copyFileSync(process.execPath, bundled);
    const older = join(base, 'older', 'bin', 'node.exe');
    mkdirSync(dirname(older), { recursive: true });
    copyFileSync(process.execPath, older);
    utimesSync(join(base, 'older'), 1000000000, 1000000000);
    const result = JSON.parse(launch(37));
    assert.equal(result.node, bundled);
    assert.deepEqual(result.args, params);
  }
  f.env.PATH = nodePath;
  const result = JSON.parse(launch(37));
  assert.deepEqual(result.args, params);
  assert.equal(result.node, process.execPath);
});

test('启动器调用真实脚本，以假服务扫描并传递 --exclude 和 --json', t => {
  const f = fixture(t, [thread('one'), thread('two')]);
  f.env.PATH = nodePath;
  const cmd = join(scripts, 'chat-tidy.cmd');
  const out = windows
    ? f.run(['/d', '/s', '/c', `""${cmd}" scan --exclude one,two --json"`], 0, process.env.ComSpec)
    : f.run([join(scripts, 'chat-tidy.sh'), 'scan', '--exclude', 'one,two', '--json'], 0, '/bin/sh');
  assert.deepEqual(JSON.parse(out).items.map(i => i.category), ['protected', 'protected']);
  assert.deepEqual(f.ids('archive'), []);
});

test('Codex 查找顺序为显式 .mjs、PATH、Windows 随附最新版，找不到时给出提示', t => {
  const f = fixture(t, [thread('paper')]);
  const bin = join(f.dir, '路径 bin');
  mkdirSync(bin);
  f.env.PATH = bin;
  const candidate = join(bin, windows ? 'codex.exe' : 'codex');
  const via = join(f.dir, 'via.txt');
  // With no PATH directories other than the fixture, no real Codex can run.
  delete f.env.CHAT_TIDY_CODEX;
  assert.match(f.fail('scan'), /找不到 Codex 可执行文件/);
  if (windows) {
    // Copies of Node interpret the literal "app-server" argument as this fixture.
    writeFileSync(join(f.dir, 'app-server'), [
      "require('node:fs').writeFileSync('via.txt', process.execPath);",
      "process.argv.push('app-server');",
      'import(process.env.FAKE_MODULE);',
    ].join('\n'));
    f.env.FAKE_MODULE = new URL('./fixtures/fake-codex.mjs', import.meta.url).href;
    const bundled = join(f.dir, 'OpenAI', 'Codex', 'bin');
    const old = join(bundled, 'z-old', 'codex.exe');
    const latest = join(bundled, 'a-new', 'codex.exe');
    for (const target of [old, latest]) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(process.execPath, target);
    }
    utimesSync(old, 1000000000, 1000000000);
    assert.equal(f.scan().items.length, 1);
    assert.equal(readFileSync(via, 'utf8'), latest);
    renameSync(old, candidate);
  } else {
    f.env.FAKE_NODE = process.execPath;
    f.env.FAKE_SCRIPT = fake;
    writeFileSync(candidate, '#!/bin/sh\nprintf "%s" "$0" > via.txt\nexec "$FAKE_NODE" "$FAKE_SCRIPT" "$@"\n', { mode: 0o700 });
  }
  assert.equal(f.scan().items.length, 1);
  assert.equal(readFileSync(via, 'utf8'), candidate);
  f.env.CHAT_TIDY_CODEX = fake;
  writeFileSync(via, 'override');
  assert.equal(f.scan().items.length, 1);
  assert.equal(readFileSync(via, 'utf8'), 'override');
  assert.deepEqual(f.ids('archive'), []);
});

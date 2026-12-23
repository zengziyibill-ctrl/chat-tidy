#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const env = process.env;
const home = resolve(env.CHAT_TIDY_HOME || join(homedir(), '.chat-tidy'));
const codexHome = resolve(env.CODEX_HOME || join(homedir(), '.codex'));
const DAY = 86400;
const PIN_WARNING = '无法确认置顶状态，请手动核对置顶对话。';
const clientInfo = { name: 'chat-tidy', title: 'Chat Tidy', version: '0.1.0' };

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function clean(text) {
  return String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
}

function shortTitle(title) {
  return Array.from(title || '（无标题）').slice(0, 40).join('');
}

function csv(value, label) {
  const parts = value?.split(',').map(s => s.trim());
  check(parts?.every(s => s && s === clean(s)) && new Set(parts).size === parts.length,
    `${label} 需要用逗号分隔，不能留空或重复。`);
  return parts;
}

function numbers(value, allowed) {
  const parts = csv(value, '编号');
  check(parts.every(s => /^[1-9]\d*$/.test(s) && allowed.has(Number(s))),
    '编号非法，请使用清单中的可选编号。');
  return new Set(parts.map(Number));
}

// Local plans are immutable. The batches also serve as the per-plan success log.
function fileFor(folder, id) {
  check(typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id),
    folder === 'plans' ? '计划 ID 格式无效。' : '批次 ID 格式无效。');
  return join(home, folder, id + '.json');
}

function load(folder, id) {
  const file = fileFor(folder, id);
  const label = folder === 'plans' ? '计划' : '批次';
  check(existsSync(file), `${label}不存在。`);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  check(data?.[folder === 'plans' ? 'planId' : 'batchId'] === id && Array.isArray(data.items),
    `${label}记录无效。`);
  return data;
}

function save(record) {
  const folder = record.batchId ? 'batches' : 'plans';
  const file = fileFor(folder, record.batchId ?? record.planId);
  mkdirSync(join(home, folder), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temp, file);
}

function allBatches() {
  const dir = join(home, 'batches');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith('.json'))
    .map(f => load('batches', f.slice(0, -5)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function newBatch(planId) {
  return { batchId: randomUUID(), createdAt: new Date().toISOString(), planId, items: [] };
}

// Serialize writers so a second apply cannot race the first list/archive pair.
async function withWriter(action) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = join(home, 'writer.lock');
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(readFileSync(lock, 'utf8'));
    check(Number.isSafeInteger(pid) && pid > 0, '批次写入锁无效，请检查 writer.lock。');
    try {
      process.kill(pid, 0);
      throw new Error('另一项归档或恢复操作正在进行，请稍后重试。');
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
    unlinkSync(lock);
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  }
  try {
    await action();
  } finally {
    unlinkSync(lock);
  }
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function codexCommand() {
  const override = env.CHAT_TIDY_CODEX;
  if (override) return /\.mjs$/i.test(override) ? [process.execPath, override] : [override];
  const windows = process.platform === 'win32';
  for (const entry of (env.PATH || '').split(delimiter)) {
    if (!entry) continue;
    const file = resolve(entry.replace(/^"|"$/g, ''), windows ? 'codex.exe' : 'codex');
    if (executable(file)) return [file];
  }
  if (windows && env.LOCALAPPDATA) {
    const bin = join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    if (existsSync(bin)) {
      const files = readdirSync(bin).map(d => join(bin, d, 'codex.exe')).filter(executable);
      files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs || b.localeCompare(a));
      if (files.length) return [files[0]];
    }
  }
  throw new Error('找不到 Codex 可执行文件，请检查 PATH 或 CHAT_TIDY_CODEX。');
}

async function withServer(action) {
  const timeout = Number(env.CHAT_TIDY_TIMEOUT_MS ?? 30000);
  check(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2147483647, '请求超时时间无效。');
  const [file, ...args] = codexCommand();
  const child = spawn(file, [...args, 'app-server'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let serial = 0;
  let pending;
  let stopped;

  function stop(message) {
    stopped ??= new Error(message);
    pending?.reject(stopped);
  }
  child.on('error', err => stop(`无法启动 Codex app-server（${err.code}），请检查可执行文件。`));
  child.on('close', code => stop(`Codex app-server 提前退出（退出码 ${code}）。`));
  child.stdin.on('error', err => stop(`Codex app-server 输入管道已关闭（${err.code}）。`));
  lines.on('error', err => stop(`Codex app-server 输出中断（${err.code}）。`));
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!pending || message?.id !== pending.id || message.method) return;
    if (message.error) {
      const detail = clean(message.error.message ?? message.error).slice(0, 240);
      pending.reject(new Error(`${pending.method} 失败：${detail}`));
    } else if (Object.hasOwn(message, 'result')) {
      pending.resolve(message.result);
    }
  });

  function send(payload) {
    child.stdin.write(JSON.stringify(payload) + '\n');
  }

  // Keep one request in flight. Commit each successful mutation before sending the next.
  async function request(method, params) {
    if (stopped) throw stopped;
    const id = ++serial;
    const timer = setTimeout(() => stop(`Codex app-server 请求 ${method} 超时（${timeout} ms）。`), timeout);
    try {
      return await new Promise((resolve, reject) => {
        pending = { id, method, resolve, reject };
        send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }

  try {
    await request('initialize', { clientInfo, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    return await action(request);
  } finally {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill('SIGKILL'), 350);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
  }
}

async function listThreads(request, includeExec) {
  const threads = new Map();
  for (const exec of includeExec ? [false, true] : [false]) {
    let cursor = null;
    const seen = new Set();
    do {
      check(!seen.has(cursor), 'thread/list 返回了重复的分页游标。');
      seen.add(cursor);
      const page = await request('thread/list', {
        limit: 100, cursor, archived: false, useStateDbOnly: true, sortKey: 'updated_at',
        ...(exec ? { sourceKinds: ['exec'] } : {}),
      });
      check(Array.isArray(page?.data), 'thread/list 未返回有效的对话列表。');
      for (const thread of page.data) {
        check(typeof thread?.id === 'string' && thread.id && Number.isFinite(thread.updatedAt),
          'thread/list 对话缺少 ID 或更新时间。');
        if (!threads.has(thread.id)) {
          threads.set(thread.id, { ...thread, source: exec ? '后台任务' : '主对话' });
        }
      }
      cursor = page.nextCursor;
    } while (cursor != null && cursor !== '');
  }
  return threads;
}

const pinKeys = new Set([
  'pinned-thread-ids', 'app-server-pinned-thread-order-v1', 'unified-sidebar-pinned-order-v1',
]);

async function readPins() {
  const entries = new Set();
  const databaseIds = new Set();
  let known = false;
  try {
    const state = JSON.parse(readFileSync(join(codexHome, '.codex-global-state.json'), 'utf8'));
    const stack = [state];
    while (stack.length) {
      for (const [key, value] of Object.entries(stack.pop())) {
        if (pinKeys.has(key) && Array.isArray(value)) {
          known = true;
          for (const item of value) if (typeof item === 'string') entries.add(item);
        }
        if (value && typeof value === 'object') stack.push(value);
      }
    }
  } catch {
    // The state file may be absent or in the middle of an update.
  }
  const dbFile = join(codexHome, 'state_5.sqlite');
  if (existsSync(dbFile)) {
    let db;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(dbFile, { readOnly: true });
      const rows = db.prepare('SELECT id FROM threads WHERE is_pinned = 1').all();
      for (const row of rows) databaseIds.add(row.id);
      known = true;
    } catch {
      // Older Node versions and older Codex schemas may lack this source.
    } finally {
      db?.close();
    }
  }
  return {
    known,
    has(id) {
      if (databaseIds.has(id)) return true;
      for (const item of entries) if (item.includes(id)) return true;
      return false;
    },
  };
}

function protectedReason(thread, pins, now, excluded) {
  if (excluded?.has(thread.id) || thread.id === env.CODEX_THREAD_ID) return '当前对话或已明确排除';
  if (pins.has(thread.id)) return '已置顶';
  if (thread.status?.type === 'active') return '正在运行';
  if (now - thread.updatedAt < DAY) return '24 小时内有更新';
}

function looksLikeTest(title) {
  return /^(?:hi|hello|你好)[\s!！。.?？]*$/iu.test(title) ||
    /^(?:连通性测试|测试(?:一下)?|test)(?:$|[\s:：,，。.!！?？_#\-0-9])/iu.test(title);
}

function classify(thread, { pins, days, now, excluded }) {
  const { id, source, updatedAt } = thread;
  const title = clean(thread.name) || clean(thread.preview?.split(/[\r\n\u2028\u2029]/u)[0]);
  const item = { id, source, updatedAt, title: shortTitle(title) };
  const protect = protectedReason(thread, pins, now, excluded);
  if (protect) return { ...item, category: 'protected', reason: protect };

  const age = Math.floor((now - updatedAt) / DAY);
  let category = 'optional';
  let reason;
  if (thread.section) {
    reason = `属于分组「${clean(thread.section.name) || '未命名分组'}」`;
  } else if (!pins.known) {
    reason = '无法确认置顶状态';
  } else if (age >= days) {
    category = 'suggested';
    reason = `已闲置 ${age} 天`;
  } else if (looksLikeTest(title)) {
    category = 'suggested';
    reason = '标题像测试或问候，且已闲置满 24 小时';
  } else {
    reason = `闲置 ${age} 天，未满 ${days} 天`;
  }
  return { ...item, category, reason };
}

const labels = { suggested: '建议归档', optional: '可选', protected: '不动' };

function display(plan) {
  if (plan.warning) console.log('⚠️  ' + plan.warning);
  for (const [key, label] of Object.entries(labels)) {
    const rows = plan.items.filter(item => item.category === key);
    console.log(`\n${label}（${rows.length} 条）`);
    if (!rows.length) continue;
    console.log('编号\t来源\t标题\t理由');
    for (const item of rows) {
      console.log([item.number ?? '—', item.source, item.title, item.reason].join('\t'));
    }
  }
  console.log(`\nplanId: ${plan.planId}`);
}

async function scan(options) {
  const days = Number(options.days ?? 3);
  check(Number.isSafeInteger(days) && days > 0, '--days 必须为正整数。');
  const excluded = new Set(options.exclude === undefined ? [] : csv(options.exclude, '--exclude'));
  const includeExec = !!options['include-exec'];
  const threads = await withServer(request => listThreads(request, includeExec));
  const pins = await readPins();
  const now = Math.floor(Date.now() / 1000);
  const items = Array.from(threads.values(), t => classify(t, { pins, days, now, excluded }));

  // A parent archive also archives its children. Never recommend a known parent
  // more strongly than a child that would be included in the same operation.
  const byId = new Map(items.map(item => [item.id, item]));
  const rank = { suggested: 0, optional: 1, protected: 2 };
  for (const child of items) {
    let parent = byId.get(threads.get(child.id).parentThreadId);
    while (parent && rank[parent.category] < rank[child.category]) {
      parent.category = child.category;
      parent.reason = `会连带子任务（${child.reason}）`;
      parent = byId.get(threads.get(parent.id).parentThreadId);
    }
  }
  items.sort((a, b) => rank[a.category] - rank[b.category]);
  let number = 0;
  for (const item of items) if (item.category !== 'protected') item.number = ++number;
  const plan = {
    planId: randomUUID(), createdAt: new Date().toISOString(), days, includeExec,
    warning: pins.known ? undefined : PIN_WARNING, items,
  };
  save(plan);
  if (options.json) console.log(JSON.stringify(plan));
  else display(plan);
}

function selectPlan(options) {
  check(Boolean(options.suggested) !== (options.items !== undefined),
    '必须且只能选择 --suggested 或 --items。');
  const plan = load('plans', options.plan);
  const available = plan.items.filter(item => ['suggested', 'optional'].includes(item.category));
  const allowed = new Set(available.map(item => item.number));
  const selected = options.suggested ? null : numbers(options.items, allowed);
  const except = options.except === undefined ? new Set() : numbers(options.except, allowed);
  const items = available.filter(item => !except.has(item.number) &&
    (selected ? selected.has(item.number) : item.category === 'suggested'));
  return { plan, items };
}

function report(action, success, skipped, failed, batchId) {
  console.log(`${action}成功 ${success} 条，跳过 ${skipped} 条，失败 ${failed} 条。`);
  if (batchId) console.log(`batchId: ${batchId}`);
  if (failed) process.exitCode = 1;
}

async function apply({ plan, items }) {
  if (!items.length) return report('归档', 0, 0, 0);
  const directory = join(home, 'batches');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  accessSync(directory, constants.W_OK);
  const completed = new Set(allBatches().filter(b => b.planId === plan.planId)
    .flatMap(b => b.items.filter(i => i.source === 'codex').map(i => i.id)));
  const batch = newBatch(plan.planId);
  let failed = 0;
  let skipped = 0;
  await withServer(async request => {
    const current = await listThreads(request, plan.includeExec);
    const pins = await readPins();
    if (!pins.known) console.log('⚠️  ' + PIN_WARNING);
    const children = new Map();
    for (const thread of current.values()) {
      const parent = thread.parentThreadId;
      if (!parent) continue;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(thread.id);
    }

    function skipReason(item) {
      if (completed.has(item.id)) return '本计划已归档过';
      const thread = current.get(item.id);
      if (!thread) return '已不在列表';
      if (thread.updatedAt !== item.updatedAt) return '扫描后更新时间已变化';
      const reason = protectedReason(thread, pins, Math.floor(Date.now() / 1000));
      if (reason) return reason;
      if (!pins.known && !plan.warning) return '无法确认置顶状态，请重新扫描';
      if (item.category === 'suggested' && thread.section) return '现已加入分组';
      if (children.get(item.id)?.some(id => !archived.has(id))) return '会连带尚未归档的子任务';
    }

    const selected = new Map(items.map(item => [item.id, item]));
    const visited = new Set();
    const archived = new Set();
    async function archive(item) {
      if (visited.has(item.id)) return;
      visited.add(item.id);
      for (const id of children.get(item.id) ?? []) {
        if (selected.has(id)) await archive(selected.get(id));
      }
      const reason = skipReason(item);
      if (reason) {
        skipped++;
        console.log(`跳过 #${item.number} ${item.title}：${reason}`);
        return;
      }
      try {
        await request('thread/archive', { threadId: item.id });
      } catch (error) {
        failed++;
        console.error(`归档失败 #${item.number} ${item.title}：${error.message}`);
        return;
      }
      archived.add(item.id);
      batch.items.push({ source: 'codex', id: item.id, title: item.title, restored: false });
      save(batch);
      console.log(`已归档 #${item.number} ${item.title}`);
    }
    for (const item of items) await archive(item);
  });
  report('归档', batch.items.length, skipped, failed, batch.items.length ? batch.batchId : undefined);
}

function recordClaude(options) {
  check(options.file, '需要 --file 指定 Claude 记录文件。');
  const entries = JSON.parse(readFileSync(options.file, 'utf8').replace(/^\uFEFF/, ''));
  check(Array.isArray(entries) && entries.length > 0, 'Claude 记录必须是非空数组。');
  const batch = options.batch === undefined ? newBatch() : load('batches', options.batch);
  const seen = new Set(batch.items.filter(i => i.source === 'claude').map(i => i.id));
  for (const item of entries) {
    check(typeof item?.id === 'string' && item.id && item.id === clean(item.id) &&
      !item.id.includes(',') && typeof item.title === 'string' && clean(item.title),
    'Claude 条目需要有效的字符串 id 和 title。');
    check(!seen.has(item.id), '批次中存在重复的 Claude ID。');
    seen.add(item.id);
    batch.items.push({ source: 'claude', id: item.id, title: shortTitle(clean(item.title)), restored: false });
  }
  save(batch);
  console.log(`已记录 Claude 对话 ${entries.length} 条。\nbatchId: ${batch.batchId}`);
}

function history(json) {
  const summary = allBatches().map(({ batchId, createdAt, items }) => ({
    batchId, createdAt, count: items.length, restoredCount: items.filter(i => i.restored).length,
    restored: items.every(i => i.restored),
  }));
  if (json) return console.log(JSON.stringify(summary));
  if (!summary.length) return console.log('暂无归档批次。');
  console.log('批次\t时间\t条数\t恢复状态');
  for (const row of summary) {
    console.log([row.batchId, row.createdAt, row.count,
      row.restored ? '已全部恢复' : `已恢复 ${row.restoredCount}/${row.count}`].join('\t'));
  }
}

async function undo(options) {
  const batch = options.batch === undefined
    ? allBatches().find(b => b.items.some(i => !i.restored))
    : load('batches', options.batch);
  if (!batch) return console.log('没有尚待恢复的批次。');
  const indexed = batch.items.map((item, index) => ({ number: index + 1, item }));
  const selection = options.items === undefined
    ? null
    : numbers(options.items, new Set(indexed.map(i => i.number)));
  const selected = indexed.filter(({ number }) => !selection || selection.has(number));
  const pending = selected.filter(({ item }) => !item.restored);
  const codex = pending.filter(({ item }) => item.source === 'codex');
  const claude = pending.filter(({ item }) => item.source === 'claude');
  let failed = 0;
  if (claude.length) {
    console.log(`以下 ${claude.length} 条 Claude 对话待用 unarchive_session 恢复，成功后再用 mark-restored 标记：`);
    for (const { number, item } of claude) console.log(`#${number}\t${item.id}\t${item.title}`);
  }
  if (codex.length) {
    await withServer(async request => {
      for (const { number, item } of codex) {
        try {
          await request('thread/unarchive', { threadId: item.id });
        } catch (error) {
          failed++;
          console.error(`恢复失败 #${number} ${item.title}：${error.message}`);
          continue;
        }
        item.restored = true;
        save(batch);
        console.log(`已恢复 #${number} ${item.title}`);
      }
    });
  }
  report('Codex 恢复', codex.length - failed, selected.length - pending.length, failed, batch.batchId);
}

function markRestored(options) {
  const ids = csv(options.ids, '--ids');
  const batch = load('batches', options.batch);
  const claude = new Map(batch.items.filter(i => i.source === 'claude').map(i => [i.id, i]));
  check(ids.every(id => claude.has(id)), '所选 ID 必须全部属于本批次的 Claude 对话。');
  for (const id of ids) claude.get(id).restored = true;
  save(batch);
  console.log(`已标记 ${ids.length} 条 Claude 对话为已恢复。`);
}

async function main([command, ...args]) {
  const flag = { type: 'boolean' };
  const value = { type: 'string' };
  const commands = {
    scan: { days: value, 'include-exec': flag, exclude: value, json: flag },
    apply: { plan: value, suggested: flag, items: value, except: value },
    'record-claude': { file: value, batch: value },
    history: { json: flag },
    undo: { batch: value, items: value },
    'mark-restored': { batch: value, ids: value },
  };
  check(Object.hasOwn(commands, command), '请指定命令：' + Object.keys(commands).join('、'));
  const { values, tokens } = parseArgs({ args, options: commands[command], tokens: true });
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name);
  check(new Set(flags).size === flags.length, '同一选项不能重复传入。');
  switch (command) {
    case 'scan': return scan(values);
    case 'history': return history(values.json);
    case 'apply': {
      const selected = selectPlan(values);
      return withWriter(() => apply(selected));
    }
    case 'record-claude': return withWriter(() => recordClaude(values));
    case 'undo': return withWriter(() => undo(values));
    case 'mark-restored': return withWriter(() => markRestored(values));
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error('Chat Tidy：' + clean(error.message));
  process.exitCode = 1;
}

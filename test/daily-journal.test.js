import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DailyJournal, JOURNAL_ENTRY_MAX, localStamp } from '../lib/core/daily-journal.js';
import { HostRuntime } from '../lib/host/runtime.js';
import { registerWebApi, ROUTE_BASE } from '../lib/host/web-api.js';
import {
  createJournalAppendTool,
  createJournalReadTool,
  createJournalSearchTool,
} from '../lib/host/tools.js';

// J 系列：每日日志（只追加、不注入、可回看）。
// 关键约束：只追加 / 同日同内容去重 / 绝不进 prompt。

const WS = 'C:\\ws\\a';
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-journal-'));
const makeJournal = (clock = { t: new Date('2026-12-04T09:30:00').getTime() }) => {
  const rootDir = tmpRoot();
  const journal = new DailyJournal({ rootDir, now: () => clock.t });
  return { journal, rootDir, clock };
};

test('J1 追加一条，按本地日期落到当天文件', () => {
  const { journal, rootDir } = makeJournal();
  const result = journal.append({ workspaceId: WS, text: '迁移了知识库面板', source: 'manual' });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'appended');
  assert.equal(result.date, '2026-12-04');

  const text = journal.readDay(WS, '2026-12-04').text;
  assert.match(text, /^# 2026-12-04/m);
  assert.match(text, /- 09:30 \[manual\] 迁移了知识库面板/);
  // 确实落在磁盘上（不是内存态）
  assert.ok(fs.existsSync(rootDir));
});

test('J2 同一天同一内容重复追加会被去重（只追加不重复）', () => {
  const { journal } = makeJournal();
  journal.append({ workspaceId: WS, text: '同一句话' });
  const second = journal.append({ workspaceId: WS, text: '同一句话' });

  assert.equal(second.code, 'deduped');
  assert.equal(second.deduped, true);
  const lines = journal.readDay(WS, '2026-12-04').text.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(lines.length, 1);
});

test('J3 跨天各写各的文件，days() 新到旧', () => {
  const clock = { t: new Date('2026-12-03T20:00:00').getTime() };
  const { journal } = makeJournal(clock);
  journal.append({ workspaceId: WS, text: '昨天的' });

  clock.t = new Date('2026-12-04T08:00:00').getTime();
  journal.append({ workspaceId: WS, text: '今天的' });

  const days = journal.days(WS);
  assert.deepEqual(days.map((d) => d.date), ['2026-12-04', '2026-12-03']);
  assert.match(journal.readDay(WS, '2026-12-03').text, /昨天的/);
  assert.match(journal.readDay(WS, '2026-12-04').text, /今天的/);
});

test('J4 检索跨所有日期，命中返回日期 + 行', () => {
  const clock = { t: new Date('2026-12-01T10:00:00').getTime() };
  const { journal } = makeJournal(clock);
  journal.append({ workspaceId: WS, text: '排查登录超时问题' });
  clock.t = new Date('2026-12-02T10:00:00').getTime();
  journal.append({ workspaceId: WS, text: '修好了发布脚本' });

  const hit = journal.search({ workspaceId: WS, query: '登录' });
  assert.equal(hit.ok, true);
  assert.equal(hit.items.length, 1);
  assert.equal(hit.items[0].date, '2026-12-01');
  assert.match(hit.items[0].line, /排查登录超时问题/);

  assert.equal(journal.search({ workspaceId: WS, query: '不存在的东西' }).items.length, 0);
});

test('J5 超长内容截断到上限，空内容拒绝', () => {
  const { journal } = makeJournal();
  const long = 'x'.repeat(JOURNAL_ENTRY_MAX + 500);
  journal.append({ workspaceId: WS, text: long });

  const text = journal.readDay(WS, '2026-12-04').text;
  const line = text.split('\n').find((l) => l.startsWith('- '));
  assert.ok(line.length <= JOURNAL_ENTRY_MAX + 20, `行太长: ${line.length}`);

  assert.equal(journal.append({ workspaceId: WS, text: '   ' }).code, 'empty_text');
});

test('J6 工作区互相隔离', () => {
  const { journal } = makeJournal();
  journal.append({ workspaceId: 'C:\\ws\\a', text: 'A 的日志' });
  journal.append({ workspaceId: 'C:\\ws\\b', text: 'B 的日志' });

  assert.match(journal.readDay('C:\\ws\\a', '2026-12-04').text, /A 的日志/);
  assert.doesNotMatch(journal.readDay('C:\\ws\\a', '2026-12-04').text, /B 的日志/);
});

test('J7 prune 删掉超过保留期的旧文件', () => {
  const clock = { t: new Date('2026-12-01T10:00:00').getTime() };
  const { journal } = makeJournal(clock);
  journal.append({ workspaceId: WS, text: '很旧的（12-01）' });

  clock.t = new Date('2026-12-04T12:00:00').getTime();
  journal.append({ workspaceId: WS, text: '今天的（12-04）' });

  // 保留 2 天：cutoff = 12-03，12-01 应被删，12-04 保留。
  const removed = journal.prune(WS, 2);
  assert.equal(removed, 1);
  assert.deepEqual(journal.days(WS).map((d) => d.date), ['2026-12-04']);
});

test('J8 每日日志绝不进入 prompt 注入', () => {
  const rootDir = tmpRoot();
  const runtime = new HostRuntime({ rootDir, workspaceId: WS, adapter: null });
  runtime.journal.append({ workspaceId: WS, text: '日志里独有的句子：青色鲸鱼。' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: WS, text: '端口用 11434' });

  const text = runtime.workspaceMemoryText(WS);
  assert.match(text, /端口用 11434/);
  assert.equal(/青色鲸鱼/.test(text), false, '日志不能进注入');
});

test('J9 runtime.noteJournal 出错不抛（日志失败不影响主流程）', () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: WS, adapter: null });
  runtime.journal = {
    append() {
      throw new Error('磁盘炸了');
    },
  };
  const result = runtime.noteJournal(WS, '随便一条');
  assert.equal(result.ok, false);
  assert.ok(runtime.diagnostics.some((line) => line.includes('journal.append')));
});

test('J10 三个工具的文案与行为', async () => {
  const { journal } = makeJournal();
  const runtime = { journal, diagnostics: [] };

  const appendTool = createJournalAppendTool(runtime);
  const appended = await appendTool.execute({ text: '用工具记了一条', workspace: WS }, {});
  assert.match(appended, /已记入 2026-12-04 的日志/);

  const readTool = createJournalReadTool(runtime);
  const read = await readTool.execute({ workspace: WS }, {});
  assert.match(read, /有日志的日期/);
  assert.match(read, /用工具记了一条/);

  const searchTool = createJournalSearchTool(runtime);
  const found = await searchTool.execute({ query: '工具', workspace: WS }, {});
  assert.match(found, /命中 1 条/);

  const missing = await searchTool.execute({ query: '不存在的词', workspace: WS }, {});
  assert.match(missing, /没有找到/);
});

test('J11 没有 workspace 时三个工具都明确拒绝', async () => {
  const runtime = { journal: new DailyJournal({ rootDir: tmpRoot() }), diagnostics: [] };
  for (const tool of [createJournalAppendTool(runtime), createJournalReadTool(runtime), createJournalSearchTool(runtime)]) {
    const text = await tool.execute({ text: 'x', query: 'x' }, {});
    assert.match(text, /workspace/);
  }
});

test('J12 Web API：GET /journal 与 POST /journal/append', async () => {
  const rootDir = tmpRoot();
  const runtime = new HostRuntime({
    rootDir,
    workspaceId: WS,
    adapter: { probeEngine: async () => ({ installed: false, models: [], slots: [] }) },
  });
  const routes = [];
  registerWebApi({
    runtime,
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  });
  const route = routes[0];
  const call = async (method, url, body) => {
    const res = {
      statusCode: 0,
      payload: '',
      writeHead(s) {
        this.statusCode = s;
      },
      end(c) {
        this.payload = c === undefined ? '' : String(c);
      },
      json() {
        return JSON.parse(this.payload);
      },
    };
    const chunks = body ? [Buffer.from(JSON.stringify(body), 'utf8')] : [];
    await route.handler(
      {
        method,
        url,
        async *[Symbol.asyncIterator]() {
          for (const c of chunks) yield c;
        },
      },
      res,
    );
    return res;
  };

  const write = await call('POST', `${ROUTE_BASE}/journal/append`, { text: '从面板记的' });
  assert.equal(write.statusCode, 200);

  const list = await call('GET', `${ROUTE_BASE}/journal`);
  assert.equal(list.statusCode, 200);
  const payload = list.json().result;
  assert.equal(payload.days.length, 1);
  assert.match(payload.text, /从面板记的/);
});

test('J13 localStamp 用本地时间（跨日边界）', () => {
  // 本地时间 2026-12-04 00:05 不应被算成前一天
  const ms = new Date(2026, 11, 4, 0, 5).getTime();
  const stamp = localStamp(ms);
  assert.equal(stamp.date, '2026-12-04');
  assert.equal(stamp.time, '00:05');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RecordStore, RECORD_LIMITS, parseLinks, localStamp } from '../lib/core/record-store.js';
import { HostRuntime } from '../lib/host/runtime.js';
import { registerWebApi, ROUTE_BASE } from '../lib/host/web-api.js';
import {
  createRecordLogAppendTool,
  createRecordLogReadTool,
  createRecordLogSearchTool,
  createRecordNoteWriteTool,
  createRecordNoteReadTool,
  createRecordNoteSearchTool,
} from '../lib/host/tools.js';

// R 系列：记录（日志 + 笔记），只有工作区层。
// 硬约束：① 没有共享层 ② 日志只追加 ③ 正文/日志永不注入，只注入笔记标题索引

const WS = 'C:\\ws\\a';
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-record-'));
const makeStore = (clock = { t: new Date('2026-12-04T09:30:00').getTime() }) => {
  const rootDir = tmpRoot();
  return { store: new RecordStore({ rootDir, now: () => clock.t }), rootDir, clock };
};

// ---------------------------------------------------------------- 日志

test('R1 追加日志：按本地日期落文件，带时间与来源', () => {
  const { store } = makeStore();
  const r = store.appendLog({ workspaceId: WS, text: '修好了发布脚本', source: 'model' });

  assert.equal(r.ok, true);
  assert.equal(r.code, 'appended');
  assert.equal(r.date, '2026-12-04');
  const text = store.readLog(WS, '2026-12-04').text;
  assert.match(text, /^# 2026-12-04/m);
  assert.match(text, /- 09:30 \[model\] 修好了发布脚本/);
});

test('R2 日志只追加 + 同日同内容去重', () => {
  const { store } = makeStore();
  store.appendLog({ workspaceId: WS, text: '同一条' });
  const second = store.appendLog({ workspaceId: WS, text: '同一条' });
  assert.equal(second.code, 'deduped');

  const lines = store.readLog(WS).text.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(lines.length, 1);
});

test('R3 日志支持补记指定日期', () => {
  const { store } = makeStore();
  const at = new Date(2026, 11, 1, 14, 5).getTime();
  const r = store.appendLog({ workspaceId: WS, text: '补记那天的活', at });
  assert.equal(r.date, '2026-12-01');
  assert.match(store.readLog(WS, '2026-12-01').text, /14:05/);
});

test('R4 超过保留期的日子被标 stale（提示该蒸馏了）', () => {
  const clock = { t: new Date('2026-11-01T10:00:00').getTime() };
  const { store } = makeStore(clock);
  store.appendLog({ workspaceId: WS, text: '很旧的一条' });

  clock.t = new Date('2026-12-04T10:00:00').getTime();
  store.appendLog({ workspaceId: WS, text: '今天的一条' });

  const days = store.logDays(WS);
  const old = days.find((d) => d.date === '2026-11-01');
  assert.equal(old.stale, true);
});

test('R5 日志检索跨天', () => {
  const clock = { t: new Date('2026-12-01T10:00:00').getTime() };
  const { store } = makeStore(clock);
  store.appendLog({ workspaceId: WS, text: '排查登录超时' });
  clock.t = new Date('2026-12-03T10:00:00').getTime();
  store.appendLog({ workspaceId: WS, text: '写了发布脚本' });

  const hit = store.searchLog({ workspaceId: WS, query: '登录' });
  assert.equal(hit.items.length, 1);
  assert.equal(hit.items[0].date, '2026-12-01');
});

test('R6 pruneLogs 删掉早于指定日期的日志', () => {
  const clock = { t: new Date('2026-12-01T10:00:00').getTime() };
  const { store } = makeStore(clock);
  store.appendLog({ workspaceId: WS, text: '旧的' });
  clock.t = new Date('2026-12-04T10:00:00').getTime();
  store.appendLog({ workspaceId: WS, text: '新的' });

  assert.equal(store.pruneLogs(WS, '2026-12-03'), 1);
  assert.deepEqual(store.logDays(WS).map((d) => d.date), ['2026-12-04']);
});

// ---------------------------------------------------------------- 笔记

test('R7 笔记：创建 / 读 / 更新归档旧版本', () => {
  const { store } = makeStore();
  const created = store.writeNote({ workspaceId: WS, title: '发布流程', body: 'v1', tags: ['release'] });
  assert.equal(created.code, 'created');
  assert.deepEqual(created.note.tags, ['release']);

  const updated = store.writeNote({ workspaceId: WS, id: created.note.id, title: '发布流程', body: 'v2' });
  assert.equal(updated.code, 'updated');
  assert.equal(updated.note.versions, 2);
  assert.equal(store.readNote(WS, created.note.id).note.body, 'v2');

  const versions = store.versions(WS, created.note.id);
  assert.equal(versions.length, 1);
  assert.equal(store.readVersion(WS, created.note.id, versions[0]).body, 'v1');
});

test('R8 同工作区标题唯一；[[互链]] 被解析', () => {
  const { store } = makeStore();
  store.writeNote({ workspaceId: WS, title: '发布流程', body: '见 [[回滚流程]]' });
  const dup = store.writeNote({ workspaceId: WS, title: '发布流程', body: 'x' });
  assert.equal(dup.code, 'title_exists');

  const note = store.listNotes(WS)[0];
  assert.deepEqual(note.links, ['回滚流程']);
  assert.deepEqual(parseLinks('[[A]] 和 [[B]]，重复 [[A]]'), ['A', 'B']);
});

test('R9 笔记正文超限直接拒绝', () => {
  const { store } = makeStore();
  const huge = 'x'.repeat(RECORD_LIMITS.noteBody + 1);
  const r = store.writeNote({ workspaceId: WS, title: '太大', body: huge });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'body_too_large');
});

test('R10 笔记检索覆盖标题/标签/正文', () => {
  const { store } = makeStore();
  store.writeNote({ workspaceId: WS, title: '发布流程', body: '跑 node --test', tags: ['ci'] });
  store.writeNote({ workspaceId: WS, title: '回滚流程', body: 'git revert' });

  assert.equal(store.searchNotes({ workspaceId: WS, query: 'node --test' }).total, 1);
  assert.equal(store.searchNotes({ workspaceId: WS, query: 'ci' }).total, 1);
  assert.equal(store.searchNotes({ workspaceId: WS, query: '完全无关' }).total, 0);
});

// ---------------------------------------------------------------- 注入与隔离

test('R11 只注入笔记标题索引；日志和笔记正文都不进注入', () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: WS, adapter: null });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: WS, text: '端口用 11434' });
  runtime.record.appendLog({ workspaceId: WS, text: '日志里独有的句子：蓝色鲸鱼。' });
  runtime.record.writeNote({ workspaceId: WS, title: '发布流程', body: '正文里独有的句子：紫色海豚。' });

  const text = runtime.workspaceMemoryText(WS);
  assert.match(text, /端口用 11434/);
  assert.match(text, /## 记录（1 篇/);
  assert.match(text, /- 发布流程/);
  assert.equal(/蓝色鲸鱼/.test(text), false, '日志不进注入');
  assert.equal(/紫色海豚/.test(text), false, '笔记正文不进注入');
});

test('R12 记录**没有共享层**：全局注入里不出现记录索引', () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: WS, adapter: null });
  runtime.record.writeNote({ workspaceId: WS, title: '某篇笔记', body: 'x' });

  const globalText = runtime.memoryText();
  assert.equal(/记录/.test(globalText), false, '全局 section 只放记忆');
});

test('R13 工作区之间互相隔离', () => {
  const { store } = makeStore();
  store.writeNote({ workspaceId: 'C:\\ws\\a', title: 'A 的笔记', body: 'a' });
  store.writeNote({ workspaceId: 'C:\\ws\\b', title: 'B 的笔记', body: 'b' });

  assert.equal(store.listNotes('C:\\ws\\a').length, 1);
  assert.equal(store.listNotes('C:\\ws\\a')[0].title, 'A 的笔记');
});

// ---------------------------------------------------------------- 工具

test('R14 六个工具的落点与文案', async () => {
  const { store } = makeStore();
  const runtime = { record: store, diagnostics: [] };

  const logAppend = createRecordLogAppendTool(runtime);
  assert.match(await logAppend.execute({ text: '用工具记了一条', workspace: WS }, {}), /已记入 2026-12-04/);

  const logRead = createRecordLogReadTool(runtime);
  assert.match(await logRead.execute({ workspace: WS }, {}), /用工具记了一条/);

  const logSearch = createRecordLogSearchTool(runtime);
  assert.match(await logSearch.execute({ query: '工具', workspace: WS }, {}), /命中 1 条/);

  const noteWrite = createRecordNoteWriteTool(runtime);
  const created = await noteWrite.execute({ title: '用工具写的笔记', body: '正文', workspace: WS }, {});
  assert.match(created, /已创建笔记/);
  const id = store.listNotes(WS)[0].id;

  const noteRead = createRecordNoteReadTool(runtime);
  assert.match(await noteRead.execute({ id, workspace: WS }, {}), /正文/);

  const noteSearch = createRecordNoteSearchTool(runtime);
  assert.match(await noteSearch.execute({ query: '正文', workspace: WS }, {}), /命中 1 篇/);
});

test('R15 缺 workspace 时六个工具都明确拒绝', async () => {
  const { store } = makeStore();
  const runtime = { record: store, diagnostics: [] };
  const tools = [
    createRecordLogAppendTool(runtime),
    createRecordLogReadTool(runtime),
    createRecordLogSearchTool(runtime),
    createRecordNoteWriteTool(runtime),
    createRecordNoteReadTool(runtime),
    createRecordNoteSearchTool(runtime),
  ];
  for (const tool of tools) {
    const text = await tool.execute({ text: 'x', query: 'x', title: 'x', id: 'x' }, {});
    assert.match(text, /workspace/);
  }
});

test('R16 工具描述写明“不是每轮都写”', () => {
  const { store } = makeStore();
  const runtime = { record: store, diagnostics: [] };
  const desc = createRecordLogAppendTool(runtime).description;
  assert.match(desc, /REAL work/i);
  assert.match(desc, /Skip pure Q&A/i);
  assert.match(desc, /Never record search results/i);
});

// ---------------------------------------------------------------- Web API

test('R17 Web API：/record 列表 + 写笔记 + 追加日志 + 删笔记', async () => {
  const runtime = new HostRuntime({
    rootDir: tmpRoot(),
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

  const writeNote = await call('POST', `${ROUTE_BASE}/record/note`, { title: '面板写的', body: '正文' });
  assert.equal(writeNote.statusCode, 200);
  const noteId = writeNote.json().result.note.id;

  const appendLog = await call('POST', `${ROUTE_BASE}/record/log`, { text: '面板记的日志' });
  assert.equal(appendLog.statusCode, 200);

  const list = await call('GET', `${ROUTE_BASE}/record`);
  assert.equal(list.statusCode, 200);
  const payload = list.json().result;
  assert.equal(payload.notes.length, 1);
  assert.match(payload.logText, /面板记的日志/);

  const noConfirm = await call('POST', `${ROUTE_BASE}/record/note/remove`, { id: noteId });
  assert.equal(noConfirm.statusCode, 400);

  const removed = await call('POST', `${ROUTE_BASE}/record/note/remove`, { id: noteId, confirm: true });
  assert.equal(removed.statusCode, 200);
});

test('R18 localStamp 用本地时间（跨日边界不错位）', () => {
  const stamp = localStamp(new Date(2026, 11, 4, 0, 5).getTime());
  assert.equal(stamp.date, '2026-12-04');
  assert.equal(stamp.time, '00:05');
});

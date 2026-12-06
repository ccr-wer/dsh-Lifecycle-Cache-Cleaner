import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { NoteStore, NOTE_LIMIT, localStamp } from '../lib/core/note-store.js';
import { HostRuntime } from '../lib/host/runtime.js';
import { registerWebApi, ROUTE_BASE } from '../lib/host/web-api.js';
import { createNoteReadTool, createNoteWriteTool } from '../lib/host/tools.js';

// N 系列：工作区笔记（简化后唯一的一套）。
// 硬约束：每工作区一个文件 / 正文永不注入 / 无共享 / 无日志 / 无版本 / 无互链。

const WS = 'C:\\ws\\note';
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-note-'));
const makeStore = () => new NoteStore({ rootDir: tmpRoot() });

test('N1 追加一节带本地时间戳，再追加不覆盖', () => {
  const store = makeStore();
  assert.equal(store.write(WS, '第一条').code, 'append');
  assert.equal(store.write(WS, '第二条').code, 'append');
  const text = store.read(WS).text;
  assert.match(text, /## \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.match(text, /第一条/);
  assert.match(text, /第二条/);
  assert.ok(text.indexOf('第一条') < text.indexOf('第二条'));
});

test('N2 replace 覆盖全文', () => {
  const store = makeStore();
  store.write(WS, '旧的');
  store.write(WS, '新的', { mode: 'replace' });
  const text = store.read(WS).text;
  assert.match(text, /新的/);
  assert.equal(/旧的/.test(text), false);
});

test('N3 空笔记返回空串，不是错误', () => {
  const store = makeStore();
  const result = store.read('C:\\never');
  assert.equal(result.ok, true);
  assert.equal(result.text, '');
});

test('N4 超限拒绝、空文本拒绝', () => {
  const store = makeStore();
  assert.equal(store.write(WS, 'x'.repeat(NOTE_LIMIT + 1)).code, 'too_large');
  assert.equal(store.write(WS, '   ').code, 'empty_text');
});

test('N5 工作区隔离', () => {
  const store = makeStore();
  store.write('C:\\ws\\a', 'A 的笔记');
  store.write('C:\\ws\\b', 'B 的笔记');
  assert.match(store.read('C:\\ws\\a').text, /A 的笔记/);
  assert.equal(/B 的笔记/.test(store.read('C:\\ws\\a').text), false);
});

test('N6 笔记正文永不注入 prompt', () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: WS, adapter: null });
  runtime.notes.write(WS, '笔记里独有的句子：荧光水母。');
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: WS, text: '端口用 11434' });

  const text = runtime.workspaceMemoryText(WS);
  assert.match(text, /端口用 11434/);
  assert.equal(/荧光水母/.test(text), false, '笔记正文不能进注入');
  assert.equal(/## 笔记/.test(text), false, '也不该有笔记标题索引');
});

test('N7 没有共享层、没有日志、没有版本、没有互链', () => {
  const store = makeStore();
  for (const name of ['propose', 'acceptPending', 'pendingList', 'appendLog', 'searchLog', 'writeNote', 'versions']) {
    assert.equal(typeof store[name], 'undefined', `不该有 ${name}`);
  }
  // 写进去的 [[链接]] 只是普通文本，不解析
  store.write(WS, '见 [[某篇]]');
  assert.match(store.read(WS).text, /\[\[某篇\]\]/);
});

test('N8 两个工具的文案与行为', async () => {
  const runtime = { notes: makeStore(), diagnostics: [] };

  const writeTool = createNoteWriteTool(runtime);
  assert.match(await writeTool.execute({ text: '工具写的', workspace: WS }, {}), /已追加到笔记/);
  assert.match(await writeTool.execute({ text: '全文', workspace: WS, mode: 'replace' }, {}), /已覆盖笔记/);

  const readTool = createNoteReadTool(runtime);
  assert.match(await readTool.execute({ workspace: WS }, {}), /全文/);

  const empty = await readTool.execute({ workspace: 'C:\\never' }, {});
  assert.match(empty, /还没有笔记/);
});

test('N9 缺 workspace 时两个工具都拒绝', async () => {
  const runtime = { notes: makeStore(), diagnostics: [] };
  for (const tool of [createNoteReadTool(runtime), createNoteWriteTool(runtime)]) {
    assert.match(await tool.execute({ text: 'x' }, {}), /workspace/);
  }
});

test('N10 Web API：GET /note 与 POST /note', async () => {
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

  const write = await call('POST', `${ROUTE_BASE}/note`, { text: '从面板写的', workspaceId: WS });
  assert.equal(write.statusCode, 200);

  const read = await call('GET', `${ROUTE_BASE}/note?workspace=${encodeURIComponent(WS)}`);
  assert.equal(read.statusCode, 200);
  assert.match(read.json().result.text, /从面板写的/);

  const bad = await call('POST', `${ROUTE_BASE}/note`, { text: '', workspaceId: WS });
  assert.equal(bad.statusCode, 400);
});

test('N11 localStamp 用本地时间（跨日边界不错位）', () => {
  const stamp = localStamp(new Date(2026, 11, 4, 0, 5).getTime());
  assert.equal(stamp.date, '2026-12-04');
  assert.equal(stamp.time, '00:05');
});

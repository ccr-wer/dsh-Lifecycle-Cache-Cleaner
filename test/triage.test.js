import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HostRuntime } from '../lib/host/runtime.js';
import {
  createRememberMemoryTool,
  createRecordLogAppendTool,
  createRecordNoteWriteTool,
} from '../lib/host/tools.js';

// T 系列：分流硬规则（docs/TRIAGE.md）。
// 三层互斥：不遵守就做错事 → 记忆；发生过什么 → 日志；要查时能查到 → 笔记。

const WS = 'C:\\ws\\triage';
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-triage-'));

const makeRuntime = () => new HostRuntime({ rootDir: tmpRoot(), workspaceId: WS, adapter: null });

test('T1 记忆工具描述含「不知道就会做错事」判据', () => {
  const tool = createRememberMemoryTool(makeRuntime());
  assert.match(tool.description, /not knowing this would make you do the wrong thing/i);
  assert.match(tool.description, /record_note_write/);
  assert.match(tool.description, /record_log_append/);
});

test('T2 日志工具描述含「按时间回看」判据', () => {
  const tool = createRecordLogAppendTool(makeRuntime());
  assert.match(tool.description, /look up later by time/i);
  assert.match(tool.description, /memory/);
  assert.match(tool.description, /record_note_write/);
});

test('T3 笔记工具描述含「从日志蒸馏、不凭空写」判据', () => {
  const tool = createRecordNoteWriteTool(makeRuntime());
  assert.match(tool.description, /distill notes from the logs, do not invent them/i);
  assert.match(tool.description, /memory/);
  assert.match(tool.description, /record_log_append/);
});

test('T4 三层都不接受空内容', async () => {
  const runtime = makeRuntime();

  const mem = await createRememberMemoryTool(runtime).execute({ text: '   ', scope: 'workspace', workspace: WS }, {});
  assert.match(mem, /未写入|为空/);

  const log = await createRecordLogAppendTool(runtime).execute({ text: '', workspace: WS }, {});
  assert.match(log, /未记录|为空/);

  const note = await createRecordNoteWriteTool(runtime).execute({ title: '', body: 'x', workspace: WS }, {});
  assert.match(note, /未写入|为空/);
});

test('T5 记录层没有共享入口', () => {
  const runtime = makeRuntime();
  // 记录存储不暴露任何 acceptPending / propose 之类的共享入口
  assert.equal(typeof runtime.record.propose, 'undefined');
  assert.equal(typeof runtime.record.acceptPending, 'undefined');
  assert.equal(typeof runtime.record.pendingList, 'undefined');
  // 全局注入里不会出现记录索引（只有记忆）
  runtime.record.writeNote({ workspaceId: WS, title: '某篇笔记', body: 'x' });
  assert.equal(/记录（/.test(runtime.memoryText()), false);
});

test('T6 同一件事可分三层写且内容不重复（发布场景）', async () => {
  const runtime = makeRuntime();

  // 记忆：结论
  await createRememberMemoryTool(runtime).execute(
    { text: '发布前必须全绿才发', scope: 'workspace', workspace: WS },
    {},
  );
  // 笔 记：步骤
  await createRecordNoteWriteTool(runtime).execute(
    { title: '发布流程', body: '1. node --check\n2. node --test\n3. npm pack', workspace: WS },
    {},
  );
  // 日志：本次经过
  await createRecordLogAppendTool(runtime).execute(
    { text: '这次发布忘了打 tag，返工一次', workspace: WS },
    {},
  );

  const entries = runtime.memory.list({ scope: 'workspace', workspaceId: WS });
  assert.equal(entries.length, 1);
  assert.match(entries[0].text, /全绿/);

  const notes = runtime.record.listNotes(WS);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].title, '发布流程');

  const log = runtime.record.readLog(WS);
  assert.match(log.text, /忘了打 tag/);

  // 互不重复：记忆里没有步骤，笔记里没有时间线
  assert.equal(/node --test/.test(entries[0].text), false);
  assert.equal(/忘了打 tag/.test(notes[0].body ?? ''), false);
});

test('T7 分流规则文档存在且含三层定义', () => {
  const doc = fs.readFileSync(path.join(process.cwd(), 'docs', 'TRIAGE.md'), 'utf8');
  assert.match(doc, /不遵守就会做错事 → 记忆/);
  assert.match(doc, /发生过什么 → 日志/);
  assert.match(doc, /要查时能查到 → 笔记/);
  assert.match(doc, /拒写清单/);
});

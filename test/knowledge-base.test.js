import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { KnowledgeBase, KB_LIMITS, parseLinks, SHARED_WORKSPACE } from '../lib/core/knowledge-base.js';
import { HostRuntime } from '../lib/host/runtime.js';
import { createKnowledgeWriteTool, createKnowledgeSearchTool, createKnowledgeReadTool } from '../lib/host/tools.js';

// KB 系列：工作区知识库（长文档 + 互链 + 版本历史）。
// 关键约束：正文永不自动注入，只注入标题索引。

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-kb-'));
const makeKb = () => {
  const rootDir = tmpRoot();
  let clock = 1_700_000_000_000;
  const kb = new KnowledgeBase({ rootDir, now: () => (clock += 1000) });
  return { kb, rootDir };
};
const WS = 'C:\\ws\\a';

test('KB1 创建文档、列索引、读全文', () => {
  const { kb } = makeKb();
  const created = kb.write({ workspaceId: WS, title: '发布流程', body: '第一步跑测试。', tags: ['release'] });
  assert.equal(created.ok, true);
  assert.equal(created.code, 'created');

  const list = kb.list(WS);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, '发布流程');

  const read = kb.read(WS, created.doc.id);
  assert.equal(read.ok, true);
  assert.equal(read.doc.body, '第一步跑测试。');
  assert.deepEqual(read.doc.tags, ['release']);
});

test('KB2 同一工作区标题唯一：重名拒绝，并给出已有 id', () => {
  const { kb } = makeKb();
  const first = kb.write({ workspaceId: WS, title: '发布流程', body: 'a' });
  const dup = kb.write({ workspaceId: WS, title: '发布流程', body: 'b' });

  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'title_exists');
  assert.equal(dup.id, first.doc.id);
  assert.equal(kb.list(WS).length, 1);
});

test('KB3 更新时旧正文进历史，版本号递增', () => {
  const { kb } = makeKb();
  const created = kb.write({ workspaceId: WS, title: '发布流程', body: 'v1' });
  const updated = kb.write({ workspaceId: WS, id: created.doc.id, title: '发布流程', body: 'v2' });

  assert.equal(updated.code, 'updated');
  assert.equal(updated.doc.versions, 2);
  assert.equal(kb.read(WS, created.doc.id).doc.body, 'v2');

  const versions = kb.versions(WS, created.doc.id);
  assert.equal(versions.length, 1, '应归档一份旧正文');
  assert.equal(kb.readVersion(WS, created.doc.id, versions[0]).body, 'v1');
});

test('KB4 历史版本只保留最近 maxVersions 个', () => {
  const { kb } = makeKb();
  const created = kb.write({ workspaceId: WS, title: '长文档', body: 'v0' });
  for (let i = 1; i <= KB_LIMITS.maxVersions + 5; i += 1) {
    kb.write({ workspaceId: WS, id: created.doc.id, title: '长文档', body: `v${i}` });
  }
  assert.ok(kb.versions(WS, created.doc.id).length <= KB_LIMITS.maxVersions);
});

test('KB5 检索覆盖标题/标签/正文，并带摘要', () => {
  const { kb } = makeKb();
  kb.write({ workspaceId: WS, title: '发布流程', body: '第一步跑 node --test。', tags: ['release'] });
  kb.write({ workspaceId: WS, title: '回滚流程', body: '用 git revert。' });

  const byBody = kb.search({ workspaceId: WS, query: 'node --test' });
  assert.equal(byBody.total, 1);
  assert.equal(byBody.items[0].title, '发布流程');
  assert.equal(byBody.items[0].matchedIn, 'body');
  assert.match(byBody.items[0].snippet, /node --test/);

  const byTag = kb.search({ workspaceId: WS, query: 'release' });
  assert.equal(byTag.total >= 1, true);

  const miss = kb.search({ workspaceId: WS, query: '完全无关的词' });
  assert.equal(miss.total, 0);
});

test('KB6 标题索引：有文档才生成，超预算时标记未列出', () => {
  const { kb } = makeKb();
  assert.equal(kb.indexText(WS), '', '空知识库不产出索引');

  kb.write({ workspaceId: WS, title: '发布流程', body: 'x' });
  const index = kb.indexText(WS);
  assert.match(index, /知识库（1 篇/);
  assert.match(index, /- 发布流程/);
  assert.equal(/正文/.test(index), true);
});

test('KB7 正文里的 [[标题]] 解析成 links', () => {
  assert.deepEqual(parseLinks('见 [[回滚流程]] 和 [[发布流程]]，重复的 [[回滚流程]] 只算一次'), ['回滚流程', '发布流程']);
  assert.deepEqual(parseLinks('没有链接'), []);

  const { kb } = makeKb();
  const created = kb.write({ workspaceId: WS, title: '发布流程', body: '回滚见 [[回滚流程]]' });
  assert.deepEqual(created.doc.links, ['回滚流程']);
});

test('KB8 正文超过上限直接拒绝（不悄悄截断）', () => {
  const { kb } = makeKb();
  const huge = 'x'.repeat(KB_LIMITS.body + 1);
  const result = kb.write({ workspaceId: WS, title: '太大', body: huge });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'body_too_large');
  assert.equal(kb.list(WS).length, 0);
});

test('KB9 删除需要 confirm，并清掉正文与历史', () => {
  const { kb } = makeKb();
  const created = kb.write({ workspaceId: WS, title: '临时', body: 'v1' });
  kb.write({ workspaceId: WS, id: created.doc.id, title: '临时', body: 'v2' });

  assert.equal(kb.remove(WS, created.doc.id).code, 'confirm_required');
  const removed = kb.remove(WS, created.doc.id, { confirmed: true });
  assert.equal(removed.code, 'removed');
  assert.equal(kb.list(WS).length, 0);
  assert.equal(kb.read(WS, created.doc.id).ok, false);
});

test('KB10 工作区注入 = 记忆条目 + 知识库标题索引（正文不注入）', () => {
  const rootDir = tmpRoot();
  const runtime = new HostRuntime({ rootDir, workspaceId: WS, adapter: null });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: WS, text: '端口用 11434' });
  runtime.kb.write({ workspaceId: WS, title: '发布流程', body: '正文里有一句很特别的话：蓝色鲸鱼。' });

  const text = runtime.workspaceMemoryText(WS);
  assert.match(text, /端口用 11434/, '记忆条目要在');
  assert.match(text, /知识库（1 篇/, '标题索引要在');
  assert.match(text, /- 发布流程/);
  assert.equal(/蓝色鲸鱼/.test(text), false, '正文不能进注入');
});

test('KB11 无记忆也无知识库时，工作区注入为空串', () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: WS, adapter: null });
  assert.equal(runtime.workspaceMemoryText(WS), '');
});

test('KB12 更新支持 id 前缀（与 read 一致）', () => {
  const { kb } = makeKb();
  const created = kb.write({ workspaceId: WS, title: '发布流程', body: 'v1' });
  const updated = kb.write({ workspaceId: WS, id: created.doc.id.slice(0, 6), title: '发布流程', body: 'v2' });

  assert.equal(updated.ok, true);
  assert.equal(updated.code, 'updated');
  assert.equal(updated.doc.versions, 2);
  assert.equal(kb.read(WS, created.doc.id).doc.body, 'v2');
});

test('KB13 更新一个不存在的 id 前缀时明确报 not_found', () => {
  const { kb } = makeKb();
  const result = kb.write({ workspaceId: WS, id: 'ffff', title: 'x', body: 'y' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'not_found');
});

test('KB14 共享层：模型提议进草稿队列，接受后才落库', () => {
  const { kb } = makeKb();
  const queued = kb.propose({ title: '通用规范', body: '跨项目适用', tags: ['common'] });

  assert.equal(queued.ok, true);
  assert.equal(queued.code, 'queued');
  assert.equal(kb.list(SHARED_WORKSPACE).length, 0, '接受前不进共享知识库');
  assert.equal(kb.pendingList().length, 1);

  const accepted = kb.acceptPending(queued.draft.id);
  assert.equal(accepted.ok, true);
  assert.equal(kb.list(SHARED_WORKSPACE).length, 1);
  assert.equal(kb.pendingList().length, 0, '接受后草稿清掉');
});

test('KB15 共享层：拒绝草稿直接丢弃，不留痕迹', () => {
  const { kb } = makeKb();
  const queued = kb.propose({ title: '不该留的', body: 'x' });
  assert.equal(kb.rejectPending(queued.draft.id).code, 'rejected');
  assert.equal(kb.pendingList().length, 0);
  assert.equal(kb.list(SHARED_WORKSPACE).length, 0);
});

test('KB16 同标题的共享草稿只留一份（后写的覆盖正文）', () => {
  const { kb } = makeKb();
  kb.propose({ title: '同名', body: 'v1' });
  kb.propose({ title: '同名', body: 'v2' });
  const pending = kb.pendingList();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].body, 'v2');
});

test('KB17 工具 knowledge_write(scope=shared) 只排队，不写共享层', async () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'C:\\ws', adapter: null });
  const tool = createKnowledgeWriteTool(runtime);

  const text = await tool.execute({ title: '共享文档', body: '正文', scope: 'shared' }, {});
  assert.match(text, /待确认队列/);
  assert.match(text, /还没有进共享知识库/);
  assert.equal(runtime.kb.list(SHARED_WORKSPACE).length, 0);
  assert.equal(runtime.kb.pendingList().length, 1);
});

test('KB18 共享知识库的标题索引注入到全局 section（正文不注入）', () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'C:\\ws', adapter: null });
  runtime.kb.write({ workspaceId: SHARED_WORKSPACE, title: '通用发布规范', body: '正文里的独特句子：紫色海豚。' });

  const text = runtime.memoryText();
  assert.match(text, /知识库（1 篇/);
  assert.match(text, /- 通用发布规范/);
  assert.equal(/紫色海豚/.test(text), false, '正文不能进注入');
});

test('KB19 共享层文档能被 listWorkspaces 标成 shared 组', () => {
  const { kb } = makeKb();
  kb.write({ workspaceId: SHARED_WORKSPACE, title: '共享正式', body: 'x' });
  kb.propose({ title: '共享草稿', body: 'y' });

  const groups = kb.listWorkspaces();
  const shared = groups.find((g) => g.scope === 'shared');
  assert.ok(shared, '要有共享组');
  assert.equal(shared.docs.length, 1);
  assert.equal(shared.pending.length, 1);
});

test('KB20 工具搜索/读支持 scope=shared（不需要 workspace 参数）', async () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'C:\\ws', adapter: null });
  runtime.kb.write({ workspaceId: SHARED_WORKSPACE, title: '共享文档', body: '共享正文内容' });
  const doc = runtime.kb.list(SHARED_WORKSPACE)[0];

  const search = createKnowledgeSearchTool(runtime);
  const hit = await search.execute({ query: '共享正文', scope: 'shared' }, {});
  assert.match(hit, /共享文档/);
  assert.match(hit, /共享知识库/);

  const readTool = createKnowledgeReadTool(runtime);
  const full = await readTool.execute({ id: doc.id.slice(0, 8), scope: 'shared' }, {});
  assert.match(full, /共享正文内容/);
});

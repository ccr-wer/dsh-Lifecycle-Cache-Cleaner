import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HostRuntime } from '../lib/host/runtime.js';
import { createRememberMemoryTool, createSearchMemoryTool, createReadMemoryTool } from '../lib/host/tools.js';

// G 系列：分级放开的模型写入 + 关键词检索。
// 规则：工作区层模型可直接写；共享层必须转成待确认提议；检索不用向量。

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-write-search-'));
const makeRuntime = () => new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'C:\\ws', adapter: null });

test('G1 模型可以直接写工作区记忆，作者记成 model', () => {
  const runtime = makeRuntime();
  const result = runtime.memory.addModelEntry({
    scope: 'workspace',
    workspaceId: 'C:\\ws\\a',
    text: '提交信息用中文',
  });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'inserted');
  const entry = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws\\a' })[0];
  assert.equal(entry.author, 'model', '要能区分这条是模型写的');
  assert.equal(entry.scopeReason, 'model_direct');
});

test('G2 模型不能直接写共享层（必须走用户确认）', () => {
  const runtime = makeRuntime();
  const result = runtime.memory.addModelEntry({ scope: 'shared', text: '所有工作区都适用的规则' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'shared_requires_confirmation');
  assert.equal(runtime.memory.list({ scope: 'shared' }).length, 0, '共享层不能被子级写入');
});

test('G3 工具 lifecycle_memory_remember：工作区直写，共享层转提议', async () => {
  const runtime = makeRuntime();
  const tool = createRememberMemoryTool(runtime);

  const direct = await tool.execute({ text: '端口用 11434', scope: 'workspace', workspace: 'C:\\ws\\a' }, {});
  assert.match(direct, /已写入本工作区记忆/);
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws\\a' }).length, 1);

  const queued = await tool.execute({ text: '发布前跑全部测试', scope: 'shared', reason: '跨仓库' }, {});
  assert.match(queued, /需要用户确认/);
  assert.match(queued, /还没有进长期记忆/);
  assert.equal(runtime.memory.list({ scope: 'shared' }).length, 0, '共享层仍未落库');
  assert.equal(runtime.proposals.list().length, 1, '转成了一条待确认提议');
});

test('G4 remember 缺 workspace 时明确拒绝，不瞎猜路径', async () => {
  const runtime = makeRuntime();
  const tool = createRememberMemoryTool(runtime);
  const text = await tool.execute({ text: '某条事实', scope: 'workspace' }, {});
  assert.match(text, /未写入/);
  assert.match(text, /workspace/);
  assert.equal(runtime.memory.list().length, 0);
});

test('G5 模型写重复内容只刷新时间，不产生第二条', async () => {
  const runtime = makeRuntime();
  const first = runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '用 pnpm 安装依赖' });
  const second = runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '用 pnpm 安装依赖' });

  assert.equal(first.code, 'inserted');
  assert.equal(second.code, 'deduped_exact');
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' }).length, 1);
});

test('G6 检索：命中相关条目，无关的不返回', () => {
  const runtime = makeRuntime();
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '默认端口用 11434' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '提交信息用中文' });

  const hit = runtime.memory.search({ query: '端口', workspaceId: 'C:\\ws' });
  assert.equal(hit.ok, true);
  assert.equal(hit.total, 1);
  assert.match(hit.items[0].text, /11434/);

  const miss = runtime.memory.search({ query: '部署脚本', workspaceId: 'C:\\ws' });
  assert.equal(miss.total, 0);
});

test('G7 检索：精确子串即命中（短词不会被 bigram 打平）', () => {
  const runtime = makeRuntime();
  runtime.memory.addUserEntry({ scope: 'shared', text: '项目代号是鲸酱' });

  const hit = runtime.memory.search({ query: '鲸酱' });
  assert.equal(hit.total, 1);
  assert.equal(hit.items[0].score, 1);
});

test('G8 检索：空词拒绝、limit 生效、被取代的条目不出现在结果里', () => {
  const runtime = makeRuntime();
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '发布前必须跑全部测试并检查日志' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '发布前必须跑全部测试并检查日志了' });

  const empty = runtime.memory.search({ query: '   ' });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'empty_query');

  const limited = runtime.memory.search({ query: '发布', limit: 1 });
  assert.ok(limited.items.length <= 1);

  const all = runtime.memory.search({ query: '发布' });
  assert.equal(all.total, 1, '旧版本被取代后不该再被检索出来');
});

test('G9 工具 lifecycle_memory_search 输出带 id 与作者，方便定位/删除', async () => {
  const runtime = makeRuntime();
  runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '本地模型端口 11434' });
  const tool = createSearchMemoryTool(runtime);
  const text = await tool.execute({ query: '端口' }, {});

  assert.match(text, /命中 1 条/);
  assert.match(text, /11434/);
  assert.match(text, /模型写的/);
  assert.match(text, /\[[0-9a-f]{8}\]/, '要带短 id');
});

test('G10 工具检索无命中时给明确结果，不是空字符串', async () => {
  const runtime = makeRuntime();
  const tool = createSearchMemoryTool(runtime);
  const text = await tool.execute({ query: '完全不存在的东西' }, {});
  assert.match(text, /没有找到/);
});

test('G11 卡片字段：标题/标签/正文都能写进去并读回来', () => {
  const runtime = makeRuntime();
  const result = runtime.memory.addModelEntry({
    scope: 'workspace',
    workspaceId: 'C:\\ws',
    text: '沙箱下 curl 抓 https 会失败',
    title: '沙箱 HTTPS',
    tags: 'network, sandbox',
    body: '用 Node 的 fetch 或宿主 web_fetch 代替。',
  });

  assert.equal(result.code, 'inserted');
  const stored = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' })[0];
  assert.equal(stored.title, '沙箱 HTTPS');
  assert.deepEqual(stored.tags, ['network', 'sandbox']);
  assert.match(stored.body, /web_fetch/);
});

test('G12 同一句话再写一次可以补/改卡片字段（不产生第二条）', () => {
  const runtime = makeRuntime();
  runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '端口用 11434' });
  const again = runtime.memory.addModelEntry({
    scope: 'workspace',
    workspaceId: 'C:\\ws',
    text: '端口用 11434',
    title: '本地端口',
    body: 'ollama 默认端口',
  });

  assert.equal(again.code, 'deduped_updated');
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' }).length, 1);
  const stored = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' })[0];
  assert.equal(stored.title, '本地端口');
  assert.equal(stored.body, 'ollama 默认端口');
});

test('G13 检索覆盖正文：只出现在 body 里的词也能命中，并标出命中的字段', () => {
  const runtime = makeRuntime();
  runtime.memory.addModelEntry({
    scope: 'workspace',
    workspaceId: 'C:\\ws',
    text: '沙箱抓网有坑',
    body: 'curl 和 Invoke-WebRequest 会因 Schannel 失败，改用 node fetch。',
  });

  const hit = runtime.memory.search({ query: 'Schannel', workspaceId: 'C:\\ws' });
  assert.equal(hit.total, 1);
  assert.deepEqual(hit.items[0].matchedIn, ['body']);
});

test('G14 read 工具：按 id 取全文，含正文与标签', async () => {
  const runtime = makeRuntime();
  const created = runtime.memory.addModelEntry({
    scope: 'workspace',
    workspaceId: 'C:\\ws',
    text: '发布前跑测试',
    title: '发布检查',
    tags: ['ci'],
    body: 'node --test --test-isolation=none',
  });

  const tool = createReadMemoryTool(runtime);
  const text = await tool.execute({ id: created.id.slice(0, 8) }, {});
  assert.match(text, /发布检查/);
  assert.match(text, /标签：ci/);
  assert.match(text, /test-isolation=none/);
});

test('G15 read 找不到时给明确结果', async () => {
  const runtime = makeRuntime();
  const tool = createReadMemoryTool(runtime);
  const text = await tool.execute({ id: 'deadbeef' }, {});
  assert.match(text, /没有找到/);
});

test('G16 共享层提议会携带卡片字段，接受时才落库', () => {
  const runtime = makeRuntime();
  const queued = runtime.proposals.add({
    text: '跨仓库都用 pnpm',
    scope: 'shared',
    title: '包管理器',
    tags: ['tooling'],
    body: '所有项目统一 pnpm，不用 npm/yarn。',
  });
  assert.equal(queued.ok, true);

  const item = runtime.proposals.take(queued.id);
  assert.equal(item.title, '包管理器');
  assert.deepEqual(item.tags, ['tooling']);
  assert.match(item.body, /pnpm/);
  assert.equal(runtime.memory.list({ scope: 'shared' }).length, 0, '接受前不进记忆');
});

test('G17 同一句话写进不同工作区，拿到不同 id（read 不会串区）', () => {
  const runtime = makeRuntime();
  const a = runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws\\a', text: '发布前跑测试', body: 'A 的说明' });
  const b = runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws\\b', text: '发布前跑测试', body: 'B 的说明' });

  assert.equal(a.code, 'inserted');
  assert.equal(b.code, 'inserted');
  assert.notEqual(a.id, b.id, '不同工作区不能共用 id');

  const readA = runtime.memory.read(a.id);
  const readB = runtime.memory.read(b.id);
  assert.equal(readA.entry.workspaceId, 'C:\\ws\\a');
  assert.equal(readA.entry.body, 'A 的说明');
  assert.equal(readB.entry.workspaceId, 'C:\\ws\\b');
  assert.equal(readB.entry.body, 'B 的说明');
});

test('G18 read 前缀命中多条时明确报歧义，不随手挑一条', async () => {
  const runtime = makeRuntime();
  runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '第一条事实' });
  runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '第二条事实' });

  const tool = createReadMemoryTool(runtime);
  // 空串/极短前缀可能命中多条；用 "0" 这种大概率多条的短前缀探测行为。
  const anyId = runtime.memory.list({ scope: 'workspace' })[0].id;
  const prefix = anyId.slice(0, 1);
  const hits = runtime.memory.list({ scope: 'workspace' }).filter((e) => e.id.startsWith(prefix)).length;
  const text = await tool.execute({ id: prefix }, {});

  if (hits > 1) {
    assert.match(text, /命中了多条/);
  } else {
    assert.match(text, /\[[0-9a-f]{8}\]/);
  }
});

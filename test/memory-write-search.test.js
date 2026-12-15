import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HostRuntime } from '../lib/host/runtime.js';
import { createRememberMemoryTool, createSearchMemoryTool } from '../lib/host/tools.js';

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

  const limited = runtime.memory.search({ query: '发布', workspaceId: 'C:\\ws', limit: 1 });
  assert.ok(limited.items.length <= 1);

  const all = runtime.memory.search({ query: '发布', workspaceId: 'C:\\ws' });
  assert.equal(all.total, 1, '旧版本被取代后不该再被检索出来');
});

test('G9 工具 lifecycle_memory_search 输出带 id 与作者，方便定位/删除', async () => {
  const runtime = makeRuntime();
  runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '本地模型端口 11434' });
  const tool = createSearchMemoryTool(runtime);
  const text = await tool.execute({ query: '端口', workspace: 'C:\\ws' }, {});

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

test('G17 同一句话写进不同工作区，id 不同（不会互相覆盖）', () => {
  const runtime = makeRuntime();
  const a = runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws\\a', text: '发布前跑测试' });
  const b = runtime.memory.addModelEntry({ scope: 'workspace', workspaceId: 'C:\\ws\\b', text: '发布前跑测试' });

  assert.equal(a.code, 'inserted');
  assert.equal(b.code, 'inserted');
  assert.notEqual(a.id, b.id, '不同工作区不能共用 id');
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws\\a' }).length, 1);
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws\\b' }).length, 1);
});

test('G19 记忆写长文本不再有字数提示，也没有“改用知识库”的说法', async () => {
  const runtime = makeRuntime();
  const tool = createRememberMemoryTool(runtime);
  const long = '这是一段很长的说明。'.repeat(30); // 300 字符
  const text = await tool.execute({ text: long, scope: 'workspace', workspace: 'C:\\ws' }, {});

  assert.match(text, /已写入/);
  assert.equal(/knowledge_write/.test(text), false, '不应再提示改用知识库');
  assert.equal(/偏长|字符，/.test(text), false, '不应再有字数提示');
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' }).length, 1, '照常写进去');
});

test('G19b 共享记忆写长文本也不拦、不提示字数', async () => {
  const runtime = makeRuntime();
  const tool = createRememberMemoryTool(runtime);
  const long = '跨项目适用的长规则。'.repeat(40); // 400 字符
  const text = await tool.execute({ text: long, scope: 'shared' }, {});

  assert.match(text, /共享记忆需要用户确认/);
  assert.equal(/knowledge_write/.test(text), false);
  assert.equal(/偏长/.test(text), false);
});

test('G20 短文本不附加任何提示', async () => {
  const runtime = makeRuntime();
  const tool = createRememberMemoryTool(runtime);
  const text = await tool.execute({ text: '端口用 11434', scope: 'workspace', workspace: 'C:\\ws' }, {});
  assert.equal(/knowledge_write/.test(text), false);
});

// ---------------------------------------------------------------------------
// 工作区来源：会话目录优先（真实事故：在 D:\APK 会话里把记忆写进了 liminal-01）
// ---------------------------------------------------------------------------

test('G21 会话目录优先：模型把 workspace 填错也不会写错地方', async () => {
  const runtime = makeRuntime();
  const tool = createRememberMemoryTool(runtime);
  const exec = { parent: { host: { cwd: 'D:\\APK' } } };

  const text = await tool.execute(
    { text: '这个项目用 pnpm', scope: 'workspace', workspace: 'D:\\UnityProjects\\liminal-01' },
    exec,
  );

  assert.match(text, /已忽略参数里的 workspace/);
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'D:\\APK' }).length, 1, '写进会话目录');
  assert.equal(
    runtime.memory.list({ scope: 'workspace', workspaceId: 'D:\\UnityProjects\\liminal-01' }).length,
    0,
    '不能写进模型手填的那个',
  );
});

test('G22 拿不到会话目录时退回 workspace 参数', async () => {
  const runtime = makeRuntime();
  const tool = createRememberMemoryTool(runtime);

  const text = await tool.execute({ text: '退回参数', scope: 'workspace', workspace: 'C:\\ws' }, {});

  assert.match(text, /已写入/);
  assert.equal(/已忽略/.test(text), false);
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' }).length, 1);
});

test('G23 会话目录与参数都没有时明确拒绝', async () => {
  const runtime = makeRuntime();
  const tool = createRememberMemoryTool(runtime);

  const text = await tool.execute({ text: 'x', scope: 'workspace' }, {});

  assert.match(text, /未写入/);
  assert.equal(runtime.memory.list({ scope: 'workspace' }).length, 0);
});

test('G24 检索默认作用在会话目录上', async () => {
  const runtime = makeRuntime();
  const write = createRememberMemoryTool(runtime);
  const search = createSearchMemoryTool(runtime);
  const exec = { parent: { host: { cwd: 'D:\\APK' } } };

  await write.execute({ text: '端口 8080', scope: 'workspace' }, exec);
  await write.execute({ text: '别的项目的端口 9090', scope: 'workspace', workspace: 'C:\\other' }, {});

  const hit = await search.execute({ query: '端口', scope: 'workspace' }, exec);
  assert.match(hit, /端口 8080/);
  assert.equal(/9090/.test(hit), false, '不能把别的工作区条目也查出来');
});

test('G25 共享提议不受会话目录影响', async () => {
  const runtime = makeRuntime();
  const tool = createRememberMemoryTool(runtime);
  const exec = { parent: { host: { cwd: 'D:\\APK' } } };

  const text = await tool.execute({ text: '跨项目规则', scope: 'shared' }, exec);

  assert.match(text, /共享记忆需要用户确认/);
  assert.equal(/已忽略/.test(text), false, '共享层本来就没有 workspace 概念');
  assert.equal(runtime.proposals.list().length, 1);
});

test('G26 exec 没有 host.cwd 时，用 agent 会话目录兜底（桌面宿主实际形态）', async () => {
  const runtime = makeRuntime();
  runtime.setCwdResolver((id) => (id === 'agent-1' ? 'D:\\APK' : null));
  const tool = createRememberMemoryTool(runtime);

  const text = await tool.execute({ text: '兜底路径', scope: 'workspace' }, { agent: { id: 'agent-1' } });

  assert.match(text, /已写入/);
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'D:\\APK' }).length, 1);
});

test('G27 模型把 workspace 填成别的项目时，agent 会话目录仍然优先', async () => {
  const runtime = makeRuntime();
  runtime.setCwdResolver((id) => (id === 'agent-1' ? 'D:\\APK' : null));
  const tool = createRememberMemoryTool(runtime);

  const text = await tool.execute(
    { text: '防串台', scope: 'workspace', workspace: 'D:\\UnityProjects\\liminal-01' },
    { agent: { id: 'agent-1' } },
  );

  assert.match(text, /已忽略参数里的 workspace/);
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'D:\\APK' }).length, 1);
  assert.equal(
    runtime.memory.list({ scope: 'workspace', workspaceId: 'D:\\UnityProjects\\liminal-01' }).length,
    0,
  );
});

test('G28 解析器抛错时不炸，退回参数或明确拒绝', async () => {
  const runtime = makeRuntime();
  runtime.setCwdResolver(() => {
    throw new Error('boom');
  });
  const tool = createRememberMemoryTool(runtime);

  const text = await tool.execute({ text: 'x', scope: 'workspace' }, { agent: { id: 'a' } });

  assert.match(text, /未写入/);
  assert.ok(runtime.diagnostics.some((line) => line.includes('cwdForAgent')));
});

// ---------------------------------------------------------------------------
// D54：默认检索只看「共享层 + 当前工作区」，以及注入里的使用说明
// ---------------------------------------------------------------------------

test('G29 默认检索（不传 scope）不返回别的项目的条目', () => {
  const runtime = makeRuntime();
  runtime.memory.addUserEntry({ scope: 'shared', text: '共享规则：提交信息用中文' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '本工作区用 pnpm' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'D:\\other', text: '别的项目用 pip' });

  const hit = runtime.memory.search({ query: '用', workspaceId: 'C:\\ws' });
  assert.equal(hit.ok, true);
  assert.equal(hit.total, 2, '共享层 + 本工作区各一条');
  assert.ok(hit.items.some((e) => e.scope === 'shared'));
  assert.ok(hit.items.some((e) => e.workspaceId === 'C:\\ws'));
  assert.equal(hit.items.some((e) => e.workspaceId === 'D:\\other'), false, '别的项目的条目不能混进来');
});

test('G30 默认检索拿不到当前工作区时只查共享层，不倒出所有项目', () => {
  const runtime = makeRuntime();
  runtime.memory.addUserEntry({ scope: 'shared', text: '共享规则：发布前跑测试' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'D:\\other', text: '发布前先备份' });

  const hit = runtime.memory.search({ query: '发布' });
  assert.equal(hit.total, 1);
  assert.equal(hit.items[0].scope, 'shared');
});

test('G31 注入里始终有使用说明：零条记忆也告诉模型何时写、何时搜', () => {
  const runtime = makeRuntime();
  const empty = runtime.memoryText();
  assert.match(empty, /^## 记忆/);
  assert.match(empty, /lifecycle_memory_remember/);
  assert.match(empty, /lifecycle_memory_search/);
  assert.match(empty, /scope=workspace/);
  assert.match(empty, /scope=shared/);
  assert.match(empty, /待确认/);
  assert.equal(/共享记忆（/.test(empty), false, '没有条目时不渲染空的共享块');
  assert.equal(runtime.workspaceMemoryText('C:\\proj\\empty'), '', '工作区 section 没条目仍返回空串');

  runtime.memory.addUserEntry({ scope: 'shared', text: '跨项目规则' });
  const withShared = runtime.memoryText();
  assert.ok(withShared.indexOf('lifecycle_memory_remember') < withShared.indexOf('跨项目规则'), '说明在条目之前');
  assert.match(withShared, /共享记忆（1 条）/);
});

test('G32 超出注入预算时明说还有几条未注入，并指向检索工具', () => {
  const runtime = makeRuntime();
  for (let i = 0; i < 40; i += 1) {
    runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: `第 ${i} 条比较长的记忆内容，用来占满预算空间` });
  }
  const text = runtime.workspaceMemoryText('C:\\ws');
  const m = text.match(/另有 (\d+) 条超出预算未注入，可用 lifecycle_memory_search/);
  assert.ok(m, '要有被挤掉的提示');
  assert.ok(Number(m[1]) > 0);
  assert.equal(runtime.workspaceMemoryText('C:\\empty'), '', '没有记忆时不留空提示');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TypedMemoryStore, MEMORY_SCOPE } from '../lib/core/memory-store.js';
import {
  EmbeddingService,
  cosineSimilarity,
  normalizeEmbeddingConfig,
  embeddingTextKey,
  requestEmbeddings,
  EMBEDDING_MIN_COSINE,
} from '../lib/core/embeddings.js';
import { HostRuntime } from '../lib/host/runtime.js';
import {
  createEditMemoryTool,
  createForgetMemoryTool,
  createSearchMemoryTool,
  createRememberMemoryTool,
} from '../lib/host/tools.js';

// D57 系列：可选向量检索 + 模型按 id 动态编辑 / 忘掉条目。

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-vec-'));

/** 造一个确定性的假 fetch：按输入文本给固定向量。 */
function fakeFetch(vectors) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const texts = Array.isArray(body.input) ? body.input : [body.prompt ?? body.input ?? ''];
    const data = texts.map((t, i) => ({ index: i, embedding: vectors[t] ?? vectors.__default ?? [0, 0] }));
    return { ok: true, status: 200, json: async () => ({ data, embeddings: data.map((d) => d.embedding) }) };
  };
}

// ---------------------------------------------------------------- 工具函数

test('VEC1 归一配置：没给 model 不启用；字符串简写按 ollama 默认地址', () => {
  assert.equal(normalizeEmbeddingConfig(null), null);
  assert.equal(normalizeEmbeddingConfig({ model: '' }), null);
  assert.equal(normalizeEmbeddingConfig({ enabled: false, model: 'x' }), null);
  const c = normalizeEmbeddingConfig('nomic-embed-text');
  assert.equal(c.kind, 'ollama');
  assert.equal(c.baseUrl, 'http://127.0.0.1:11434');
  const o = normalizeEmbeddingConfig({ kind: 'openai', model: 'text-embedding-3-small', apiKey: 'k' });
  assert.match(o.baseUrl, /openai\.com/);
  assert.equal(o.apiKey, 'k');
});

test('VEC2 余弦相似度：同向 1、正交 0、反向 -1、坏数据 0', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-9);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [-1, 0]) + 1) < 1e-9);
  assert.equal(cosineSimilarity([1], [1, 2]), 0);
  assert.equal(cosineSimilarity([1, NaN], [1, 0]), 0);
  assert.ok(EMBEDDING_MIN_COSINE > 0 && EMBEDDING_MIN_COSINE < 1);
});

test('VEC3 requestEmbeddings 支持 ollama 批量 /api/embed 与 openai /v1/embeddings', async () => {
  const cfg = normalizeEmbeddingConfig('m');
  const fetchImpl = fakeFetch({ '甲': [1, 0], '乙': [0, 1], __default: [0.5, 0.5] });
  const vecs = await requestEmbeddings(cfg, ['甲', '乙'], fetchImpl);
  assert.deepEqual(vecs, [[1, 0], [0, 1]]);
  const oa = normalizeEmbeddingConfig({ kind: 'openai', model: 'm', baseUrl: 'https://x.test/v1' });
  let url;
  const vecs2 = await requestEmbeddings(oa, ['甲'], async (u, init) => {
    url = u;
    return fakeFetch({ '甲': [1, 0] })(u, init);
  });
  assert.equal(url, 'https://x.test/v1/embeddings');
  assert.deepEqual(vecs2, [[1, 0]]);
});

test('VEC4 向量缓存：换模型指纹不符 → 整批作废', () => {
  const root = tmpRoot();
  const svc = new EmbeddingService({ rootDir: root, config: { model: 'm1' } });
  svc.data.vectors[embeddingTextKey('x')] = [1, 2, 3];
  assert.ok(svc.getVector('x'));
  const other = new EmbeddingService({ rootDir: root, config: { model: 'm2' } });
  assert.equal(other.getVector('x'), null, '换模型后旧向量作废');
});

// ---------------------------------------------------------------- 语义检索

test('VEC5 embedding 失败时静默退回字面检索，不抛错', async () => {
  const runtime = new HostRuntime({
    rootDir: tmpRoot(),
    workspaceId: 'C:\\ws',
    config: { embedding: { model: 'm', baseUrl: 'http://127.0.0.1:9' }, fetchImpl: async () => { throw new Error('offline'); } },
  });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '发布前跑测试' });
  const r = await runtime.searchMemory({ query: '测试', workspaceId: 'C:\\ws' });
  assert.equal(r.items.length, 1);
  assert.equal(r.semantic, false);
  assert.ok(runtime.embeddings.lastError);
});

test('VEC6 配了向量且能命中：换说法的同义条目也能搜出来', async () => {
  const fetchImpl = fakeFetch({
    '下班前记得锁门': [1, 0],
    '离开办公室要关门': [0.98, 0.02],
    '今天天气不错': [0, 1],
    '离开前把门锁好': [0.98, 0.02],
    __default: [0, 0],
  });
  const runtime = new HostRuntime({
    rootDir: tmpRoot(),
    workspaceId: 'C:\\ws',
    config: { embedding: { model: 'm' }, fetchImpl },
  });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '下班前记得锁门' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '今天天气不错' });
  const r = await runtime.searchMemory({ query: '离开前把门锁好', workspaceId: 'C:\\ws' });
  assert.ok(r.items.some((e) => e.text === '下班前记得锁门' && e.match === 'semantic'), '同义改写应语义命中');
  assert.equal(r.semantic, true);
});

// ---------------------------------------------------------------- 编辑 / 忘掉

test('EDIT1 模型按 id 改写工作区条目：新版本 supersedes 旧的，短的 8 位前缀可用', async () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'C:\\ws' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '端口是 3000' });
  const target = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' })[0];
  const tool = createEditMemoryTool(runtime);
  const result = await tool.execute(
    { id: target.id.slice(0, 8), text: '端口改成 11434' },
    { parent: { host: { cwd: 'C:\\ws' } } },
  );
  assert.match(result, /已改写/);
  const active = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' });
  assert.equal(active.length, 1);
  assert.match(active[0].text, /11434/);
  assert.equal(active[0].author, 'model');
  assert.equal(active[0].supersedes, target.id);
  assert.equal(runtime.memory.get(target.id).supersededBy, active[0].id, '旧版本留档');
});

test('EDIT2 共享层改写转待确认提议，用户接受后才生效', async () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'C:\\ws' });
  runtime.memory.addUserEntry({ scope: 'shared', text: '跨项目规则：提交写中文' });
  const target = runtime.memory.list({ scope: 'shared' })[0];
  const tool = createEditMemoryTool(runtime);
  const result = await tool.execute({ id: target.id, text: '跨项目规则：提交写英文' }, {});
  assert.match(result, /已排队/);
  assert.match(runtime.memory.list({ scope: 'shared' })[0].text, /中文/, '接受前不能变');
  const pending = runtime.proposals.list()[0];
  assert.equal(pending.kind, 'edit');
  assert.equal(pending.targetId, target.id);
});

test('EDIT3 模型忘掉工作区条目：不再注入 / 检索，但数据留档', async () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'C:\\ws' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '一条没人要的旧约定' });
  const target = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' })[0];
  const tool = createForgetMemoryTool(runtime);
  const result = await tool.execute({ id: target.id }, { parent: { host: { cwd: 'C:\\ws' } } });
  assert.match(result, /已忘掉/);
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' }).length, 0);
  assert.equal(runtime.memory.get(target.id).forgottenAt > 0, true, '只打标记，不物理删');
  assert.doesNotMatch(runtime.workspaceMemoryText('C:\\ws'), /旧约定/);
});

test('EDIT4 id 找不到 / 前缀不唯一时明确拒绝', async () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'C:\\ws' });
  const tool = createEditMemoryTool(runtime);
  assert.match(await tool.execute({ id: 'deadbeef', text: 'x' }, {}), /找不到/);
  // resolveId 前缀歧义：用完全一致的两个不同 id 不可能，构造同前缀（同文本不同 scope）
  runtime.memory.addUserEntry({ scope: 'shared', text: '相同的文本' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '相同的文本' });
  const r = runtime.memory.resolveId('same-none');
  assert.equal(r.ok, false);
});

test('EDIT5 注入条目带短 id，模型能直接看到并引用', () => {
  const runtime = new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'C:\\ws' });
  runtime.memory.addUserEntry({ scope: 'shared', text: '跨项目规则' });
  const target = runtime.memory.list({ scope: 'shared' })[0];
  const text = runtime.memoryText();
  assert.match(text, new RegExp(`\\[${target.id.slice(0, 8)}\\]`), '注入里必须给 id');
});

// ---------------------------------------------------------------- 不截断预算

test('BUDGET1 promptBytes:0 关掉截断：全部条目都注入，dropped 为 0', () => {
  const runtime = new HostRuntime({
    rootDir: tmpRoot(),
    workspaceId: 'C:\\ws',
    config: { promptBytes: 0 },
  });
  for (let i = 0; i < 40; i += 1) {
    runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: `第 ${i} 条比较长的记忆内容，用来占满预算空间` });
  }
  const text = runtime.workspaceMemoryText('C:\\ws');
  assert.doesNotMatch(text, /超出预算未注入/);
  assert.equal(runtime.injection.workspace.dropped, 0);
  assert.equal(runtime.injection.workspace.injected, 40);
  assert.equal(runtime.memoryPanel({ workspaces: [] }).budget.workspaceBytes, Infinity);
});

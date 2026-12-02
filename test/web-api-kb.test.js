import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerWebApi, ROUTE_BASE } from '../lib/host/web-api.js';
import { HostRuntime } from '../lib/host/runtime.js';

// W 系列（知识库面板接口）：/kb 列表、读文档、写、删、历史版本。

function makeRuntime() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-kb-api-'));
  const runtime = new HostRuntime({
    rootDir,
    workspaceId: 'ws-kb',
    adapter: { probeEngine: async () => ({ installed: false, models: [], slots: [] }) },
  });
  return { rootDir, runtime };
}

function makeReq({ method = 'GET', url = `${ROUTE_BASE}/kb`, body = '' } = {}) {
  const chunks = body === '' ? [] : [Buffer.from(body, 'utf8')];
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function makeRes() {
  return {
    statusCode: 0,
    payload: '',
    writeHead(status) {
      this.statusCode = status;
    },
    end(chunk) {
      this.payload = chunk === undefined ? '' : String(chunk);
    },
    json() {
      return JSON.parse(this.payload);
    },
  };
}

const owner = () => ({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) });

function captureRoute(runtime) {
  const routes = [];
  registerWebApi({
    runtime,
    connection: owner(),
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  });
  return routes[0];
}

async function call(route, req) {
  const res = makeRes();
  await route.handler(req, res);
  return res;
}

const q = (params) =>
  `${ROUTE_BASE}/kb/doc?${new URLSearchParams(params).toString()}`;

test('W1 GET /kb 返回按工作区分组的文档索引', async () => {
  const { runtime } = makeRuntime();
  runtime.kb.write({ workspaceId: 'C:\\ws\\a', title: '发布流程', body: '正文' });
  runtime.kb.write({ workspaceId: 'C:\\ws\\b', title: '回滚流程', body: '正文' });
  const route = captureRoute(runtime);

  const res = await call(route, makeReq());
  assert.equal(res.statusCode, 200);
  const body = res.json();
  const groups = body.result.workspaces;
  assert.equal(groups.length, 2);
  const titles = groups.flatMap((g) => g.docs.map((d) => d.title)).sort();
  assert.deepEqual(titles, ['发布流程', '回滚流程']);
});

test('W2 GET /kb/doc 返回正文与历史版本列表', async () => {
  const { runtime } = makeRuntime();
  const created = runtime.kb.write({ workspaceId: 'C:\\ws\\a', title: '发布流程', body: 'v1' });
  runtime.kb.write({ workspaceId: 'C:\\ws\\a', id: created.doc.id, title: '发布流程', body: 'v2' });
  const route = captureRoute(runtime);

  const res = await call(route, makeReq({ url: q({ workspace: 'C:\\ws\\a', id: created.doc.id.slice(0, 8) }) }));
  assert.equal(res.statusCode, 200);
  const result = res.json().result;
  assert.equal(result.doc.body, 'v2');
  assert.equal(result.versions.length, 1);
});

test('W3 GET /kb/doc 找不到时 404', async () => {
  const { runtime } = makeRuntime();
  const route = captureRoute(runtime);
  const res = await call(route, makeReq({ url: q({ workspace: 'C:\\ws\\a', id: 'deadbeef' }) }));
  assert.equal(res.statusCode, 404);
});

test('W4 POST /kb/write 新建与更新，重名返回 400 + 明确错误文案', async () => {
  const { runtime } = makeRuntime();
  const route = captureRoute(runtime);

  const create = await call(
    route,
    makeReq({
      method: 'POST',
      url: `${ROUTE_BASE}/kb/write`,
      body: JSON.stringify({ workspaceId: 'C:\\ws\\a', title: '发布流程', body: 'v1', tags: ['ci'] }),
    }),
  );
  assert.equal(create.statusCode, 200);
  assert.equal(create.json().result.code, 'created');

  const dup = await call(
    route,
    makeReq({
      method: 'POST',
      url: `${ROUTE_BASE}/kb/write`,
      body: JSON.stringify({ workspaceId: 'C:\\ws\\a', title: '发布流程', body: 'v2' }),
    }),
  );
  assert.equal(dup.statusCode, 400);
  assert.equal(dup.json().code, 'title_exists');
  assert.match(dup.json().error, /同名/);
});

test('W5 POST /kb/remove 需要 confirm，删除后列表为空', async () => {
  const { runtime } = makeRuntime();
  const created = runtime.kb.write({ workspaceId: 'C:\\ws\\a', title: '临时', body: 'x' });
  const route = captureRoute(runtime);

  const noConfirm = await call(
    route,
    makeReq({
      method: 'POST',
      url: `${ROUTE_BASE}/kb/remove`,
      body: JSON.stringify({ workspaceId: 'C:\\ws\\a', id: created.doc.id }),
    }),
  );
  assert.equal(noConfirm.statusCode, 400);
  assert.equal(noConfirm.json().code, 'confirm_required');

  const ok = await call(
    route,
    makeReq({
      method: 'POST',
      url: `${ROUTE_BASE}/kb/remove`,
      body: JSON.stringify({ workspaceId: 'C:\\ws\\a', id: created.doc.id, confirm: true }),
    }),
  );
  assert.equal(ok.statusCode, 200);
  assert.equal(runtime.kb.list('C:\\ws\\a').length, 0);
});

test('W6 GET /kb/version 能取回旧正文', async () => {
  const { runtime } = makeRuntime();
  const created = runtime.kb.write({ workspaceId: 'C:\\ws\\a', title: '发布流程', body: 'old-body' });
  runtime.kb.write({ workspaceId: 'C:\\ws\\a', id: created.doc.id, title: '发布流程', body: 'new-body' });
  const [version] = runtime.kb.versions('C:\\ws\\a', created.doc.id);
  const route = captureRoute(runtime);

  const res = await call(
    route,
    makeReq({
      url: `${ROUTE_BASE}/kb/version?${new URLSearchParams({
        workspace: 'C:\\ws\\a',
        id: created.doc.id,
        version,
      }).toString()}`,
    }),
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().result.body, 'old-body');
});

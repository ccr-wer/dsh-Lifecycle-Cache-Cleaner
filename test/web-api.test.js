import { test } from 'node:test';
import assert from 'node:assert/strict';

import { registerWebApi, ROUTE_BASE } from '../lib/host/web-api.js';
import * as webApi from '../lib/host/web-api.js';

// U 系列：插件 HTTP 面的通用传输层。
// 本地模型清理接口（/status、/clean、publicStatus）已随 D55 移除，
// 这里只覆盖：注册、认证、路由与错误收敛。

function makeReq({ method = 'GET', url = `${ROUTE_BASE}/memory`, body = '' } = {}) {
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
    headers: null,
    payload: undefined,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
    },
    end(chunk) {
      this.payload = chunk === undefined ? '' : String(chunk);
    },
    json() {
      return JSON.parse(this.payload);
    },
  };
}

const ownerConnection = () => ({
  admit: () => ({ peer: { principal: { kind: 'owner' } } }),
});

function captureRoute(options) {
  const routes = [];
  const webServer = {
    register(route) {
      routes.push(route);
      return () => {
        const i = routes.indexOf(route);
        if (i >= 0) routes.splice(i, 1);
      };
    },
  };
  const dispose = registerWebApi({ ...options, webServer });
  return { routes, dispose };
}

async function call(route, req) {
  const res = makeRes();
  await route.handler(req, res);
  return res;
}

function fakeRuntime() {
  const calls = { memoryPanel: 0, addUserEntry: 0 };
  const runtime = {
    diagnostics: [],
    memoryPanel() {
      calls.memoryPanel += 1;
      return {
        workspaceId: null,
        shared: { entries: [], pending: [] },
        workspaces: [],
        pendingCount: 0,
        budget: { sharedBytes: 1024, workspaceBytes: 2048 },
        injection: null,
      };
    },
    memory: {
      addUserEntry() {
        calls.addUserEntry += 1;
        return { ok: true, code: 'inserted' };
      },
    },
  };
  return { runtime, calls };
}

test('U1 注册一条 prefix 路由，路径固定，卸载后消失', () => {
  const { runtime } = fakeRuntime();
  const { routes, dispose } = captureRoute({ runtime, connection: ownerConnection() });

  assert.equal(routes.length, 1);
  assert.equal(routes[0].kind, 'prefix');
  assert.equal(routes[0].path, ROUTE_BASE);
  assert.equal(typeof routes[0].handler, 'function');

  dispose();
  assert.equal(routes.length, 0);
});

test('U2 owner 读 /memory 走 runtime.memoryPanel，响应是 JSON 且禁缓存', async () => {
  const { runtime, calls } = fakeRuntime();
  const { routes } = captureRoute({ runtime, connection: ownerConnection() });
  const res = await call(routes[0], makeReq());

  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /application\/json/);
  assert.equal(res.headers['cache-control'], 'no-store');
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.result.budget.sharedBytes, 1024);
  assert.equal(calls.memoryPanel, 1);
});

test('U3 认证被拒时不触碰 runtime', async () => {
  const { runtime, calls } = fakeRuntime();
  const { routes } = captureRoute({
    runtime,
    connection: { admit: () => ({ rejection: 403 }) },
  });
  const res = await call(routes[0], makeReq());

  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, 'forbidden');
  assert.equal(calls.memoryPanel, 0);
});

test('U4 非 owner Peer 一律 403', async () => {
  const { runtime, calls } = fakeRuntime();
  const { routes } = captureRoute({
    runtime,
    connection: { admit: () => ({ peer: { principal: { kind: 'viewer' } } }) },
  });
  const res = await call(routes[0], makeReq());

  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, 'forbidden');
  assert.equal(calls.memoryPanel, 0);
});

test('U5 没有 connection 服务时 fail-closed（503），不放行任何请求', async () => {
  const { runtime, calls } = fakeRuntime();
  const { routes } = captureRoute({ runtime, connection: undefined });
  const res = await call(routes[0], makeReq());

  assert.equal(res.statusCode, 503);
  assert.equal(res.json().code, 'auth_unavailable');
  assert.equal(calls.memoryPanel, 0);
});

test('U6 清理接口已移除：/status 与 /clean 都是 404，publicStatus 不再导出', async () => {
  const { runtime, calls } = fakeRuntime();
  const { routes } = captureRoute({ runtime, connection: ownerConnection() });

  const status = await call(routes[0], makeReq({ url: `${ROUTE_BASE}/status` }));
  assert.equal(status.statusCode, 404);

  const clean = await call(
    routes[0],
    makeReq({ method: 'POST', url: `${ROUTE_BASE}/clean`, body: JSON.stringify({ confirm: true }) }),
  );
  assert.equal(clean.statusCode, 404);

  assert.equal('publicStatus' in webApi, false);
  assert.equal(calls.memoryPanel, 0);
});

test('U7 非法 JSON / 非法路径 / 非法方法都被挡住', async () => {
  const { runtime, calls } = fakeRuntime();
  const { routes } = captureRoute({ runtime, connection: ownerConnection() });

  const badBody = await call(
    routes[0],
    makeReq({ method: 'POST', url: `${ROUTE_BASE}/memory/entry`, body: '{oops' }),
  );
  assert.equal(badBody.statusCode, 400);
  assert.equal(badBody.json().code, 'bad_request');
  assert.equal(calls.addUserEntry, 0);

  const notArray = await call(
    routes[0],
    makeReq({ method: 'POST', url: `${ROUTE_BASE}/memory/entry`, body: '[1,2]' }),
  );
  assert.equal(notArray.statusCode, 400);
  assert.equal(calls.addUserEntry, 0);

  const unknown = await call(routes[0], makeReq({ url: `${ROUTE_BASE}/nope` }));
  assert.equal(unknown.statusCode, 404);

  const wrongMethod = await call(routes[0], makeReq({ method: 'GET', url: `${ROUTE_BASE}/memory/entry` }));
  assert.equal(wrongMethod.statusCode, 404);
});

test('U8 runtime 抛错时回 500，不让宿主路由抛', async () => {
  const { runtime } = fakeRuntime();
  runtime.memoryPanel = () => {
    throw new Error('boom');
  };
  const { routes } = captureRoute({ runtime, connection: ownerConnection() });
  const res = await call(routes[0], makeReq());

  assert.equal(res.statusCode, 500);
  assert.equal(res.json().code, 'internal_error');
});

test('U9 webServer 缺 register 时不注册也不抛', () => {
  const dispose = registerWebApi({ runtime: fakeRuntime().runtime, webServer: {}, connection: ownerConnection() });
  assert.equal(typeof dispose, 'function');
  assert.doesNotThrow(() => dispose());
  assert.doesNotThrow(() => registerWebApi({ runtime: fakeRuntime().runtime, webServer: null }));
});

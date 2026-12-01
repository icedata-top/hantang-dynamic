import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import test, { after, before } from "node:test";
import axios, { type AxiosAdapter, AxiosError } from "axios";
import { config } from "../config";
import { apiErrorsByCodeTotal, apiRequestsTotal } from "../metrics/registry";
import type { BiliVideoFullDetailResponse } from "../types";
import {
  isTransportFailureError,
  webInterfaceClient,
  webInterfaceDirectClient,
} from "./client";
import { fetchVideoFullDetail } from "./video";

// Requests made without a valid ticket ask Bilibili for one; keep that offline.
const originalAxiosPost = axios.post;
before(() => {
  axios.post = (async () => ({
    data: {
      code: 0,
      data: {
        ticket: "test-ticket",
        created_at: Math.floor(Date.now() / 1000),
        ttl: 259200,
      },
    },
  })) as typeof axios.post;
});
after(() => {
  axios.post = originalAxiosPost;
});

function response(code: number): BiliVideoFullDetailResponse {
  return {
    code,
    message: code === 0 ? "" : "login required",
    ttl: 1,
    data: { source: code === 0 ? "direct" : "proxy" },
  } as unknown as BiliVideoFullDetailResponse;
}

async function metricValue(
  metric: typeof apiErrorsByCodeTotal | typeof apiRequestsTotal,
  labels: Record<string, string>,
): Promise<number> {
  const result = await metric.get();
  return result.values
    .filter((value) => {
      const metricLabels = value.labels as Record<string, string | number>;
      return Object.entries(labels).every(
        ([key, expected]) => metricLabels[key] === expected,
      );
    })
    .reduce((sum, value) => sum + value.value, 0);
}

function setTestWbiState(): () => void {
  const statePath = "state.json";
  const originalState = existsSync(statePath) ? readFileSync(statePath) : null;
  writeFileSync(
    statePath,
    JSON.stringify({
      lastDynamicIdByType: {},
      lastUpdate: Date.now(),
      lastUA: "test-user-agent",
      imgKey: "0123456789abcdef0123456789abcdef",
      subKey: "fedcba9876543210fedcba9876543210",
      wbiKeysExpiresAt: Math.floor(Date.now() / 1000) + 7200,
    }),
  );
  return () => {
    if (originalState) {
      writeFileSync(statePath, originalState);
    } else {
      rmSync(statePath, { force: true });
    }
  };
}

test("proxy login-required detail response hands off to the authenticated direct client", async () => {
  const originalAdapter = webInterfaceClient.defaults.adapter;
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;
  const errors: string[] = [];
  const warnings: string[] = [];
  const proxyErrorCount = await metricValue(apiErrorsByCodeTotal, {
    code: "-403",
  });
  const proxyRequestErrorCount = await metricValue(apiRequestsTotal, {
    host: "proxy.example.test",
    route: "/x/web-interface/view/detail",
    result: "error",
  });
  const restoreWbiState = setTestWbiState();
  const proxyAdapter: AxiosAdapter = async (request) => {
    assert.equal(request.headers.get("Cookie"), undefined);
    assert.equal(
      (request as { metadata?: { proxyDetailLoginFallback?: boolean } })
        .metadata?.proxyDetailLoginFallback,
      true,
    );
    return {
      config: request,
      data: response(-403),
      headers: {},
      status: 200,
      statusText: "OK",
    };
  };
  const directClient = axios.create({
    headers: { Cookie: "SESSDATA=test-session" },
  });
  directClient.defaults.adapter = async (request) => {
    assert.equal(request.headers.get("Cookie"), "SESSDATA=test-session");
    return {
      config: request,
      data: response(0),
      headers: {},
      status: 200,
      statusText: "OK",
    };
  };

  webInterfaceClient.defaults.adapter = proxyAdapter;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    const detail = await fetchVideoFullDetail(
      { bvid: "BVhandoff" },
      directClient,
    );
    assert.equal(detail?.code, 0);
  } finally {
    webInterfaceClient.defaults.adapter = originalAdapter;
    console.error = originalConsoleError;
    console.warn = originalConsoleWarn;
    restoreWbiState();
  }

  assert.equal(
    await metricValue(apiErrorsByCodeTotal, { code: "-403" }),
    proxyErrorCount,
  );
  assert.equal(
    await metricValue(apiRequestsTotal, {
      host: "proxy.example.test",
      route: "/x/web-interface/view/detail",
      result: "error",
    }),
    proxyRequestErrorCount,
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("direct detail failure diagnostics omit an absent video identifier", async () => {
  const originalAdapter = webInterfaceClient.defaults.adapter;
  const originalConsoleError = console.error;
  const errors: string[] = [];
  const restoreWbiState = setTestWbiState();
  const proxyAdapter: AxiosAdapter = async (request) => ({
    config: request,
    data: response(-403),
    headers: {},
    status: 200,
    statusText: "OK",
  });
  const directClient = axios.create();
  const requestUris: string[] = [];
  directClient.defaults.adapter = async (request) => {
    requestUris.push(directClient.getUri(request));
    return {
      config: request,
      data: response(-403),
      headers: {},
      status: 200,
      statusText: "OK",
    };
  };

  webInterfaceClient.defaults.adapter = proxyAdapter;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    for (const params of [
      { bvid: "BVdirect-failure" },
      { aid: 123 },
    ] as const) {
      await assert.rejects(
        fetchVideoFullDetail(params, directClient),
        /Fetch video full detail failed/,
      );
    }
  } finally {
    webInterfaceClient.defaults.adapter = originalAdapter;
    console.error = originalConsoleError;
    restoreWbiState();
  }

  assert.deepEqual(requestUris, [
    "/view/detail?bvid=BVdirect-failure",
    "/view/detail?aid=123",
  ]);
  const diagnosticUrls = errors
    .filter((message) => message.includes("API Error for URL:"))
    .map(
      (message) =>
        message.replace(/^.*API Error for URL: /, "").split(" Error:", 1)[0],
    );
  assert.deepEqual(diagnosticUrls, requestUris);
});

function timeoutAdapter(counter: { calls: number }): AxiosAdapter {
  return async (request) => {
    counter.calls++;
    throw new AxiosError("timeout of 10ms exceeded", "ECONNABORTED", request);
  };
}

function statusAdapter(
  status: number,
  counter: { calls: number },
): AxiosAdapter {
  return async (request) => {
    counter.calls++;
    const data = status === 200 ? response(0) : { code: -status };
    const reply = {
      config: request,
      data,
      headers: {},
      status,
      statusText: "",
    };
    if (status === 200) return reply;
    throw new AxiosError(
      `Request failed with status code ${status}`,
      "ERR_BAD_REQUEST",
      request,
      undefined,
      reply,
    );
  };
}

/** Run `body` with the given adapters installed, no retry waits and a proxy configured or not. */
async function withStubbedClients(
  options: {
    proxy: boolean;
    proxyAdapter?: AxiosAdapter;
    directAdapter: AxiosAdapter;
  },
  body: () => Promise<void>,
): Promise<void> {
  const originalProxyAdapter = webInterfaceClient.defaults.adapter;
  const originalDirectAdapter = webInterfaceDirectClient.defaults.adapter;
  const originalProxyUrl = config.bilibili.apiProxyUrl;
  const originalWait = config.application.apiWaitTime;
  const originalRetries = config.application.apiRetryTimes;
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;
  const restoreWbiState = setTestWbiState();
  webInterfaceClient.defaults.adapter = options.proxyAdapter;
  webInterfaceDirectClient.defaults.adapter = options.directAdapter;
  config.bilibili.apiProxyUrl = options.proxy
    ? "https://proxy.example.test"
    : undefined;
  config.application.apiWaitTime = 0;
  config.application.apiRetryTimes = 1;
  console.error = () => {};
  console.warn = () => {};
  try {
    await body();
  } finally {
    webInterfaceClient.defaults.adapter = originalProxyAdapter;
    webInterfaceDirectClient.defaults.adapter = originalDirectAdapter;
    config.bilibili.apiProxyUrl = originalProxyUrl;
    config.application.apiWaitTime = originalWait;
    config.application.apiRetryTimes = originalRetries;
    console.error = originalConsoleError;
    console.warn = originalConsoleWarn;
    restoreWbiState();
  }
}

test("a proxy that never answers is not bypassed by the direct client", async () => {
  const proxy = { calls: 0 };
  const direct = { calls: 0 };
  await withStubbedClients(
    {
      proxy: true,
      proxyAdapter: timeoutAdapter(proxy),
      directAdapter: statusAdapter(200, direct),
    },
    async () => {
      await assert.rejects(
        fetchVideoFullDetail({ bvid: "BVproxydown" }, webInterfaceDirectClient),
        isTransportFailureError,
      );
    },
  );
  assert.equal(proxy.calls, 2);
  assert.equal(direct.calls, 0);
});

test("a direct client that never answers fails as a transport failure", async () => {
  const direct = { calls: 0 };
  await withStubbedClients(
    { proxy: false, directAdapter: timeoutAdapter(direct) },
    async () => {
      await assert.rejects(
        fetchVideoFullDetail(
          { bvid: "BVdirectdown" },
          webInterfaceDirectClient,
        ),
        isTransportFailureError,
      );
    },
  );
  assert.equal(direct.calls, 2);
});

for (const status of [404, 403]) {
  test(`a proxy answering HTTP ${status} still falls back to the direct client`, async () => {
    const proxy = { calls: 0 };
    const direct = { calls: 0 };
    await withStubbedClients(
      {
        proxy: true,
        proxyAdapter: statusAdapter(status, proxy),
        directAdapter: statusAdapter(200, direct),
      },
      async () => {
        const detail = await fetchVideoFullDetail(
          { bvid: "BVproxyanswer" },
          webInterfaceDirectClient,
        );
        assert.equal(detail?.code, 0);
      },
    );
    assert.equal(proxy.calls, 1);
    assert.equal(direct.calls, 1);
  });
}

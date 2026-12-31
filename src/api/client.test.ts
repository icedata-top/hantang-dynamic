import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import axios, { type AxiosAdapter, AxiosError } from "axios";
import { CookieJar } from "tough-cookie";
import { config } from "../config";
import { StateManager } from "../core/state";
import { apiRequestsTotal } from "../metrics/registry";
import { mutateWatchLater } from "../services/minute/watchLaterApi";
import { logger } from "../utils/logger";
import {
  createAccountToViewClient,
  isAccountAuthError,
  isRiskControlError,
  isTransportFailureError,
  missingResourceReason,
  playerClient,
  type RequestConfig,
} from "./client";

test("logical API errors are logged before raw rejection", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hantang-api-client-"));
  const state = new StateManager(join(directory, "state.json"));
  state.updateTicket("test-ticket", Math.floor(Date.now() / 1000) + 7200);

  const client = createAccountToViewClient(
    new CookieJar(),
    join(directory, "cookies.txt"),
    state,
    "test-account",
  );
  const adapter: AxiosAdapter = async (request) => ({
    config: request,
    data: {
      code: 90001,
      message: "failed SESSDATA=response-secret",
      nested: { token: "response-token" },
    },
    headers: {},
    status: 200,
    statusText: "OK",
  });

  const originalConsoleError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  const debugLog = t.mock.method(logger, "debug", () => {});
  const requestConfig = {
    adapter,
    headers: { Authorization: "Bearer request-secret" },
    rawApiErrors: true,
  };

  try {
    await assert.rejects(
      client.post("/add", "csrf=request-secret", requestConfig),
      (error: unknown) => {
        assert.deepEqual(error, {
          message: "API Error: code 90001",
          status: 200,
          code: 90001,
          data: {
            code: 90001,
            message: "failed SESSDATA=response-secret",
            nested: { token: "response-token" },
          },
        });
        return true;
      },
    );
  } finally {
    console.error = originalConsoleError;
    rmSync(directory, { recursive: true, force: true });
  }

  const diagnostic = errors.join("\n");
  assert.match(diagnostic, /Code: 90001/);
  assert.match(diagnostic, /baseURL: .*\/toview\/add/);
  assert.match(diagnostic, /Response:/);
  assert.match(diagnostic, /response-secret/);
  assert.match(diagnostic, /response-token/);
  // The request config carries credentials, so only the debug level has it.
  assert.doesNotMatch(diagnostic, /Config:|request-secret/);
  const debug = debugLog.mock.calls.map((call) => call.arguments[0]).join("\n");
  assert.match(debug, /Config:/);
  assert.match(debug, /request-secret/);
  assert.doesNotMatch(debug, /\[redacted\]/);
});

test("API error dumps keep cookies out of the normal log but not out of notices", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hantang-api-cookies-"));
  const state = new StateManager(join(directory, "state.json"));
  state.updateTicket("test-ticket", Math.floor(Date.now() / 1000) + 7200);
  const jar = new CookieJar();
  for (const cookie of ["SESSDATA=jar-session", "bili_jct=jar-csrf"]) {
    jar.setCookieSync(cookie, "https://api.bilibili.com");
  }
  const client = createAccountToViewClient(
    jar,
    join(directory, "cookies.txt"),
    state,
    "cookie-account",
  );

  const http = config.notifications.http;
  const originalHttp = { ...http };
  const originalAdapter = axios.defaults.adapter;
  const notices: string[] = [];
  Object.assign(http, {
    enabled: true,
    endpoints: [
      {
        url: "https://notice.example.test",
        method: "POST",
        body: "{{message}}",
      },
    ],
  });
  axios.defaults.adapter = async (request) => {
    notices.push(String(request.data));
    return {
      config: request,
      data: {},
      headers: {},
      status: 200,
      statusText: "OK",
    };
  };
  t.after(() => {
    Object.assign(http, originalHttp);
    axios.defaults.adapter = originalAdapter;
    rmSync(directory, { recursive: true, force: true });
  });

  const normal: string[] = [];
  for (const method of ["log", "warn", "error"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => {
      normal.push(args.join(" "));
    });
  }
  const debugLog = t.mock.method(logger, "debug", () => {});
  const cookies = /SESSDATA|bili_jct|jar-session|jar-csrf|header-session/;

  for (const code of [90001, -352]) {
    normal.length = 0;
    notices.length = 0;
    debugLog.mock.resetCalls();
    const requestConfig = {
      adapter: (async (request) => ({
        config: request,
        data: { code, message: "refused" },
        headers: {},
        status: 200,
        statusText: "OK",
      })) satisfies AxiosAdapter,
      headers: { Cookie: "SESSDATA=header-session" },
      metadata: { feedPage: 3 },
    };
    await assert.rejects(client.get("/list", requestConfig));

    const output = normal.join("\n");
    assert.match(output, new RegExp(`Code: ${code}\n`));
    assert.match(output, /Feed page: 3\n/);
    assert.match(output, /baseURL: .*\/toview\/list\n/);
    assert.match(output, /Response: .*refused/s);
    assert.doesNotMatch(output, cookies);
    assert.doesNotMatch(output, /Config:/);

    const dump = debugLog.mock.calls
      .map((call) => String(call.arguments[0]))
      .find((line) => line.startsWith("API Error:"));
    assert.ok(dump);
    for (const value of ["jar-session", "jar-csrf", "header-session"]) {
      assert.ok(dump.includes(value), `debug dump lacks ${value}`);
    }
    assert.match(dump, /Config:/);
    // -352 sends its own account notice instead of the dump.
    if (code === 90001) assert.deepEqual(notices, [dump]);
  }
});

test("caller-handled business codes are not logged as errors", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hantang-api-expected-"));
  const state = new StateManager(join(directory, "state.json"));
  state.updateTicket("test-ticket", Math.floor(Date.now() / 1000) + 7200);
  const client = createAccountToViewClient(
    new CookieJar(),
    join(directory, "cookies.txt"),
    state,
    "test-account",
  );
  const adapter: AxiosAdapter = async (request) => ({
    config: request,
    data: {
      code: 4101133,
      message: "请求数据发生错误，请刷新或稍后重试",
    },
    headers: {},
    status: 200,
    statusText: "OK",
  });

  const originalConsoleError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  const requestConfig = {
    adapter,
    rawApiErrors: true,
    metadata: { expectedApiCodes: [4101133] },
  };
  try {
    await assert.rejects(
      client.get("/feed/all", requestConfig),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 4101133);
        return true;
      },
    );
  } finally {
    console.error = originalConsoleError;
    rmSync(directory, { recursive: true, force: true });
  }

  assert.equal(errors.join("\n"), "");
});

test("raw API mode preserves account authentication and risk-control errors", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hantang-api-auth-"));
  const state = new StateManager(join(directory, "state.json"));
  state.updateTicket("test-ticket", Math.floor(Date.now() / 1000) + 7200);
  const client = createAccountToViewClient(
    new CookieJar(),
    join(directory, "cookies.txt"),
    state,
    "auth-account",
  );
  try {
    for (const code of [4100000, -352, -101]) {
      const adapter: AxiosAdapter = async (request) => ({
        config: request,
        data: { code, message: "authentication unavailable" },
        headers: {},
        status: 200,
        statusText: "OK",
      });
      await assert.rejects(
        client.post("/add", "csrf=test", {
          adapter,
          rawApiErrors: true,
        } as RequestConfig),
        (error: unknown) => isAccountAuthError(error) && error.code === code,
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("HTTP 412 is a risk-control refusal for a client with a login", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hantang-api-412-"));
  const state = new StateManager(join(directory, "state.json"));
  state.updateTicket("test-ticket", Math.floor(Date.now() / 1000) + 7200);
  const client = createAccountToViewClient(
    new CookieJar(),
    join(directory, "cookies.txt"),
    state,
    "blocked-account",
  );
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const adapter: AxiosAdapter = async (request) => {
    throw new AxiosError(
      "Request failed with status code 412",
      "ERR_BAD_REQUEST",
      request,
      {},
      {
        config: request,
        data: "<html></html>",
        headers: {},
        status: 412,
        statusText: "Precondition Failed",
      },
    );
  };
  try {
    await assert.rejects(client.get("/web", { adapter }), (error: unknown) =>
      isRiskControlError(error),
    );
    // Without a login there is no account to pause.
    await assert.rejects(
      playerClient.get("/wbi/v2", { adapter }),
      (error: unknown) =>
        !isAccountAuthError(error) &&
        (error as { status?: number }).status === 412,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("missing dynamic content is recognized across error shapes", () => {
  const message =
    "MISS_MEDIALIST_DATA: dyn_id = 1172192284147449913, rid = 3931291464";

  assert.equal(
    missingResourceReason({
      message: "Request failed with status code 500",
      status: 500,
      code: 500,
      data: { code: 500, message },
    }),
    message,
  );
  assert.equal(
    missingResourceReason({
      message: "Request failed with status code 500",
      response: { status: 500, data: { code: 500, message } },
    }),
    message,
  );
  assert.equal(missingResourceReason({ message }), message);

  // Ordinary failures and other business codes stay retryable/observable.
  assert.equal(
    missingResourceReason({ message: "Request failed with status code 503" }),
    undefined,
  );
  assert.equal(
    missingResourceReason({ message: "MISSING_SOMETHING" }),
    undefined,
  );
  assert.equal(missingResourceReason(null), undefined);
});

function transportRetryClient() {
  const directory = mkdtempSync(join(tmpdir(), "hantang-api-transport-"));
  const state = new StateManager(join(directory, "state.json"));
  state.updateTicket("test-ticket", Math.floor(Date.now() / 1000) + 7200);
  const client = createAccountToViewClient(
    new CookieJar(),
    join(directory, "cookies.txt"),
    state,
    "test-account",
  );
  return { client, directory };
}

const timeout = (request: Parameters<AxiosAdapter>[0]) =>
  new AxiosError(
    "timeout of 30000ms exceeded",
    AxiosError.ECONNABORTED,
    request,
  );

test("a request that never gets an answer stops after the configured retries", async () => {
  const { client, directory } = transportRetryClient();
  let calls = 0;
  const adapter: AxiosAdapter = async (request) => {
    calls++;
    throw timeout(request);
  };
  const originalRetries = config.application.apiRetryTimes;
  const originalWait = config.application.apiWaitTime;
  config.application.apiRetryTimes = 3;
  config.application.apiWaitTime = 0;
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    await assert.rejects(
      client.get("/view/detail", {
        adapter,
        params: { bvid: "BV1secret" },
        headers: { Cookie: "SESSDATA=cookie-secret" },
      }),
      (error: unknown) => isTransportFailureError(error),
    );
  } finally {
    console.warn = originalWarn;
    config.application.apiRetryTimes = originalRetries;
    config.application.apiWaitTime = originalWait;
    rmSync(directory, { recursive: true, force: true });
  }

  assert.equal(calls, 4);
  const warning = warnings.join("\n");
  assert.match(warning, /after 3 retries/);
  assert.match(warning, /\/view\/detail/);
  assert.match(warning, /timeout of 30000ms exceeded/);
  assert.doesNotMatch(warning, /cookie-secret|BV1secret/);
});

test("a retry that succeeds within the limit resolves the call", async () => {
  const { client, directory } = transportRetryClient();
  let calls = 0;
  const adapter: AxiosAdapter = async (request) => {
    calls++;
    if (calls < 3) throw timeout(request);
    return {
      config: request,
      data: { code: 0, data: { ok: true } },
      headers: {},
      status: 200,
      statusText: "OK",
    };
  };
  const originalRetries = config.application.apiRetryTimes;
  const originalWait = config.application.apiWaitTime;
  config.application.apiRetryTimes = 3;
  config.application.apiWaitTime = 0;
  try {
    const response = await client.get("/view/detail", { adapter });
    assert.deepEqual(response.data, { code: 0, data: { ok: true } });
    assert.equal(calls, 3);
  } finally {
    config.application.apiRetryTimes = originalRetries;
    config.application.apiWaitTime = originalWait;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("gone content and caller-handled answers are not counted as failures", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hantang-api-counts-"));
  const state = new StateManager(join(directory, "state.json"));
  state.updateTicket("test-ticket", Math.floor(Date.now() / 1000) + 7200);
  const cookieJar = new CookieJar();
  await cookieJar.setCookie(
    "bili_jct=csrf; Domain=bilibili.com",
    "https://www.bilibili.com/",
  );
  const client = createAccountToViewClient(
    cookieJar,
    join(directory, "cookies.txt"),
    state,
    "count-account",
  );
  const answer = (status: number, data: unknown): AxiosAdapter => {
    return async (request) => {
      const response = {
        config: request,
        data,
        headers: {},
        status,
        statusText: "",
      };
      if (status === 200) return response;
      throw new AxiosError("failed", "ERR", request, {}, response);
    };
  };
  // Routes of this client are relative: /add, /del, /gone, /refused.
  const results = async () =>
    (await apiRequestsTotal.get()).values.map(({ labels, value }) => [
      (labels as { route: string }).route,
      (labels as { result: string }).result,
      value,
    ]);
  const errorLog = t.mock.method(logger, "error", () => {});
  t.mock.method(logger, "debug", () => {});
  const account = { uid: "1", cookieJar, toViewClient: client };
  try {
    apiRequestsTotal.reset();
    for (const code of [90003, 90001]) {
      client.defaults.adapter = answer(200, { code });
      assert.equal(await mutateWatchLater(account, 1n, "add"), code);
    }
    for (const status of [200, 500]) {
      await assert.rejects(
        client.get("/gone", {
          adapter: answer(status, {
            code: 500,
            message: "MISS_MEDIALIST_DATA: rid = 1",
          }),
        }),
      );
    }
    assert.deepEqual(await results(), [
      ["/add", "success", 2],
      ["/gone", "success", 2],
    ]);
    assert.equal(errorLog.mock.callCount(), 0);

    apiRequestsTotal.reset();
    // A caller that handles a risk-control refusal still did not get its data.
    await assert.rejects(
      client.get("/refused", {
        adapter: answer(200, { code: -352 }),
        rawApiErrors: true,
        metadata: { expectedApiCodes: [-352] },
      } as never),
    );
    client.defaults.adapter = answer(200, { code: -702 });
    await mutateWatchLater(account, 1n, "add");
    assert.deepEqual(await results(), [
      ["/refused", "error", 1],
      ["/add", "error", 1],
    ]);

    // A used-up delete quota is waited out, so it is no failure either.
    apiRequestsTotal.reset();
    errorLog.mock.resetCalls();
    assert.equal(await mutateWatchLater(account, 1n, "delete"), -702);
    assert.deepEqual(await results(), [["/del", "success", 1]]);
    assert.equal(errorLog.mock.callCount(), 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

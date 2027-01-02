import { inspect } from "node:util";
import axios, {
  type AxiosError,
  type AxiosInstance,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import { wrapper } from "axios-cookiejar-support";
import type { CookieJar } from "tough-cookie";
import { config } from "../config";
import { StateManager } from "../core/state";
import {
  apiErrorsByCodeTotal,
  apiRequestDurationSeconds,
  apiRequestsTotal,
} from "../metrics/registry";
import {
  createCookieJarFromNetscape,
  getAllCookiesAsString,
  parseNetscapeCookieFile,
  writeCookieJarToNetscape,
} from "../utils/cookieFile";
import { getRandomDelay, sleep } from "../utils/datetime";
import { logger } from "../utils/logger";
import { notifyWarning } from "../utils/notifier/notifier";
import { EndpointErrorAlerts } from "./endpointErrors";
import { generateBiliTicket } from "./signatures/biliTicket";
import { buildSignedQuery } from "./signatures/wbiSignature";

export interface RequestConfig extends InternalAxiosRequestConfig {
  noRetry?: boolean;
  /** Set on re-sent attempts so a failed attempt is not retried again. */
  transportRetryAttempt?: boolean;
  rawApiErrors?: boolean;
  metadata?: {
    startTime?: number;
    silent?: boolean;
    proxyDetailLoginFallback?: boolean;
    /** 1-based page number when paging through the dynamic feed. */
    feedPage?: number;
    /** Return raw responses even when the body has no Bilibili JSON code. */
    skipApiChecks?: boolean;
    /**
     * Business codes the caller already handles as normal control flow.
     * They are rejected like any other business error but logged at debug
     * level instead of dumping the request config and response as an error.
     * They count as successful requests, except login and risk-control
     * refusals, which stay failures.
     */
    expectedApiCodes?: readonly number[];
  };
}

const inspectForLog = (value: unknown): string =>
  inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null });

enum ApiErrorCode {
  Success = 0,
  NotLoggedIn = -101, // 账号未登录
  CookieExpired = 4100000, // Cookie/authentication expired
  RiskControlFailed = -352, // 风控失败
}

enum ApiErrorResponseCode {
  IpBanned = 416, // IP has been banned
}

/** Bilibili's risk control also refuses with this status and an HTML page. */
const RISK_CONTROL_HTTP_STATUS = 412;

/** First wait after bilibili's risk control refuses an account's requests. */
export const RISK_CONTROL_FIRST_PAUSE_MS = 4 * 3600 * 1000;
/** Wait before each further retry while risk control keeps refusing. */
export const RISK_CONTROL_REPEAT_PAUSE_MS = 24 * 3600 * 1000;

const ACCOUNT_REFUSAL_CODES: readonly number[] = [
  ApiErrorCode.NotLoggedIn,
  ApiErrorCode.CookieExpired,
  ApiErrorCode.RiskControlFailed,
];

/** Guard against requests that never receive a response (axios defaults to none). */
const REQUEST_TIMEOUT_MS = 30_000;

const endpointErrorAlerts = new EndpointErrorAlerts(notifyWarning, () => {
  logger.warn("Failed to deliver API endpoint error-rate notification");
});
const state = new StateManager();
const notifiedAccountAuthFailures = new Set<string>();

/**
 * A request kept failing without an HTTP answer (timeout, connection error or
 * HTTP 524) through every allowed retry. Callers can tell it apart from an
 * answer Bilibili gave, because the video or page was never actually checked.
 */
export class TransportFailureError extends Error {
  readonly status: number | undefined;
  readonly code: number | undefined;
  readonly data: unknown;

  constructor(
    message: string,
    details: { status?: number; code?: number; data?: unknown },
  ) {
    super(message);
    this.name = "TransportFailureError";
    this.status = details.status;
    this.code = details.code;
    this.data = details.data;
  }
}

export function isTransportFailureError(
  error: unknown,
): error is TransportFailureError {
  return error instanceof TransportFailureError;
}

function isTransportFailure(error: unknown): error is AxiosError {
  if (!axios.isAxiosError(error)) return false;
  return !error.response || error.response.status === 524;
}

export class AccountAuthError extends Error {
  readonly code: number;
  readonly accountLabel: string;

  constructor(code: number, accountLabel: string, message: string) {
    super(message);
    this.name = "AccountAuthError";
    this.code = code;
    this.accountLabel = accountLabel;
  }
}

export function isAccountAuthError(error: unknown): error is AccountAuthError {
  return error instanceof AccountAuthError;
}

/**
 * Bilibili refused the request for risk-control reasons: code -352, or HTTP 412
 * on a client with a login.
 */
export function isRiskControlError(error: unknown): error is AccountAuthError {
  return (
    isAccountAuthError(error) && error.code === ApiErrorCode.RiskControlFailed
  );
}

/**
 * Bilibili answers with `MISS_*_DATA` when a dynamic references content that no
 * longer exists, e.g. the HTTP 500 `MISS_MEDIALIST_DATA: dyn_id = …, rid = …`
 * for a collection that was deleted or made private. Retrying cannot help.
 */
const MISSING_RESOURCE_MESSAGE = /^MISS_[A-Z0-9_]*DATA\b/;

function payloadMessage(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const message = (payload as { message?: unknown }).message;
  return typeof message === "string" ? message : undefined;
}

/**
 * Extract the missing-content reason from an API error or response payload.
 *
 * Understands both the plain rejection objects produced by this client
 * (`{ message, status, code, data }`) and raw axios errors.
 */
export function missingResourceReason(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as {
    message?: unknown;
    data?: unknown;
    response?: { data?: unknown };
  };
  for (const payload of [candidate.data, candidate.response?.data, candidate]) {
    const message = payloadMessage(payload);
    if (message && MISSING_RESOURCE_MESSAGE.test(message)) return message;
  }
  return undefined;
}

/**
 * A request that bilibili answered with a `MISS_*_DATA` business code.
 *
 * The payload is kept so callers can tell which resource disappeared, but the
 * condition is expected (deleted/private content) and must not be logged as an
 * unexpected API failure or notified to operators.
 */
export class MissingResourceError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, data: unknown) {
    super(
      `API Error: code ${code} (${payloadMessage(data) ?? "missing data"})`,
    );
    this.name = "MissingResourceError";
    this.code = code;
    this.data = data;
  }
}

async function notifyAccountAuthFailureOnce(
  accountLabel: string,
  code: number,
  message: string,
): Promise<void> {
  const key = `${accountLabel}:${code}`;
  if (notifiedAccountAuthFailures.has(key)) return;
  notifiedAccountAuthFailures.add(key);
  await notifyWarning(message);
}

/** Report that risk control refused an account and build the error for it. */
async function riskControlRefusal(
  accountLabel: string,
  httpStatus?: number,
): Promise<AccountAuthError> {
  const detail = httpStatus === undefined ? "" : ` (HTTP ${httpStatus})`;
  logger.error(
    `[account=${accountLabel}] Risk control failed${detail}; this account's requests are paused and will retry later.\n` +
      `[account=${accountLabel}] 风控失败，该账号的请求已暂停，稍后自动重试。`,
  );
  await notifyAccountAuthFailureOnce(
    accountLabel,
    ApiErrorCode.RiskControlFailed,
    `[account=${accountLabel}] Risk control failed${detail}; this account's requests are paused and retry automatically after a wait.\n` +
      `[account=${accountLabel}] 风控失败，该账号的请求已暂停，等待一段时间后自动重试。`,
  );
  return new AccountAuthError(
    ApiErrorCode.RiskControlFailed,
    accountLabel,
    `Risk control failed for account ${accountLabel}${detail}`,
  );
}

function hostLabel(baseURL: string | undefined): string {
  if (!baseURL) return "unknown";
  try {
    return new URL(baseURL).hostname || "unknown";
  } catch {
    return "unknown";
  }
}

export function routeLabel(url: string | undefined): string {
  if (!url) return "unknown";

  let path = url.split("?", 1)[0] || "/";
  try {
    path = new URL(url).pathname;
  } catch {
    // Relative URLs are expected for project API calls.
  }

  const normalized = path
    .split("/")
    .map((segment) => {
      if (/^\d+$/.test(segment)) return ":id";
      if (/^(av|bv)[a-z0-9]+$/i.test(segment)) return ":id";
      return segment;
    })
    .join("/");

  return normalized || "/";
}

function recordApiRequest(
  baseURL: string | undefined,
  url: string | undefined,
  result: "success" | "error" | "retry",
  durationMs?: number,
  reason?: string,
): void {
  const labels = {
    host: hostLabel(baseURL),
    route: routeLabel(url),
  };

  apiRequestsTotal.inc({ ...labels, result });
  endpointErrorAlerts.record(labels.host, labels.route, result, reason);
  if (durationMs !== undefined && durationMs >= 0) {
    apiRequestDurationSeconds.observe(labels, durationMs / 1000);
  }
}

function apiCodeLabel(data: unknown): string | null {
  if (!data || typeof data !== "object" || !("code" in data)) {
    return null;
  }

  const code = (data as { code?: unknown }).code;
  if (typeof code !== "number" && typeof code !== "string") {
    return null;
  }

  return String(code);
}

// Singleton cookie jar manager for cookie file support
let globalCookieJar: CookieJar | null = null;
let globalCookieJarInitFailed = false;
let cookieFilePath: string | null = null;

function getGlobalCookieJar(): CookieJar | null {
  if (!config.bilibili.cookieFile) return null;
  if (!globalCookieJar && !globalCookieJarInitFailed) {
    try {
      const cookies = parseNetscapeCookieFile(config.bilibili.cookieFile);
      globalCookieJar = createCookieJarFromNetscape(
        cookies,
        config.bilibili.cookieFile,
      );
      cookieFilePath = config.bilibili.cookieFile;
    } catch (error) {
      // A single invalid global cookie file must not abort process startup;
      // per-account loaders and cookie-free clients keep working.
      globalCookieJarInitFailed = true;
      logger.error(
        `Failed to initialize the global cookie jar from ${config.bilibili.cookieFile}; continuing without it.`,
        error,
      );
      return null;
    }
  }
  return globalCookieJar;
}

/**
 * Simulate a browser visit to a specific page with appropriate referrer
 * @param url The URL to visit
 * @param referrer The referrer to set in headers
 */
export const simulateBrowserVisit = async (
  url: string,
  referrer?: string,
): Promise<void> => {
  try {
    await sleep(getRandomDelay(500, 1000));

    await axios.get(url, {
      headers: {
        "User-Agent": state.lastUA,
        Referer: referrer || "https://www.bilibili.com/",
      },
    });

    logger.debug(`Simulated visit to ${url}`);
  } catch (error) {
    logger.warn(`Failed to simulate visit to ${url}: ${error}`);
  }
};

interface CreateClientOptions {
  skipCookie?: boolean;
  /** Explicit cookie jar (overrides global jar; for per-account clients) */
  cookieJar?: CookieJar;
  /** Path to persist the explicit jar to (required when cookieJar is provided) */
  cookieFilePath?: string;
  /** State manager to use for ticket renewal (defaults to shared global StateManager) */
  stateManager?: StateManager;
  /** Human-readable account label for logging/account-scoped auth failures */
  accountLabel?: string;
}

type CookieJarAxiosDefaults = AxiosInstance["defaults"] & {
  jar?: CookieJar;
};

// axios 1.20 ships separate type declarations for its CommonJS and ESM entry
// points. axios-cookiejar-support is ESM-only, so its `wrapper` signature uses
// the ESM types while this CommonJS project resolves axios to the CJS types.
// Both describe the same runtime object; align `wrapper` on our type here.
const wrapWithCookieJar = wrapper as unknown as (
  instance: AxiosInstance,
) => AxiosInstance;

function createClient(
  baseURL: string,
  optionsOrSkip?: boolean | CreateClientOptions,
): AxiosInstance {
  const options: CreateClientOptions =
    typeof optionsOrSkip === "boolean"
      ? { skipCookie: optionsOrSkip }
      : (optionsOrSkip ?? {});

  const skipCookie = options.skipCookie ?? false;
  const resolvedStateManager = options.stateManager ?? new StateManager();
  const ua = resolvedStateManager.lastUA;
  const accountLabel =
    options.accountLabel ??
    options.cookieFilePath ??
    config.bilibili.uid ??
    "global";

  // Determine which jar to use: explicit > global > none
  const jar =
    options.cookieJar !== undefined
      ? options.cookieJar
      : skipCookie
        ? null
        : getGlobalCookieJar();

  // Determine which file to persist the jar to
  const resolvedFilePath =
    options.cookieFilePath !== undefined
      ? options.cookieFilePath
      : cookieFilePath;

  const persistJar = () => {
    if (jar && resolvedFilePath) {
      writeCookieJarToNetscape(jar, resolvedFilePath);
    }
  };

  // If cookie jar is available, use axios-cookiejar-support
  const axiosInstance = jar
    ? wrapWithCookieJar(axios.create({ timeout: REQUEST_TIMEOUT_MS }))
    : axios.create({ timeout: REQUEST_TIMEOUT_MS });
  const client = axiosInstance;

  client.defaults.baseURL = baseURL;
  client.defaults.headers.common["User-Agent"] = ua;

  if (jar) {
    // Use tough-cookie jar for cookie management
    (client.defaults as CookieJarAxiosDefaults).jar = jar;
    client.defaults.withCredentials = true;
  } else if (!skipCookie) {
    // Fall back to manual cookie string from config
    client.defaults.headers.common.Cookie = getCookieString(
      resolvedStateManager,
      null,
    );
  }

  client.interceptors.request.use(async (reqConfig) => {
    // Set start time for performance tracking
    const existingMetadata = (reqConfig as RequestConfig).metadata || {};
    (reqConfig as RequestConfig).metadata = {
      ...existingMetadata,
      startTime: Date.now(),
    };

    if (!skipCookie && !resolvedStateManager.isTicketValid()) {
      logger.info("BiliTicket expired or not set, requesting a new one");
      const ticketData = await generateBiliTicket();
      if (ticketData) {
        resolvedStateManager.updateTicket(
          ticketData.ticket,
          ticketData.expiresAt,
        );
        if (!skipCookie) {
          reqConfig.headers.Cookie = getCookieString(resolvedStateManager, jar);
        }
      }
    }
    return reqConfig;
  });

  client.interceptors.response.use(
    async (response: AxiosResponse) => {
      const endTime = Date.now();
      const startTime =
        (response.config as RequestConfig).metadata?.startTime ?? 0;
      const timeUsed = endTime - startTime;
      const params = response.config.params
        ? ` params=${await buildSignedQuery(response.config.params).catch(
            () => "failed_to_sign",
          )}`
        : "";
      const data = response.config.data
        ? ` data=${JSON.stringify(response.config.data)}`
        : "";

      logger.debug(
        `[${new Date().toISOString()}] ${baseURL}${response.config.url}${params}${data} (${timeUsed}ms)`,
      );

      if (response.status === ApiErrorResponseCode.IpBanned) {
        recordApiRequest(
          baseURL,
          response.config.url,
          "error",
          timeUsed,
          "HTTP 416",
        );
        apiErrorsByCodeTotal.inc({ code: String(response.status) });
        logger.warn(
          `HTTP 416 from ${baseURL}${response.config.url}; request failed without stopping the process.`,
        );
        return Promise.reject(new Error("API Error: HTTP 416"));
      }

      const requestConfig = response.config as RequestConfig;
      const proxyDetailLoginRequired =
        skipCookie &&
        requestConfig.metadata?.proxyDetailLoginFallback === true &&
        response.data?.code === -403;

      if (proxyDetailLoginRequired) {
        recordApiRequest(baseURL, response.config.url, "success", timeUsed);
        return response;
      }

      const logicalApiCode = apiCodeLabel(response.data);
      if (logicalApiCode && logicalApiCode !== String(ApiErrorCode.Success)) {
        apiErrorsByCodeTotal.inc({ code: logicalApiCode });
      }

      // Handle non-success response codes
      if (
        !requestConfig.metadata?.skipApiChecks &&
        response.data.code !== ApiErrorCode.Success &&
        response.data.code !== 404 &&
        response.data.code !== -404 &&
        response.data.code !== 62012 &&
        response.data.code !== 62002 &&
        response.data.code !== 62004
      ) {
        // Deleted/private content referenced by a dynamic is a normal answer,
        // not a failed request. Report it with the payload intact so callers
        // can skip it, but stay quiet in logs and notifications.
        const missing = missingResourceReason(response.data);
        if (missing) {
          recordApiRequest(baseURL, response.config.url, "success", timeUsed);
          logger.debug(
            `${baseURL}${response.config.url} reports missing content (${missing}); not retrying.`,
          );
          return Promise.reject(
            new MissingResourceError(response.data.code, response.data),
          );
        }

        const feedPage = requestConfig.metadata?.feedPage;
        const expectedCode =
          requestConfig.metadata?.expectedApiCodes?.includes(
            response.data.code,
          ) ?? false;
        recordApiRequest(
          baseURL,
          response.config.url,
          expectedCode && !ACCOUNT_REFUSAL_CODES.includes(response.data.code)
            ? "success"
            : "error",
          timeUsed,
          `code=${response.data.code}` +
            (feedPage === undefined ? "" : ` page=${feedPage}`) +
            (response.data.message ? ` ${response.data.message}` : ""),
        );
        let message = "";
        if (expectedCode) {
          logger.debug(
            `API code ${response.data.code} from ${baseURL}${response.config.url} is handled by the caller` +
              (feedPage === undefined ? "" : ` (feed page ${feedPage})`) +
              (response.data.message ? `: ${response.data.message}` : ""),
          );
        } else {
          const summary =
            `API Error:\n` +
            `Code: ${response.data.code}\n` +
            (feedPage === undefined ? "" : `Feed page: ${feedPage}\n`) +
            `baseURL: ${baseURL + response.config.url}\n`;
          const answer = `Response: ${inspectForLog(response.data || "No message")}`;
          message = `${summary}Config: ${inspectForLog(response.config)}\n${answer}`;
          // The request config holds the Cookie header and cookie jar, so the
          // error line leaves it out; debug output and notices get everything.
          logger.error(summary + answer);
          logger.debug(message);
        }

        // A client without a stored login has no account to disable or pause.
        // When the caller handles an account-auth code itself, hand it the code.
        if (
          skipCookie &&
          expectedCode &&
          (response.data.code === ApiErrorCode.NotLoggedIn ||
            response.data.code === ApiErrorCode.CookieExpired ||
            response.data.code === ApiErrorCode.RiskControlFailed)
        ) {
          return Promise.reject({
            message: `API Error: code ${response.data.code}`,
            status: response.status,
            code: response.data.code,
            data: response.data,
          });
        }

        if (response.data.code === ApiErrorCode.NotLoggedIn) {
          if (skipCookie) {
            return Promise.reject(
              new Error(`API Error: code ${response.data.code}`),
            );
          }
          logger.error(
            `[account=${accountLabel}] Account is not logged in; disabling this authenticated account.\n` +
              `[account=${accountLabel}] 账号未登录，将停用该账号的鉴权任务。`,
          );
          await notifyAccountAuthFailureOnce(
            accountLabel,
            response.data.code,
            `[account=${accountLabel}] Account is not logged in; authenticated account tasks will be disabled.\n` +
              `[account=${accountLabel}] 账号未登录，将停用该账号的鉴权任务。`,
          );
          throw new AccountAuthError(
            response.data.code,
            accountLabel,
            `Account not logged in for account ${accountLabel}`,
          );
        }

        if (response.data.code === ApiErrorCode.CookieExpired) {
          if (skipCookie) {
            return Promise.reject(
              new Error(`API Error: code ${response.data.code}`),
            );
          }
          logger.error(
            `[account=${accountLabel}] Cookie has expired; disabling this authenticated account.\n` +
              `[account=${accountLabel}] Cookie 已过期，将停用该账号的鉴权任务。`,
          );
          await notifyAccountAuthFailureOnce(
            accountLabel,
            response.data.code,
            `[account=${accountLabel}] Cookie has expired; authenticated account tasks will be disabled.\n` +
              `[account=${accountLabel}] Cookie 已过期，将停用该账号的鉴权任务。`,
          );
          throw new AccountAuthError(
            response.data.code,
            accountLabel,
            `Cookie expired for account ${accountLabel}`,
          );
        }

        if (response.data.code === ApiErrorCode.RiskControlFailed) {
          if (skipCookie) {
            return Promise.reject(
              new Error(`API Error: code ${response.data.code}`),
            );
          }
          throw await riskControlRefusal(accountLabel);
        }

        if ((response.config as RequestConfig).rawApiErrors) {
          return Promise.reject({
            message: `API Error: code ${response.data.code}`,
            status: response.status,
            code: response.data.code,
            data: response.data,
          });
        }

        // We must await notify before rejecting, otherwise the message might not be sent
        if (
          !expectedCode &&
          !(response.config as RequestConfig).metadata?.silent
        ) {
          await notifyWarning(message);
        }

        return Promise.reject(
          new Error(`API Error: code ${response.data.code}`),
        );
      }

      // Persist cookies if Set-Cookie header is present and using cookie jar
      const setCookieHeader = response.headers["set-cookie"];
      if (setCookieHeader && jar) {
        persistJar();
      }

      recordApiRequest(baseURL, response.config.url, "success", timeUsed);
      return response;
    },
    async (error) => {
      const errorConfig = error.config as RequestConfig | undefined;
      const startTime = errorConfig?.metadata?.startTime ?? Date.now();
      const durationMs = Date.now() - startTime;
      const status = error.response?.status;

      if (status === ApiErrorResponseCode.IpBanned) {
        recordApiRequest(
          baseURL,
          errorConfig?.url,
          "error",
          durationMs,
          "HTTP 416",
        );
        apiErrorsByCodeTotal.inc({ code: String(status) });
        logger.warn(
          `HTTP 416 from ${baseURL}${errorConfig?.url ?? ""}; request failed without stopping the process.`,
        );
        return Promise.reject({
          message: error.message,
          code: status,
          data: error.response?.data,
        });
      }

      if (!errorConfig?.noRetry && isTransportFailure(error)) {
        // A re-sent attempt hands its failure back to the loop below instead
        // of starting a new retry cycle of its own.
        if (errorConfig?.transportRetryAttempt) return Promise.reject(error);
        return retryTransportFailure(client, error, baseURL, durationMs);
      }
      // Deleted content can also be answered with HTTP 500.
      recordApiRequest(
        baseURL,
        errorConfig?.url,
        missingResourceReason(error) ? "success" : "error",
        durationMs,
        status === undefined
          ? `${error.code ?? "network error"}: ${error.message}`
          : `HTTP ${status}: ${error.message}`,
      );
      if (status === RISK_CONTROL_HTTP_STATUS && !skipCookie) {
        throw await riskControlRefusal(accountLabel, status);
      }
      return Promise.reject({
        message: error.message,
        status,
        code: error.response?.status,
        data: error.response?.data,
      });
    },
  );

  return client;
}

/**
 * Re-send a request that got no HTTP answer, at most `apiRetryTimes` times.
 * After the last failed attempt it rejects with a TransportFailureError.
 */
async function retryTransportFailure(
  client: AxiosInstance,
  firstError: AxiosError,
  baseURL: string | undefined,
  firstDurationMs: number,
): Promise<AxiosResponse> {
  const retries = Math.max(0, config.application.apiRetryTimes);
  const original = firstError.config as RequestConfig | undefined;
  let lastError = firstError;
  let durationMs = firstDurationMs;
  for (let attempt = 1; attempt <= retries && original; attempt++) {
    recordApiRequest(baseURL, original.url, "retry", durationMs);
    await sleep(config.application.apiWaitTime);
    const startedAt = Date.now();
    try {
      const attemptConfig: RequestConfig = {
        ...original,
        transportRetryAttempt: true,
      };
      return await client(attemptConfig);
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
      lastError = error;
      durationMs = Date.now() - startedAt;
    }
  }

  const reason = `${lastError.code ?? "network error"}: ${lastError.message}`;
  recordApiRequest(baseURL, original?.url, "error", durationMs, reason);
  logger.warn(
    `Giving up on ${hostLabel(baseURL)} ${routeLabel(original?.url)} after ${retries} retries: ${reason}`,
  );
  return Promise.reject(
    new TransportFailureError(lastError.message, {
      status: lastError.response?.status,
      code: lastError.response?.status,
      data: lastError.response?.data,
    }),
  );
}

function getCookieString(
  stateManager: StateManager,
  jar?: CookieJar | null,
): string {
  const resolvedJar = jar !== undefined ? jar : getGlobalCookieJar();

  // If using cookie jar, use the full cookie string from the jar
  if (resolvedJar) {
    let cookie = getAllCookiesAsString(resolvedJar);
    if (stateManager.biliTicket) {
      cookie += `; bili_ticket=${stateManager.biliTicket}`;
    }
    return cookie;
  }

  // Fall back to config values (existing behavior)
  let cookie = `SESSDATA=${config.bilibili.sessdata || ""}`;

  if (config.bilibili.csrfToken) {
    cookie += `; bili_jct=${config.bilibili.csrfToken}`;
  }

  if (stateManager.biliTicket) {
    cookie += `; bili_ticket=${stateManager.biliTicket}`;
  }

  return cookie;
}

/**
 * Create a dynamic API client for a specific account (cookie jar + state).
 * Used by AccountContext to give each cookie file its own authenticated client.
 */
export function createAccountDynamicClient(
  baseURL: string,
  cookieJar: CookieJar,
  accountCookieFilePath: string,
  stateManager: StateManager,
  accountLabel?: string,
): AxiosInstance {
  return createClient(baseURL, {
    accountLabel,
    cookieJar,
    cookieFilePath: accountCookieFilePath,
    stateManager,
  });
}

export function createAccountWebInterfaceClient(
  cookieJar: CookieJar,
  accountCookieFilePath: string,
  stateManager: StateManager,
  accountLabel?: string,
): AxiosInstance {
  return createClient("https://api.bilibili.com/x/web-interface", {
    accountLabel,
    cookieJar,
    cookieFilePath: accountCookieFilePath,
    stateManager,
  });
}

export function createAccountPlayerClient(
  cookieJar: CookieJar,
  accountCookieFilePath: string,
  stateManager: StateManager,
  accountLabel?: string,
): AxiosInstance {
  return createClient("https://api.bilibili.com/x/player", {
    accountLabel,
    cookieJar,
    cookieFilePath: accountCookieFilePath,
    stateManager,
  });
}

export function createAccountRelationClient(
  cookieJar: CookieJar,
  accountCookieFilePath: string,
  stateManager: StateManager,
  accountLabel?: string,
): AxiosInstance {
  return createClient("https://api.bilibili.com/x/relation", {
    accountLabel,
    cookieJar,
    cookieFilePath: accountCookieFilePath,
    stateManager,
  });
}

export function createAccountToViewClient(
  cookieJar: CookieJar,
  accountCookieFilePath: string,
  stateManager: StateManager,
  accountLabel?: string,
): AxiosInstance {
  return createClient("https://api.bilibili.com/x/v2/history/toview", {
    accountLabel,
    cookieJar,
    cookieFilePath: accountCookieFilePath,
    stateManager,
  });
}

export const dynamicClient = createClient(
  "https://api.bilibili.com/x/polymer/web-dynamic/v1",
);

/**
 * Looks up the original of a forwarded dynamic, through the proxy when one is
 * configured. It holds no login of its own: each request carries the Cookie
 * header of the account that asks, and response cookies are never stored.
 */
export const dynamicDetailClient = createClient(
  `${
    config.bilibili.dynamicProxyUrl ||
    config.bilibili.apiProxyUrl ||
    "https://api.bilibili.com"
  }/x/polymer/web-dynamic/v1`,
  true,
);

/** Anonymous keyword searches, through the proxy when one is configured. */
export const searchClient = createClient(
  `${config.bilibili.apiProxyUrl || "https://api.bilibili.com"}/x/web-interface`,
  true,
);

export const webInterfaceClient = createClient(
  config.bilibili.apiProxyUrl
    ? `${config.bilibili.apiProxyUrl}/x/web-interface`
    : "https://api.bilibili.com/x/web-interface",
  !!config.bilibili.apiProxyUrl,
);

// Direct client without proxy for fallback
export const webInterfaceDirectClient = createClient(
  "https://api.bilibili.com/x/web-interface",
);

/** Anonymous player lookups, through the proxy when one is configured. */
export const playerClient = createClient(
  config.bilibili.apiProxyUrl
    ? `${config.bilibili.apiProxyUrl}/x/player`
    : "https://api.bilibili.com/x/player",
  true,
);

export const playerDirectClient = createClient(
  "https://api.bilibili.com/x/player",
);

export const favoriteClient = createClient(
  config.bilibili.apiProxyUrl
    ? `${config.bilibili.apiProxyUrl}/x/v3/fav`
    : "https://api.bilibili.com/x/v3/fav",
  true,
);

export const favoriteDirectClient = createClient(
  "https://api.bilibili.com/x/v3/fav",
  true,
);

export const relationClient = createClient(
  "https://api.bilibili.com/x/relation",
);

export const toViewClient = createClient(
  "https://api.bilibili.com/x/v2/history/toview",
);

export const accountClient = createClient("https://account.bilibili.com/api");

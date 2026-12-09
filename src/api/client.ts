import axios, { AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { debugLogger } from './debugLogger';

interface RetriableRequestConfig extends InternalAxiosRequestConfig {
  _csrfRetried?: boolean;
}

interface CsrfTokenPair {
  headerName: string;
  requestToken: string;
}

// In local Vite dev mode, always use the same-origin '/web' Vite proxy so stale
// VITE_API_BASE_URL process overrides cannot bypass the local YARP gateway proxy.
const resolveBaseUrl = (): string => {
  if (import.meta.env.DEV) {
    return '/web';
  }
  return import.meta.env.VITE_API_BASE_URL || '/web';
};

const baseURL = resolveBaseUrl();

const apiClient = axios.create({
  baseURL,
  withCredentials: true,
  timeout: 10000,
});

const SENSITIVE_KEY_PATTERN = /password|secret|token|jwt|cookie|authorization|xsrf|csrf/i;
const JWT_VALUE_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const COOKIE_JWT_PATTERN = /(bechat_local_jwt|__Antiforgery)=[^;\s]+/gi;

function redactSensitiveForLog(value: unknown, depth = 0): unknown {
  if (depth > 5 || value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return value
      .replace(JWT_VALUE_PATTERN, '[REDACTED_JWT]')
      .replace(COOKIE_JWT_PATTERN, '$1=[REDACTED]');
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveForLog(item, depth + 1));
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(record)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        sanitized[key] = '[REDACTED]';
      } else {
        sanitized[key] = redactSensitiveForLog(val, depth + 1);
      }
    }
    return sanitized;
  }

  return value;
}

let cachedCsrf: CsrfTokenPair | null = null;
let csrfFetchPromise: Promise<CsrfTokenPair> | null = null;

export function clearCachedCsrfToken(): void {
  cachedCsrf = null;
  csrfFetchPromise = null;
}

async function ensureCsrfToken(normalizedBaseUrl: string): Promise<CsrfTokenPair> {
  if (cachedCsrf && cachedCsrf.requestToken) {
    return cachedCsrf;
  }

  if (!csrfFetchPromise) {
    const csrfUrl = `${normalizedBaseUrl || '/web'}/auth/csrf-token`;
    csrfFetchPromise = axios
      .get(csrfUrl, { withCredentials: true, timeout: 10000 })
      .then((res) => {
        const pair: CsrfTokenPair = {
          headerName: res.data?.headerName || 'X-XSRF-TOKEN',
          requestToken: res.data?.token || res.data?.requestToken || '',
        };
        cachedCsrf = pair;
        debugLogger.addLog('API', 'IN', `200 OK | GET ${csrfUrl}`, {
          status: res.status,
          data: redactSensitiveForLog(res.data),
        });
        return pair;
      })
      .finally(() => {
        csrfFetchPromise = null;
      });
  }

  return csrfFetchPromise;
}

function isCsrfExemptAuthPath(url: string | undefined): boolean {
  if (!url) return false;
  return (
    url.startsWith('/auth/login') ||
    url.startsWith('/auth/register') ||
    url.startsWith('/auth/forgot-password') ||
    url.startsWith('/auth/reset-password') ||
    url.startsWith('/auth/confirm-email') ||
    url.startsWith('/auth/resend-confirmation-email')
  );
}

function isAuthSessionTransitionPath(url: string | undefined): boolean {
  if (!url) return false;
  return (
    url.startsWith('/auth/login') ||
    url.startsWith('/auth/logout') ||
    url.startsWith('/auth/register')
  );
}

/**
 * Normalizes legacy `/api/*` frontend paths to the exact YARP Gateway Web BFF contract:
 *   - `/api/auth/*`          -> `/auth/*`          (resolves to `/web/auth/*`)
 *   - `/api/Conversations*`  -> `/chat/conversations*` (resolves to `/web/chat/conversations*`)
 *   - `/api/Users*`          -> `/chat/users*`     (resolves to `/web/chat/users*`)
 *   - `/api/Messages*`       -> `/chat/messages*`  (resolves to `/web/chat/messages*`)
 *   - `/api/Groups*`         -> `/chat/groups*`    (resolves to `/web/chat/groups*`)
 */
function normalizeYarpGatewayPath(rawUrl: string | undefined, normalizedBaseUrl: string): string | undefined {
  if (!rawUrl || !normalizedBaseUrl.endsWith('/web') || !rawUrl.startsWith('/api/')) {
    return rawUrl;
  }

  const withoutApi = rawUrl.substring(4); // e.g. "/auth/login" or "/Conversations/..."
  if (withoutApi.startsWith('/auth/')) {
    return withoutApi;
  }

  const qIdx = withoutApi.indexOf('?');
  const pathPart = qIdx === -1 ? withoutApi : withoutApi.substring(0, qIdx);
  const queryPart = qIdx === -1 ? '' : withoutApi.substring(qIdx);

  const nextSlash = pathPart.indexOf('/', 1);
  const controllerSegment =
    nextSlash === -1 ? pathPart.substring(1) : pathPart.substring(1, nextSlash);
  const tailPath = nextSlash === -1 ? '' : pathPart.substring(nextSlash);

  const lowerController = controllerSegment.toLowerCase();
  if (
    lowerController === 'conversations' ||
    lowerController === 'users' ||
    lowerController === 'messages' ||
    lowerController === 'groups'
  ) {
    return `/chat/${lowerController}${tailPath}${queryPart}`;
  }

  return withoutApi;
}

// Request interceptor: route normalization, CSRF propagation, and redacted debug logging.
apiClient.interceptors.request.use(
  async (config) => {
    const normalizedBaseURL = (config.baseURL || '').replace(/\/$/, '');
    config.url = normalizeYarpGatewayPath(config.url, normalizedBaseURL);

    const method = (config.method || 'get').toUpperCase();
    const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);

    if (isMutating && !isCsrfExemptAuthPath(config.url)) {
      const csrf = await ensureCsrfToken(normalizedBaseURL);
      if (csrf.requestToken) {
        if (!config.headers) {
          config.headers = new AxiosHeaders();
        }
        config.headers.set(csrf.headerName, csrf.requestToken);
      }
    }

    const fullUrl = config.baseURL
      ? `${normalizedBaseURL}${config.url}`
      : config.url;

    const plainHeaders =
      config.headers && typeof config.headers.toJSON === 'function'
        ? config.headers.toJSON()
        : { ...(config.headers || {}) };

    debugLogger.addLog('API', 'OUT', `${method} ${fullUrl}`, {
      headers: redactSensitiveForLog(plainHeaders),
      params: redactSensitiveForLog(config.params),
      data: redactSensitiveForLog(config.data),
    });

    return config;
  },
  (error) => {
    debugLogger.addLog('API', 'OUT', 'REQUEST_ERROR', redactSensitiveForLog(error));
    return Promise.reject(error);
  }
);

// Response interceptor: refreshes CSRF cache on auth transitions, handles CSRF 400 rotation & 401 session expiry.
apiClient.interceptors.response.use(
  (response) => {
    if (isAuthSessionTransitionPath(response.config.url)) {
      clearCachedCsrfToken();
    }

    const fullUrl = response.config.baseURL
      ? `${response.config.baseURL.replace(/\/$/, '')}${response.config.url}`
      : response.config.url;

    debugLogger.addLog(
      'API',
      'IN',
      `${response.status} OK | ${response.config.method?.toUpperCase()} ${fullUrl}`,
      {
        status: response.status,
        data: redactSensitiveForLog(response.data),
      }
    );

    return response;
  },
  async (error) => {
    const originalConfig = error.config as RetriableRequestConfig | undefined;
    const fullUrl = originalConfig?.baseURL
      ? `${originalConfig.baseURL.replace(/\/$/, '')}${originalConfig.url}`
      : originalConfig?.url;

    const errorDetails = {
      message: error.message,
      status: error.response?.status,
      statusText: error.response?.statusText,
      data: redactSensitiveForLog(error.response?.data),
    };

    debugLogger.addLog(
      'API',
      'IN',
      `ERROR ${error.response?.status || 'NET'} | ${originalConfig?.method?.toUpperCase()} ${fullUrl}`,
      errorDetails
    );

    // If antiforgery cookie/token rotated after an auth change, refresh CSRF once and retry automatically.
    const problemTitle = String(error.response?.data?.title || '');
    if (
      error.response?.status === 400 &&
      originalConfig &&
      !originalConfig._csrfRetried &&
      problemTitle.toLowerCase().includes('antiforgery')
    ) {
      originalConfig._csrfRetried = true;
      clearCachedCsrfToken();
      return apiClient.request(originalConfig);
    }

    // Clear local session state and CSRF cache when a protected endpoint returns 401.
    if (
      error.response?.status === 401 &&
      originalConfig &&
      !originalConfig.url?.includes('/auth/')
    ) {
      clearCachedCsrfToken();
      localStorage.removeItem('auth_session');
      window.dispatchEvent(new Event('auth_session_expired'));
    }

    return Promise.reject(error);
  }
);

export default apiClient;

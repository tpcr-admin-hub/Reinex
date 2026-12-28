import { getAuthClient } from '@/lib/supabase-manager.js';
import { buildApiErrorMessage as buildApiErrorText, createNetworkError, decorateErrorForDisplay } from '@/lib/error-support.js';
import { usableSessionToken } from '@/lib/access-token.js';
import { getActiveOrgId } from '@/lib/active-org.js';

/** An error with the Hebrew text of an ended session. */
function createSignedOutError() {
  /** @type {any} */
  const error = new Error('ההתחברות פגה. התחברו מחדש ונסו שוב.');
  error.code = 'invalid_or_expired_token';
  return error;
}

/** The token from the auth client, which refreshes an expired session first. */
async function resolveBearerToken() {
  const { data, error } = await getAuthClient().auth.getSession();
  if (error?.name === 'AuthRetryableFetchError') throw createNetworkError(error);

  const token = data?.session?.access_token;
  if (error || !token) throw createSignedOutError();
  return token;
}

/** The url and headers every call shares: a valid token, the org of this tab, and the query. */
async function prepareRequest(path, { session, accessToken, headers: customHeaders, params, json = false }) {
  const explicitToken = typeof accessToken === 'string' ? accessToken.trim() : '';
  const token = explicitToken || usableSessionToken(session) || await resolveBearerToken();
  const headers = createAuthorizationHeaders(customHeaders, `Bearer ${token}`, {
    includeJsonContentType: json,
    orgId: getActiveOrgId(),
  });
  return { url: buildUrl(path, params), headers };
}

function buildUrl(path, params) {
  const normalizedPath = String(path || '')
    .replace(/^\/+/, '')
    .replace(/^api\//, '');
  const url = `/api/${normalizedPath}`;
  if (!params || typeof params !== 'object') return url;

  const searchParams = new URLSearchParams();
  for (const [key, rawValue] of Object.entries(params)) {
    if (!key || rawValue === null || rawValue === undefined) continue;
    for (const entry of Array.isArray(rawValue) ? rawValue : [rawValue]) {
      if (entry !== null && entry !== undefined) searchParams.append(key, String(entry));
    }
  }
  const query = searchParams.toString();
  return query ? `${url}${url.includes('?') ? '&' : '?'}${query}` : url;
}

function createAuthorizationHeaders(customHeaders = {}, bearer, { includeJsonContentType = false, orgId = '' } = {}) {
  const headers = includeJsonContentType
    ? { 'Content-Type': 'application/json', ...customHeaders }
    : { ...customHeaders };

  headers.Authorization = bearer;
  headers.authorization = bearer;
  headers['X-Supabase-Authorization'] = bearer;
  headers['x-supabase-authorization'] = bearer;
  headers['x-supabase-auth'] = bearer;

  if (orgId) {
    headers['x-org-id'] = orgId;
  }

  return headers;
}

// error.message for a failed call (docs/project-rules/20, "The product speaks Hebrew"); the API
// code itself stays on the error through decorateApiError. Display with resolveUserErrorMessage.
function buildApiErrorMessage(payload, status) {
  return buildApiErrorText(payload, status);
}

function decorateApiError(error, payload, status) {
  // Status, public code and time for describeError ("פירוט השגיאה" and the support copy).
  decorateErrorForDisplay(error, payload, status);
  if (payload) {
    error.data = payload;
  }
  const code = payload?.message || payload?.error || payload?.details || payload?.description || payload?.title || null;
  if (code) {
    error.code = code;
    error.apiCode = code;
  }
  const errorId = payload?.error_id || payload?.support_code || null;
  if (errorId) {
    error.error_id = errorId;
    error.supportCode = errorId;
  }
  return error;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function assertOk(response, payload) {
  if (response.ok) return;
  throw decorateApiError(
    new Error(buildApiErrorMessage(payload, response.status)),
    payload,
    response.status,
  );
}

export async function authenticatedFetch(path, { session, accessToken, headers: customHeaders, params, body, ...rest } = {}) {
  // The browser writes the content type of a file upload itself, with its boundary.
  const isFormData = body instanceof FormData;
  const { url, headers } = await prepareRequest(path, {
    session, accessToken, headers: customHeaders, params, json: !isFormData,
  });
  const requestBody = body && typeof body === 'object' && !isFormData ? JSON.stringify(body) : body;
  const response = await fetch(url, { ...rest, headers, body: requestBody });

  let payload = null;
  const contentType = response.headers?.get?.('content-type') || '';
  if (contentType.toLowerCase().includes('application/json')) {
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
  }

  assertOk(response, payload);
  return payload;
}

export async function authenticatedFetchBlob(path, { session, accessToken, headers: customHeaders, params, ...rest } = {}) {
  const { url, headers } = await prepareRequest(path, { session, accessToken, headers: customHeaders, params });
  const response = await fetch(url, { ...rest, headers });
  if (!response.ok) assertOk(response, parseJson(await response.text()));
  return response.blob();
}

export async function authenticatedFetchText(path, { session, accessToken, headers: customHeaders, params, ...rest } = {}) {
  const { url, headers } = await prepareRequest(path, { session, accessToken, headers: customHeaders, params });
  const response = await fetch(url, { ...rest, headers });
  const text = await response.text();
  assertOk(response, response.ok ? null : parseJson(text));
  return text;
}

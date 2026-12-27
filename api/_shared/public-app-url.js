/* eslint-env node */

import { isLocalSupabase, normalizeString } from './org-bff.js';

/**
 * Links the product sends (invitations, password reset, form links) carry tokens, so their address comes
 * only from a known one: the configured public address, or a request origin that is allow-listed.
 * - APP_PUBLIC_APP_URL (or its older names below): this deployment's public address.
 * - APP_ALLOWED_PUBLIC_ORIGINS: further addresses it is served from, comma separated ("https://host",
 *   "host" or "*.host").
 * With the local Supabase stack, localhost origins are allowed too. With nothing configured the links go
 * to the product's own address.
 */
const PRODUCT_ADDRESS = 'https://reinex.thepcrunners.com';

function readHeader(req, key) {
  const headers = req?.headers || {};
  const direct = headers[key];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();

  const lowerKey = String(key || '').toLowerCase();
  for (const [headerName, headerValue] of Object.entries(headers)) {
    if (String(headerName || '').toLowerCase() === lowerKey && typeof headerValue === 'string' && headerValue.trim()) {
      return headerValue.trim();
    }
  }
  return '';
}

function toUrlOrigin(value) {
  const normalized = normalizeString(value);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

function normalizeOriginRule(rule) {
  return String(rule || '').trim().toLowerCase().replace(/\/$/, '');
}

function parseAllowedOriginRules(env) {
  const raw = normalizeString(
    env?.APP_ALLOWED_PUBLIC_ORIGINS ||
    env?.ALLOWED_PUBLIC_ORIGINS ||
    env?.PUBLIC_APP_ALLOWED_ORIGINS,
  );
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => normalizeOriginRule(item))
    .filter(Boolean);
}

function matchesAllowedRule(origin, rule) {
  const normalizedOrigin = normalizeOriginRule(origin);
  const normalizedRule = normalizeOriginRule(rule);
  if (!normalizedOrigin || !normalizedRule) return false;

  if (normalizedRule.startsWith('*.')) {
    const suffix = normalizedRule.slice(1);
    try {
      return new URL(normalizedOrigin).hostname.toLowerCase().endsWith(suffix);
    } catch {
      return false;
    }
  }

  if (normalizedRule.includes('://')) {
    return normalizedOrigin === normalizedRule;
  }

  try {
    return new URL(normalizedOrigin).hostname.toLowerCase() === normalizedRule;
  } catch {
    return false;
  }
}

function isLoopbackOrigin(parsed) {
  return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname.endsWith('.localhost');
}

function isAllowedPublicOrigin(origin, env) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (isLoopbackOrigin(parsed)) return isLocalSupabase(env);
  if (parsed.protocol !== 'https:') return false;
  return parsed.origin === toUrlOrigin(normalizeConfiguredBaseUrl(env))
    || parseAllowedOriginRules(env).some((rule) => matchesAllowedRule(parsed.origin, rule));
}

function normalizeConfiguredBaseUrl(env) {
  return normalizeString(
    env?.APP_PUBLIC_APP_URL ||
    env?.PUBLIC_APP_URL ||
    env?.VITE_PUBLIC_APP_URL ||
    env?.VITE_APP_BASE_URL ||
    env?.VITE_SITE_URL ||
    env?.SITE_URL ||
    env?.FRONTEND_URL,
  ).replace(/\/$/, '');
}

/** The address to build links from: an allow-listed request origin, else the configured one, else the product's. */
export function resolvePublicAppBaseUrl(req, env) {
  const forwardedHost = readHeader(req, 'x-forwarded-host') || readHeader(req, 'host');
  const requestOrigins = [
    readHeader(req, 'origin'),
    readHeader(req, 'referer'),
    readHeader(req, 'x-ms-original-url'),
    forwardedHost ? `${readHeader(req, 'x-forwarded-proto') || 'https'}://${forwardedHost}` : '',
  ].map(toUrlOrigin);
  return requestOrigins.find((origin) => isAllowedPublicOrigin(origin, env))
    || normalizeConfiguredBaseUrl(env)
    || PRODUCT_ADDRESS;
}

function normalizeHashRoute(hashRoute) {
  const trimmed = normalizeString(hashRoute || '/');
  const withoutLeadingHash = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  const withoutHashQuery = withoutLeadingHash.split('?')[0];
  if (!withoutHashQuery) return '/';
  return withoutHashQuery.startsWith('/') ? withoutHashQuery : `/${withoutHashQuery}`;
}

export function buildPublicAppHashRouteUrl(req, env, hashRoute) {
  const baseUrl = resolvePublicAppBaseUrl(req, env);
  return `${baseUrl}/#${normalizeHashRoute(hashRoute)}`;
}

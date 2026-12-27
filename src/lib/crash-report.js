/**
 * What is recorded when a screen crashes: enough to find the code, and nothing about people.
 * The error's message is left out on purpose, because it can quote what was on the screen.
 */
import { captureAnalyticsEvent, sanitizeAnalyticsUrl } from './analytics/posthog.js';
import { ChunkLoadError } from './chunk-reload.js';

const STACK_FRAME = /^\s*at |@/;
const CODE_PLACE = /([\w.-]+\.(?:mjs|jsx?))(?:\?[^:\s)]*)?:(\d+):(\d+)/;

function firstCodePlace(stack) {
  for (const line of String(stack || '').split('\n')) {
    const place = STACK_FRAME.test(line) ? line.match(CODE_PLACE) : null;
    if (place) return `${place[1]}:${place[2]}:${place[3]}`;
  }
  return '';
}

export function describeCrash(error, { boundary, hash = '' }) {
  const name = typeof error?.name === 'string' && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error';
  return {
    boundary,
    route: sanitizeAnalyticsUrl(hash || '#/'),
    error_name: name,
    code_place: firstCodePlace(error?.stack),
    page_file_missing: error instanceof ChunkLoadError,
  };
}

export function reportCrash(error, boundary) {
  try {
    captureAnalyticsEvent('ui_crash', describeCrash(error, { boundary, hash: globalThis.location?.hash }));
  } catch {
    // Reporting must never break the recovery screen.
  }
}

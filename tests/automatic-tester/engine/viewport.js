/**
 * The browser window of a scenario: `config.viewport` ({ "width": 375, "height": 812 } for a phone)
 * or the desktop size.
 */
export const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });

export function scriptViewport(script) {
  return script?.config?.viewport ?? DEFAULT_VIEWPORT;
}

/** What is wrong with a scenario's `config.viewport`, or null. */
export function viewportIssue(script) {
  const { width, height } = scriptViewport(script);
  const isSize = (value) => Number.isInteger(value) && value >= 200 && value <= 4000;
  return isSize(width) && isSize(height)
    ? null
    : 'config.viewport needs a whole "width" and "height" between 200 and 4000';
}

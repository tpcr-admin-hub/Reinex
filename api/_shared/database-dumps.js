/* eslint-env node */
import { utcFileStamp } from './local-time.js';

/** The encrypted dumps of the whole database that a release takes before it changes the database. */
export const DUMP_PREFIX = 'database-dumps/';
export const KEPT_DUMPS = 3;
// An older dump stays at least this long, so that a run of new files cannot push the good ones out in a day.
export const DUMP_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// A dump also holds what was deleted from the system since, so none stays longer, the last ones included
// (owner decision 2026-12-28).
export const DUMP_MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000;

const NAME = /^database-dumps\/(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})-(\d{2})-[0-9a-f]{8}\.tar\.gz\.age$/;

/** A new name; the caller never chooses one, so an upload cannot replace an existing file. */
export function newDumpKey(now, random) {
  return `${DUMP_PREFIX}${utcFileStamp(now)}-${random}.tar.gz.age`;
}

export const isDumpKey = (key) => typeof key === 'string' && NAME.test(key);

/** The time (UTC) in the name, which the server wrote. */
function takenAt(key) {
  const [, date, hour, minute, second] = NAME.exec(key);
  return Date.parse(`${date}T${hour}:${minute}:${second}Z`);
}

/** What the nightly run deletes, whatever the number of dumps. */
export function outdatedDumps(files, now) {
  return files.map((file) => file.key).filter((key) => isDumpKey(key) && now - takenAt(key) > DUMP_MAX_AGE_MS);
}

/** What to delete after `latest` was verified: beyond the last three, and older than a week. */
export function expiredDumps(files, latest, now) {
  return files.map((file) => file.key).filter(isDumpKey).sort().reverse()
    .slice(KEPT_DUMPS)
    .filter((key) => key !== latest && now - takenAt(key) > DUMP_MIN_AGE_MS);
}

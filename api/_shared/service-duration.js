/** A service's length: whole minutes, at most one day. The server and the services screen both use it. */
const MAX_DURATION_MINUTES = 24 * 60;

export const isServiceDuration = (minutes) => Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_DURATION_MINUTES;

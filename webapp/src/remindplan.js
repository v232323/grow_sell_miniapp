// When the reminder question may be asked: the first time at a good moment, again
// after 3 days, for the last time after 14 more. Pure, so the tests can run it.
const DAY = 86400000;
const WAIT = [0, 3 * DAY, 14 * DAY]; // before question 1, 2, 3
export const NEVER = WAIT.length;

// log = { n: questions asked so far, last: when the last one was }
export function due(log, now) {
  if (log.n >= NEVER) return false;
  // A clock set back must not silence the question for good.
  return log.n === 0 || now - log.last >= WAIT[log.n] || now < log.last - DAY;
}
export function askedOnce(log, now) { return { n: log.n + 1, last: now }; }

const VISIBLE_HEAD = 4;
const VISIBLE_TAIL = 4;
// A short operator-chosen key (for example ACCESS_API_KEY=1234567890, stored
// as ik_1234567890) would be mostly revealed by head + tail, so show them only
// when at least this many characters stay hidden.
const MIN_HIDDEN = 16;

/**
 * Short form of a secret for log lines: enough to tell which key it is, not
 * enough to use or guess it.
 *
 * - Long values keep the first 4 and last 4 characters: `ik_0...cdef`.
 * - Values that would leave fewer than 16 characters hidden become `***`.
 * - Empty or missing values become `(unset)`.
 */
export function maskSecretForLog(value: string | null | undefined): string {
  if (!value) {
    return '(unset)';
  }
  if (value.length < VISIBLE_HEAD + MIN_HIDDEN + VISIBLE_TAIL) {
    return '***';
  }
  return `${value.slice(0, VISIBLE_HEAD)}...${value.slice(-VISIBLE_TAIL)}`;
}

import { emailSchema } from '@insforge/shared-schemas';

const GENERATED_DOMAIN = 'users.noreply.oauth.local';
const X_DOMAIN = 'users.noreply.x.local';

/** The undeliverable address of an account whose provider gave none we can use. */
export function generatedEmail(userId: string): string {
  return `${userId}@${GENERATED_DOMAIN}`;
}

function isPlaceholderEmail(email: string): boolean {
  return [GENERATED_DOMAIN, X_DOMAIN].includes(email.split('@').pop()?.toLowerCase() ?? '');
}

/**
 * An address the provider reported without confirming it, in the form password sign-up
 * would store it, so that password reset and email codes find the account. Empty if it is
 * not a usable address or imitates one of our placeholders.
 */
export function normalizeClaimedEmail(email: string): string {
  const parsed = emailSchema.max(254).safeParse(email.trim());
  return parsed.success && !isPlaceholderEmail(parsed.data) ? parsed.data : '';
}

/**
 * SQL condition: the address in `auth.users` is the one in parameter `param`. Case is ignored
 * only between plain ASCII addresses. Lowercasing in Unicode can turn a different address into
 * the same text (the Kelvin sign becomes k), so any other address has to match exactly.
 */
export function emailMatches(param: `$${number}`): string {
  const isAscii = (value: string) => `octet_length(${value}) = char_length(${value})`;
  return `(email = ${param} OR (lower(email) = lower(${param})
           AND ${isAscii('email')} AND ${isAscii(param)}))`;
}

/** The same comparison as `emailMatches`, for two addresses at hand. */
export function isSameEmail(a: string, b: string): boolean {
  const isAscii = (value: string) => Buffer.byteLength(value) === value.length;
  return a === b || (isAscii(a) && isAscii(b) && a.toLowerCase() === b.toLowerCase());
}

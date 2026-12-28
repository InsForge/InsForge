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

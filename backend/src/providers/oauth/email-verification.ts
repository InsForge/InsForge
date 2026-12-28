/**
 * Whether a provider claim explicitly says "verified".
 *
 * Fails closed: only `true` and the string `"true"` (some OIDC providers, Apple among
 * them, serialize booleans as strings) count. Truthiness is not enough, because the
 * string `"false"` is truthy.
 */
export function isVerifiedClaim(value: unknown): boolean {
  return value === true || value === 'true';
}

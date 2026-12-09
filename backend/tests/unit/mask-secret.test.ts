import { describe, expect, it } from 'vitest';

import { maskSecretForLog } from '../../src/utils/mask-secret.js';

const HEX_64 = '0123456789abcdef'.repeat(4);

describe('maskSecretForLog', () => {
  it('keeps only the first 4 and last 4 characters of a generated API key', () => {
    // generateApiKey(): 'ik_' + 32 random bytes as hex
    expect(maskSecretForLog(`ik_${HEX_64}`)).toBe('ik_0...cdef');
  });

  it('keeps only the first 4 and last 4 characters of a generated anon key', () => {
    // generateAnonKey(): 'anon_' + 32 random bytes as hex
    expect(maskSecretForLog(`anon_${HEX_64}`)).toBe('anon...cdef');
  });

  it('masks keys from deploy/setup.sh (20 random bytes as hex)', () => {
    expect(maskSecretForLog(`ik_${HEX_64.slice(0, 40)}`)).toBe('ik_0...4567');
    expect(maskSecretForLog(`anon_${HEX_64.slice(0, 40)}`)).toBe('anon...4567');
  });

  it('drops every middle character', () => {
    expect(maskSecretForLog('ik_aMIDDLE-PART-THAT-MUST-NOT-LEAKwxyz')).toBe('ik_a...wxyz');
  });

  it('shows head and tail only when at least 16 characters stay hidden', () => {
    // 24 characters: 4 shown + 16 hidden + 4 shown
    expect(maskSecretForLog('abcd0123456789ABCDEFwxyz')).toBe('abcd...wxyz');
    // 23 characters: only 15 would stay hidden
    expect(maskSecretForLog('abcd0123456789ABCDEwxyz')).toBe('***');
  });

  it('hides a short operator-supplied key completely', () => {
    // ACCESS_API_KEY=1234567890 is stored as ik_1234567890
    expect(maskSecretForLog('ik_1234567890')).toBe('***');
    expect(maskSecretForLog('anon_short')).toBe('***');
    expect(maskSecretForLog('x')).toBe('***');
  });

  it('reports a missing value as (unset)', () => {
    expect(maskSecretForLog('')).toBe('(unset)');
    expect(maskSecretForLog(undefined)).toBe('(unset)');
    expect(maskSecretForLog(null)).toBe('(unset)');
  });
});

import { escapeLdapFilterValue } from './directoryLookup';
import { isAccountEnabled } from './ldapFacts';

describe('escapeLdapFilterValue', () => {
  it('escapes filter metacharacters', () => {
    expect(escapeLdapFilterValue('a*)(uid=*')).toBe('a\\2a\\29\\28uid=\\2a');
    expect(escapeLdapFilterValue('back\\slash')).toBe('back\\5cslash');
  });
  it('leaves normal values alone', () => {
    expect(escapeLdapFilterValue('jane.doe@example.com')).toBe('jane.doe@example.com');
  });
});

describe('isAccountEnabled', () => {
  it('reads AD userAccountControl bit 2', () => {
    expect(isAccountEnabled('512')).toBe(true); // normal account
    expect(isAccountEnabled('514')).toBe(false); // normal + disabled
  });
  it('reads plain status attributes', () => {
    expect(isAccountEnabled('active')).toBe(true);
    expect(isAccountEnabled('Disabled')).toBe(false);
    expect(isAccountEnabled(undefined)).toBe(true);
  });
});

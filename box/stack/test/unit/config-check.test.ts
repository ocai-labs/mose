import { describe, expect, it } from 'vitest';
import { checkComposeSource, checkProductConfig, checkTestOverride } from '../../src/config-check.ts';

describe('checker failure behavior', () => {
  it.each([null, {}, [], { services: {} }])('rejects an absent/malformed product: %j', input => {
    expect(checkProductConfig(input)).toEqual(
      expect.arrayContaining([expect.objectContaining({ service: '$project', rule: 'SERVICE_SET' })]),
    );
  });
  it('does not let a test override substitute for an invalid product', () => {
    expect(checkTestOverride({}, { services: {} })).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: 'SERVICE_SET' })]),
    );
  });
  it.each(['$VARIABLE', '${VARIABLE:-false}', '$$VARIABLE'])('rejects source dollars: %s', value => {
    expect(checkComposeSource(`services: {'agent-core': {privileged: ${value}}}`)).toContainEqual(
      expect.objectContaining({ rule: 'COMPOSE_INTERPOLATION' }),
    );
  });
  it.each(['env_file', '"env_file"', "'env_file'"])('rejects block and flow YAML env_file keys: %s', key => {
    for (const source of [`services:\n  agent-core:\n    ${key}: []\n`, `services: {'agent-core': {${key}: []}}`]) {
      expect(checkComposeSource(source)).toContainEqual(expect.objectContaining({ rule: 'ENV_FILE' }));
    }
  });
});

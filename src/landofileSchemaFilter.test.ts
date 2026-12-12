import * as assert from 'assert';
import { suite, test } from 'mocha';
import type { ErrorObject } from 'ajv';
import { filterSchemaErrors, isKnownFalsePositive } from './landofileSchemaFilter';

function error(partial: Partial<ErrorObject>): ErrorObject {
  return { keyword: 'type', instancePath: '', schemaPath: '#', params: {}, ...partial } as ErrorObject;
}

suite('Landofile Schema Filter', () => {
  test('accepts a null service entry', () => {
    assert.ok(isKnownFalsePositive(error({ keyword: 'type', instancePath: '/services/database', data: null })));
  });

  test('keeps a type error on a nested service property', () => {
    assert.ok(!isKnownFalsePositive(error({ keyword: 'type', instancePath: '/services/appserver/ssl', data: 'yes' })));
  });

  test('accepts compose keys on services and free-form tooling options', () => {
    assert.ok(isKnownFalsePositive(error({ keyword: 'additionalProperties', instancePath: '/services/php', params: { additionalProperty: 'meUser' } })));
    assert.ok(isKnownFalsePositive(error({ keyword: 'additionalProperties', instancePath: '/tooling/deploy/options', params: { additionalProperty: 'token' } })));
  });

  test('accepts Lando 3 top-level keys but flags unknown ones', () => {
    assert.ok(isKnownFalsePositive(error({ keyword: 'additionalProperties', params: { additionalProperty: 'app_mount' } })));
    assert.ok(!isKnownFalsePositive(error({ keyword: 'additionalProperties', params: { additionalProperty: 'servcies' } })));
  });

  test('removes duplicates with the same path and message', () => {
    const errors = [
      error({ instancePath: '/services/node/type', keyword: 'pattern' }),
      error({ instancePath: '/services/node/type', keyword: 'pattern' }),
      error({ instancePath: '/services/node/ssl', keyword: 'type' }),
    ];
    const result = filterSchemaErrors(errors, e => e.keyword);
    assert.deepStrictEqual(result.map(r => r.error.instancePath), ['/services/node/type', '/services/node/ssl']);
  });
});

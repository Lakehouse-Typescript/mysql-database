import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MySqlError, isMySqlError } from 'mysql-database-typescript/errors';
import { isMySqlError as fromRoot } from 'mysql-database-typescript';

test('isMySqlError matches the public class and code', () => {
  assert.equal(fromRoot, isMySqlError);
  const error = new MySqlError('Duplicate key', { code: 'ER_DUP_ENTRY' });
  assert.ok(isMySqlError(error));
  assert.ok(isMySqlError(error, 'ER_DUP_ENTRY'));
  assert.ok(isMySqlError(error, 'different', 'ER_DUP_ENTRY'));
  assert.equal(isMySqlError(error, 'different'), false);
  assert.equal(isMySqlError({ code: 'ER_DUP_ENTRY' }), false);
  assert.equal(isMySqlError(null), false);
});

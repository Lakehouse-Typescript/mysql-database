import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MySqlError } from 'mysql-database-typescript';
import { MySqlError as CatalogError } from 'mysql-database-typescript/errors';

test('the error entry point preserves MySqlError identity', () => {
  assert.equal(CatalogError, MySqlError);
});

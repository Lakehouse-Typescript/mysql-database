import { MySqlError } from 'mysql-protocol';

export {
  MySqlError,
  MySqlProtocolError,
  type MySqlErrorCode,
  type MySqlErrorOptions,
} from 'mysql-protocol';

/** Match MySqlError and optionally narrow its code. */
export function isMySqlError<Value extends MySqlError['code']>(
  error: unknown,
  code: Value,
  ...others: Value[]
): error is MySqlError & { readonly code: Value };
export function isMySqlError(error: unknown, ...codes: MySqlError['code'][]): error is MySqlError;
export function isMySqlError(error: unknown, ...codes: MySqlError['code'][]): error is MySqlError {
  return error instanceof MySqlError && (codes.length === 0 || codes.includes(error.code));
}

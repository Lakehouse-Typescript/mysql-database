import { fail, unsupported } from './model.js';

// Node 22.15 supports source text and raw primitives. Keep the public types
// usable with the project's ES2023 TypeScript target.
const native = JSON as JSON & {
  rawJSON(source: string): object;
  isRawJSON(value: unknown): boolean;
};

export function jsonNumber(source: string) {
  return native.rawJSON(source);
}

export function parseJson(input: string, column?: string): unknown {
  try {
    return JSON.parse(input, (_key, value, context?: { source?: string }) => {
      if (typeof value !== 'number') return value;
      if (!Number.isFinite(value)) throw new RangeError('JSON number out of range');
      const source = context!.source!;
      // Revive numbers from their original tokens before rounding can merge IDs.
      return String(value) === source ? value : jsonNumber(source);
    });
  } catch {
    return fail('ER_INVALID_JSON_TEXT', 'Invalid JSON text' + (column ? ' in ' + column : ''));
  }
}

function lookup(value: unknown, path: string): unknown {
  if (!/^\$(?:\.\w+|\[\d+\])*$/.test(path)) unsupported('JSON path ' + path);
  for (const [, name, index] of path.matchAll(/\.(\w+)|\[(\d+)\]/g)) {
    if (index !== undefined) {
      // MySQL treats a non-array as a singleton for an array subscript.
      if (!Array.isArray(value)) {
        if (Number(index) === 0) continue;
        return undefined;
      }
      if (Number(index) >= value.length) return undefined;
      value = value[Number(index)];
    } else {
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        native.isRawJSON(value) ||
        !Object.hasOwn(value, name)
      )
        return undefined;
      value = (value as Record<string, unknown>)[name];
    }
  }
  return value;
}

export function extractJson(input: string, paths: string[], unquote: boolean) {
  if (!paths.length) fail('ER_WRONG_ARGUMENTS', 'Expected a JSON path');
  const root = parseJson(input);
  if (paths.length === 1) {
    const value = lookup(root, paths[0]);
    if (value === undefined) return null;
    return unquote && typeof value === 'string' ? value : JSON.stringify(value);
  }
  // A missing path contributes no element. A matched JSON null contributes one.
  const matches = paths.map((path) => lookup(root, path)).filter((value) => value !== undefined);
  return matches.length ? JSON.stringify(matches) : null;
}

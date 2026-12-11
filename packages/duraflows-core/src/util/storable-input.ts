import { InvalidArgumentError } from '../errors/index.js';

/**
 * Rules for caller input that the runtime persists, checked at entry so a value PostgreSQL would
 * refuse fails before any reservation, write or command side effect. Messages name the field and
 * never echo the value.
 *
 * - `text` columns reject U+0000 (22021). node-postgres replaces a lone surrogate with U+FFFD, so
 *   text accepts it, but the value read back differs from the one written.
 * - `jsonb` rejects U+0000 (22P05) and lone surrogates (22P02) in keys and string values.
 */

// With the `u` flag a valid surrogate pair is one code point, so `\p{Cs}` only matches a lone surrogate.
const NOT_JSONB_STORABLE = /\0|\p{Cs}/u;
const LONE_SURROGATE = /\p{Cs}/u;

function assertJsonbString(value: string, field: string): void {
  if (NOT_JSONB_STORABLE.test(value))
    throw new InvalidArgumentError(
      `${field} must not contain NUL characters or unpaired UTF-16 surrogates`,
    );
}

/** Rejects a string that a PostgreSQL `text` column cannot store. Non-strings are left to other checks. */
export function assertStorableText(value: unknown, field: string): void {
  if (typeof value === 'string' && value.includes('\0'))
    throw new InvalidArgumentError(`${field} must not contain NUL characters`);
}

/** An opaque idempotency key or fingerprint: nonblank, well-formed, at most 256 UTF-8 bytes, no NUL. */
export function assertIdempotencyIdentifier(value: unknown, field: string): void {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.includes('\0') ||
    LONE_SURROGATE.test(value) ||
    Buffer.byteLength(value, 'utf8') > 256
  ) {
    throw new InvalidArgumentError(
      `${field} must be a nonblank valid Unicode string of at most 256 UTF-8 bytes without NUL`,
    );
  }
}

/**
 * Requires a plain JSON value (no functions, undefined, BigInt, non-finite numbers, cycles, Dates or
 * class instances) whose keys and strings `jsonb` can store.
 */
export function assertJsonValue(
  value: unknown,
  field: string,
  ancestors = new Set<object>(),
): void {
  if (typeof value === 'string') return assertJsonbString(value, field);
  if (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return;
  if (typeof value !== 'object' || ancestors.has(value))
    throw new InvalidArgumentError(`${field} must be a JSON value`);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== null && Object.getPrototypeOf(prototype) !== null)
    throw new InvalidArgumentError(`${field} must contain only plain JSON objects`);
  ancestors.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertJsonValue(item, field, ancestors);
  } else {
    for (const [key, item] of Object.entries(value)) {
      assertJsonbString(key, field);
      assertJsonValue(item, field, ancestors);
    }
  }
  ancestors.delete(value);
}

/**
 * Checks a value as the stores write it to `jsonb`: its `JSON.stringify` form, so Dates, `toJSON`
 * and dropped members (undefined, functions) behave exactly as they will in the database.
 */
export function assertStorableJson(value: unknown, field: string): void {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new InvalidArgumentError(`${field} must be JSON-serializable`);
  }
  if (json !== undefined) assertJsonValue(JSON.parse(json), field);
}

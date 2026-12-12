/**
 * Filters Landofile schema errors down to the ones that are wrong in Lando 3.
 *
 * The published landofile-spec does not describe every key Lando 3 accepts, so a
 * literal schema check flags valid Landofiles. This module drops the known false
 * positives and removes duplicate errors that Ajv reports via several schema paths.
 *
 * @module landofileSchemaFilter
 */

import type { ErrorObject } from 'ajv';

/**
 * Top-level keys Lando 3 accepts that the published spec does not list.
 */
export const LANDO3_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'app_mount',
  'compose_env_file',
  'home',
  'keys',
]);

/**
 * Keys the schema check adds as required on top of the published spec.
 * Only `name` is required by Lando itself: an app without a recipe is valid.
 */
export const REQUIRED_TOP_LEVEL_KEYS: readonly string[] = ['name'];

/**
 * Returns true if Lando 3 accepts what this schema error complains about.
 */
export function isKnownFalsePositive(error: ErrorObject): boolean {
  const path = error.instancePath;

  // `database: ~` overrides nothing and is how compose services are listed in Lando.
  if (error.keyword === 'type' && error.data === null && /^\/services\/[^/]+$/.test(path)) {
    return true;
  }

  if (error.keyword === 'additionalProperties') {
    // Services pass any compose key through, and tooling options are free-form.
    if (path.startsWith('/services/') || path.startsWith('/tooling/')) {
      return true;
    }
    const property = (error.params as { additionalProperty?: string }).additionalProperty;
    if (path === '' && property !== undefined && LANDO3_TOP_LEVEL_KEYS.has(property)) {
      return true;
    }
  }

  return false;
}

/**
 * Drops known false positives and duplicates (same path and message).
 */
export function filterSchemaErrors(
  errors: readonly ErrorObject[],
  formatMessage: (error: ErrorObject) => string
): Array<{ error: ErrorObject; message: string }> {
  const seen = new Set<string>();
  const result: Array<{ error: ErrorObject; message: string }> = [];

  for (const error of errors) {
    if (isKnownFalsePositive(error)) {
      continue;
    }
    const message = formatMessage(error);
    const key = `${error.instancePath}\u0000${message}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({ error, message });
  }

  return result;
}

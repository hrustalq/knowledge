/**
 * Platform-agnostic TypeScript utilities.
 *
 * Buildless: consumers import these entries directly from source. Cross-file
 * imports use package self-references so Node can resolve them without a build.
 */
export { blankToNull } from '@knowledge/utils/blank-to-null';
export { definedProperties, type DefinedProperties } from '@knowledge/utils/defined-properties';
export { errorText } from '@knowledge/utils/error-text';
export { isRecord } from '@knowledge/utils/is-record';
export { stringArray } from '@knowledge/utils/string-array';
export { when } from '@knowledge/utils/when';

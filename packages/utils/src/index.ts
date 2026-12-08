/**
 * Platform-agnostic TypeScript utilities.
 *
 * Buildless: consumers import these entries directly from source. Cross-file
 * imports use package self-references so Node can resolve them without a build.
 */
export { definedProperties, type DefinedProperties } from '@knowledge/utils/defined-properties';
export { when } from '@knowledge/utils/when';

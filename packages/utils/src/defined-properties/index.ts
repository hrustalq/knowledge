/** The sparse-input shape produced by {@link definedProperties}. */
export type DefinedProperties<T extends Record<string, unknown>> = {
  [K in keyof T as undefined extends T[K] ? never : K]: Exclude<T[K], undefined>;
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/**
 * Returns a shallow copy without properties whose value is `undefined`.
 *
 * This is useful for patch objects and optional input where an absent property
 * means "not provided". Explicit values such as `null`, `false`, `0` and `''`
 * are preserved. Only own enumerable string-keyed properties are considered.
 * Properties that cannot be `undefined` remain required in the return type.
 */
export function definedProperties<T extends Record<string, unknown>>(values: T): DefinedProperties<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as DefinedProperties<T>;
}

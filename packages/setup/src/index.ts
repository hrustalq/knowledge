/**
 * Shared connect/install engine (#1780): harness capability descriptors, pure
 * file plans, JSON/TOML merge, and the POSIX shell + PowerShell emitters.
 * Buildless like the other workspace packages; cross-file imports use package
 * self-references so Node resolves them from source.
 */
export * from '@knowledge/setup/installer-shell';
export * from '@knowledge/setup/setup';
export * from '@knowledge/setup/capture-kit';
export * from '@knowledge/setup/skill-installer';
export * from '@knowledge/setup/harness';
export * from '@knowledge/setup/plan';
export * from '@knowledge/setup/merge';
export * from '@knowledge/setup/emit';

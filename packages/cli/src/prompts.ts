import * as p from '@clack/prompts';
import { CliError } from './errors.js';

/**
 * The interactive half of `knowledge init`: thin wrappers over `@clack/prompts`
 * so a cancelled prompt is one `CliError` (exit 130) and the call sites stay
 * readable. Prompts are only ever reached in a TTY without `--yes`.
 */
function unwrap<T>(value: T | symbol): T {
  if (p.isCancel(value)) throw new CliError('cancelled', 130);
  return value as T;
}

export const intro = (title: string): void => p.intro(title);
export const outro = (message: string): void => p.outro(message);
export const note = (message: string, title?: string): void => p.note(message, title);
export const logStep = (message: string): void => p.log.step(message);
export const logInfo = (message: string): void => p.log.info(message);
export const logWarn = (message: string): void => p.log.warn(message);
export const logError = (message: string): void => p.log.error(message);

export async function askText(
  message: string,
  opts: { placeholder?: string; defaultValue?: string; initialValue?: string; validate?: (value: string) => string | undefined } = {},
): Promise<string> {
  const answer = await p.text({
    message,
    ...(opts.placeholder ? { placeholder: opts.placeholder } : {}),
    ...(opts.defaultValue ? { defaultValue: opts.defaultValue } : {}),
    ...(opts.initialValue ? { initialValue: opts.initialValue } : {}),
    ...(opts.validate ? { validate: (value) => opts.validate!(value ?? '') } : {}),
  });
  return unwrap(answer as string | symbol).trim();
}

export async function askSecret(message: string): Promise<string> {
  const answer = await p.password({ message });
  return unwrap(answer as string | symbol).trim();
}

export interface Choice<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

export async function askSelect<T extends string>(message: string, choices: Choice<T>[], initialValue?: T): Promise<T> {
  const answer = await p.select<T>({
    message,
    options: choices.map((c) => ({ value: c.value, label: c.label, ...(c.hint ? { hint: c.hint } : {}) })) as p.Option<T>[],
    ...(initialValue ? { initialValue } : {}),
  });
  return unwrap(answer as T | symbol);
}

export async function askSearch(message: string, options: Choice<string>[]): Promise<string> {
  return unwrap<string>(await p.autocomplete<string>({ message, options }));
}

export async function askMulti<T extends string>(message: string, choices: Choice<T>[], initialValues?: T[]): Promise<T[]> {
  const answer = await p.multiselect<T>({
    message,
    options: choices.map((c) => ({ value: c.value, label: c.label, ...(c.hint ? { hint: c.hint } : {}) })) as p.Option<T>[],
    ...(initialValues ? { initialValues } : {}),
    required: true,
  });
  return unwrap(answer as T[] | symbol);
}

export async function askConfirm(message: string, initialValue: boolean): Promise<boolean> {
  const answer = await p.confirm({ message, initialValue });
  return unwrap(answer as boolean | symbol);
}

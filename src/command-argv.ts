import { isAbsolute } from 'node:path';

export const MAX_ARGUMENTS = 128;
export const MAX_ARGUMENT_LENGTH = 8192;

export function validCommandArgv(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_ARGUMENTS &&
    value.every(arg => typeof arg === 'string' && arg.length <= MAX_ARGUMENT_LENGTH && !arg.includes('\0')) &&
    isAbsolute(value[0]);
}

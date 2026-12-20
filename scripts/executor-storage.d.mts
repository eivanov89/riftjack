export function syncDirectory(dir: string): void;
export function replaceJson(path: string, value: unknown, beforeReplace?: () => void): void;
export function saveJson(path: string, value: unknown, previous?: unknown): void;

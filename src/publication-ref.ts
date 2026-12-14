// Input shape only. Git or the host helper validates the destination and history.
export function validPublicationBranch(branch: unknown): branch is string {
  return typeof branch === 'string' && !!branch && branch.length <= 255 && !branch.startsWith('-') && !/[\x00-\x20\x7f]/.test(branch);
}

export const fullObjectIdPattern = '^(?:[a-f0-9]{40}|[a-f0-9]{64})$';
const fullObjectId = new RegExp(fullObjectIdPattern);

export function isFullObjectId(value: unknown): value is string {
  return typeof value === 'string' && fullObjectId.test(value);
}

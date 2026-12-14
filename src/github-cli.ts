// Subscriptions select an operator-configured profile. PRs use the host's default.
export function githubCliEnvironment(configDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1' };
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_HOST', 'GH_REPO', 'GH_CONFIG_DIR']) {
    delete env[key];
  }
  if (configDir !== undefined) env.GH_CONFIG_DIR = configDir;
  return env;
}

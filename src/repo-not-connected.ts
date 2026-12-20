const VORTEX_INSTALL_URL = "https://github.com/apps/mergestorm-vortex/installations/new";
const WATCHED_REPOSITORIES_URL = "https://mergestorm.ai/settings#reviews";

export function repoNotConnectedMessage(owner: string, repo: string): string {
  return (
    `${owner}/${repo} is not connected to this account. Install Vortex on it (${VORTEX_INSTALL_URL}), ` +
    `or if Vortex is already installed, turn the repository on under Settings → Reviews (${WATCHED_REPOSITORIES_URL}).`
  );
}

export function workflowApprovalSteps(
  repository: { owner: string; repo: string },
  { prNumber, headSha }: { prNumber: number; headSha?: string | null },
  workflows: string | null,
): string {
  const url = `https://github.com/${repository.owner}/${repository.repo}/pull/${prNumber}`;
  return `GitHub waits for an approval before it runs the workflows of #${prNumber} at ${headSha ?? "its head"}${workflows?.trim() ? ` (${workflows.trim()})` : ""}. Tell the human: somebody with write access to ${repository.owner}/${repository.repo} has to press "Approve workflows to run" on the pull request (${url}). No commit helps: do not patch or push for this, do not re-run anything, and never approve the workflows yourself. With Auto land on, the PR goes on by itself after the approval; with Auto land off, it has to be queued again. Do not retarget the PR base.`;
}

/**
 * Commit-confirmation questions (`是否提交当前改动？` / `是否提交并推送…改动？`)
 * are long-lived decisions: users may click hours later, so they never expire
 * and are delivered after the task result when invoked from inside a task.
 */
export function isCommitConfirmationAsk(
  question: string,
  optionLabels: Array<string | undefined | null>,
): boolean {
  const q = String(question ?? '').trim();
  if (!q) return false;
  const labels = optionLabels.map((label) => String(label ?? '').trim()).filter(Boolean);
  const hasDecline = labels.some((label) => /暂不提交|先不提交/.test(label));
  if (!hasDecline) return false;
  const mentionsCommit = /提交.*改动/.test(q) || /是否提交/.test(q) || /(要|怎么|如何)提交/.test(q) || /git\s*commit/i.test(q);
  if (!mentionsCommit) return false;
  return labels.some((label) => /提交/.test(label) && !/暂不提交|先不提交/.test(label)) || /提交当前改动|是否提交/.test(q);
}

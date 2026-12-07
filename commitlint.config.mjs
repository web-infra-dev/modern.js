export default {
  extends: ['@commitlint/config-conventional'],
  // Only the PR-title check sets PR_TITLE. Keep Git-generated commit exceptions locally.
  defaultIgnores: process.env.PR_TITLE === undefined,
};

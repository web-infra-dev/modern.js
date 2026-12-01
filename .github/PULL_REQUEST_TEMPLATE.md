## Summary

<!-- Briefly explain the problem this PR solves, its main approach, and the resulting changes, including only the context reviewers need. Ground the summary in the actual diff, distinguish this PR's changes from existing capabilities, and do not invent unsupported motivations or conclusions. -->
<!-- Provide both English and Chinese summaries by default (English first; English-only is fine for non-Chinese contributors). Keep both concise. -->

## Related Links

<!--- Provide links of related issues or pages -->

## Validation Evidence

<!-- List the commands or temporary checks you ran and their results, including checks not run and why. New test files and fixtures are not required by default. -->

## Retained Tests and Exceptions

<!-- If permanent regression tests are needed, explain the user-visible behavior or public contract they protect and why existing coverage is insufficient. If none are retained, explain why the validation evidence is sufficient. -->
<!-- Review changes to package exports and entry files. Do not widen public exports solely to expose internals to unit tests. -->
<!-- For exceptions, state the rule, reason, expiry and human approver. New integration allowlist entries require maintainer approval and the approved-new-integration-fixture PR label. -->

## Checklist

<!--- Go over all the following points, and put an `x` in all the boxes that apply. -->

- [ ] I have added a changeset via `pnpm run change` if published package behavior changes.
- [ ] I have updated the documentation where needed.
- [ ] I have recorded validation evidence and the rationale for retained tests or exceptions.

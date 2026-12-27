# BrowserService acceptance

- `mode-b-sidecar.test.cjs` exercises control, privacy, input races, lifecycle and the annotation, profile and transfer registrations.
- `page-actions.test.cjs` checks wrapped link geometry, blocked clicks, redirects and recovery before and after commit.
- `run.mjs` executes the Core approval audit across input, privacy and tab scenarios. Each receipt is bound to its original call and replays are rejected.
- The headed transfer tests distinguish adapter boundary checks from a real foreground focus check. Native save confirmation and multiple physical monitors require a human sign-off.

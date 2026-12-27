# TODO

- [ ] Get version 2.6.1 of `@daanvandenbergh/backupkit` on npm. The tag `v2.6.1` is pushed and its tests and build passed on
  GitHub, but the step "Publish" of `.github/workflows/publish.yml` failed (run 52112562660). It is most likely the npm
  setting: npmjs.com -> the package -> Settings -> Trusted Publisher -> GitHub Actions, with user `daanvandenbergh`,
  repository `backupkit`, workflow `publish.yml`, no environment, and `npm publish` ticked under "Allowed actions". Only the
  owner of the npm account can do that. Then "Re-run failed jobs" on that run; a new tag is not needed. Done when
  `npm view @daanvandenbergh/backupkit version` says 2.6.1.

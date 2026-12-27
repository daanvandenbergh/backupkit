# TODO

- [ ] Get version 2.6.2 of `@daanvandenbergh/backupkit` on npm. Publishing 2.6.1 failed in the step "Publish" of
  `.github/workflows/publish.yml` (GitHub run 52112562660), after its tests and build had passed. It is most likely the npm
  setting: npmjs.com -> the package -> Settings -> Trusted Publisher -> GitHub Actions, with user `daanvandenbergh`,
  repository `backupkit`, workflow `publish.yml`, no environment, and `npm publish` ticked under "Allowed actions". Only the
  owner of the npm account can do that. Then push `main` with the tag `v2.6.2`, once the owner says so. Done when
  `npm view @daanvandenbergh/backupkit version` says 2.6.2.

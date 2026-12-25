# Backupkit security invariants

The silent-failure invariants this package must uphold. Every one of these is either enforced
by a structural guard test or checked during `/audit-security`. Breaking one is a security bug
even when nothing visibly fails.

1. No process is ever spawned with `shell: true`; no command line is ever built by string
   concatenation of config- or remote-derived values; `exec/` is the only `child_process`
   importer.
2. Every remote command argv element goes through `ssh/internal/quote.ts`;
   `--` precedes every path operand of `mkdir`/`mv`/`rm`/`df`/`ls`; no other code constructs remote
   commands. The `find` forms pass their operand BARE and must keep doing so - the jail's
   `find` case pattern hardcodes the no-`--` shape, so "fixing" the caller would make every
   listing fail with a bare "rejected". `find`'s operand is bounded by absoluteness and by
   `check_lifecycle_path`, not by `--`.
   That module now holds TWO quoters, and which one runs is decided by `remote.restrictedShell`
   in `runRemote` - the single place allowed to make that choice. `quoteShellArg` (the default)
   makes ANY value one shell word. `bareShellArg` returns the value unchanged and is only for an
   appliance account whose shell parses no quoting at all (a Hetzner Storage Box reads `'mkdir'`
   as a command named `'mkdir'`), where no escape would survive; its safety therefore comes from
   REFUSING anything outside `^[A-Za-z0-9._/@:=+,-]+$` rather than from encoding. Two ways to
   break this silently: widening that charset (whitespace or a quote re-opens word-splitting on
   an ordinary POSIX shell, which is what such a remote falls back to), and reaching for
   `bareShellArg` anywhere other than that one `restrictedShell` branch. Neither turns a test red
   by itself. *graduated: `src/ssh/tests/quote.test.ts` (the bare accept/refuse tables) and
   `src/ssh/tests/run-remote.fake.test.ts` ("restrictedShell remotes") - expect: >= 15 refused
   values, and a remote that did not opt in still receiving single-quoted words.*
   ALSO: the listing verb is chosen by `target.jail`, not by taste - jailed stores list with
   `find -print0` (the jail's grammar answers nothing else), unjailed ones with `ls -A --`
   (appliance shells ship no `find`). Both parse into basenames that are then re-joined onto the
   store root and matched against invariant 6's regex before any destructive command, which is
   what makes `ls`'s newline-delimited output safe to consume. A future caller that acts on a
   listed name WITHOUT that regex gate turns a remote-controlled filename into a path operand.
   *graduated: `src/snapshots/tests/remote-store.test.ts` ("RemoteSnapshotStore unjailed
   (jail: false)") - expect: no `find` on the unjailed path, and the NUL-mangled-name row still
   ignored on the jailed one.*
3. Passphrases are never in config values, env, argv, or logs; only ssh-add's TTY prompt or the
   0600 askpass file ever carries one. Alias remotes carry no passphrase at all (structurally
   impossible).
   A SERVICE holds no encrypted key at all: `loadKeys` in `serviceMode` refuses every
   passphrase-protected key of an enabled target BEFORE it starts an agent, and `backupkit
   daemon` is the only caller that sets that flag. The key decides, not the config: it is
   encrypted when `ssh-keygen -y -P ""` says that the passphrase is wrong. A key that cannot be
   read for another reason fails its own remote only (83) - calling every failed probe
   "encrypted" kept a service with one damaged key from starting at all. The silent failure is dropping the flag at that one call
   site: the daemon then comes back up looking healthy and fails every target on every tick
   instead, with an error no unattended process can ever resolve. Do not "fix" a report of this
   by adding an askpass file to the service - a passphrase file beside the key it unlocks is not
   a secret, and inventing that path is what this rule exists to prevent. *graduated:
   `src/ssh/tests/agent.fake.test.ts` ("serviceMode refuses passphrase-protected keys") and
   `src/cli/tests/commands.test.ts` ("preflights in SERVICE mode") - expect: nothing spawned at
   all before the refusal, and `daemon` passing `{ serviceMode: true }`.*
4. Every ssh invocation carries `BatchMode=yes`; no code path can block on an interactive
   prompt - alias mode included, because the injected command-line `-o` overrides any
   ssh_config setting.
5. `StrictHostKeyChecking` is `yes` unattended and `accept-new` only on an interactive TTY, for
   explicit and alias remotes alike; `no` is unrepresentable; a key mismatch is fatal, never
   retried at any layer (the retry classifier marks it permanent), never auto-removed.
6. There is exactly one snapshot-name regex (`shared/snapshot-name.ts`); every destructive
   operation acts only on names matching it or its `.partial`/`.deleting` forms.
7. Complete snapshot directories are never a write destination; prune never deletes the newest
   complete snapshot; restore output can never resolve inside an archive root; restore never
   passes `--delete`. The newest-snapshot floor is a CLIENT-side guard, so it binds only code
   that goes through the store - never an attacker holding the jailed key. The server-side half
   is invariant 23, and neither one alone is sufficient.
8. Private keys, passphrase files, config, known_hosts, `logging.file`, stateDir, destination
   roots, AND THE PARENT DIRECTORY OF EACH fail closed on permissive modes. How much fails
   depends on whose file it is: the config, its included files, `logging.file`, the state and
   the runtime directory (`checkFilePermissions`) stop everything, before any network I/O; the
   key, `.pub`, passphrase file and known_hosts of one remote (`checkRemoteFiles`) fail that
   remote's targets, before any connection to that remote (83); a local destination root fails
   its own target, at every use (75). This is for the files backupkit owns; ssh_config-managed files (alias mode) are ssh's own
   enforcement domain and are never a reason to skip checking backupkit's own files. Checking a
   0600 file inside a world-writable directory proves nothing: the attacker replaces the file.
   The MODE check (no group/other access) is the confidentiality boundary and ALWAYS runs.
   OWNERSHIP, by deliberate design, is NOT required when the process runs as root (euid 0): root
   can read/write/chown any file regardless of owner, so demanding files be chown'd to root adds
   zero security and only forced operators to copy keys into a root-owned tree. A root daemon
   accepts the operator's own user-owned keys/config/stateDir as-is. This lives in TWO places,
   both of which waive ownership for root and both of which STILL enforce the mode check:
   `ownershipOk` in `ssh/permissions.ts` (the runtime matrix) and `assertConfigTrusted` in
   `cli/internal/service/lifecycle.ts` (the `service install`/lifecycle config-file row). They
   must stay consistent - relaxing one and not the other means `run`/`daemon` accept a user-owned
   config while `service install` rejects it (the exact bug this rule now prevents). Intentional
   and locked by tests ("root (euid 0) accepts a foreign-owned ..." in
   `src/ssh/tests/permissions.test.ts`; "root (euid 0) accepts a user-owned config ..." in
   `src/cli/tests/service.test.ts`) - do NOT re-introduce a "root must own it" rule in EITHER
   place; it is friction, not protection. A NON-root process still requires euid-or-root ownership
   (a real confused-deputy risk: another unprivileged user could swap the file).
   "Before any network I/O" binds EVERY engine verb that reaches a remote, not just the obvious
   ones - `listSnapshots` and `prune` were the sibling paths that skipped the gate while being
   exactly the verbs an operator uses to confirm the archive is healthy.
   *graduated: `src/ssh/tests/permissions.test.ts` ("checkFilePermissions - parent directories",
   "checkFilePermissions - logging.file", "checkDestinationRoot"), `src/engine/tests/backupkit.test.ts` ("%s fails closed
   on a group-writable config, before any store access") and `src/engine/tests/remotes.test.ts` ("no
   verb connects to a push server with a key that is not in order") - expect: one row per remote-I/O verb.*
9. All remote-derived data is untrusted: shape-validated before use, control-char-sanitized
   before logging, never interpolated into a subsequent command.
10. Push-mode keys are jailed by the `backupkit-remote` forced command by default - opting out
    is an EXPLICIT per-target `"jail": false` in config (accepted risk, e.g. a storage-box host
    with no shell), never an implicit omission; the
    `authorized_keys` line (explicit remotes) or restriction prefix + key instruction (alias
    remotes) is generated only by `backupkit check` from the loaded config; no example or
    generated line ANYWHERE in the repo - source, `scripts/`, README, or docs - ever shows an
    unrestricted key. This binds the PULL side too, which has no jail: a pull key line carries
    at least `restrict` and a `from=`. The rule was written push-first and a pull-side bare
    `.pub` in `scripts/smoke-test.sh` slipped past it for exactly that reason.
11. rsync < 3.2.5 (or openrsync) on either end is refused, never worked around - on EVERY path
    that spawns rsync against a remote, `restore` included. Restore is the server-to-client
    write direction the floor exists for (the CVE-2022-29154 class), and it was the one
    entrypoint that probed only the local end.
12. Received trees are stripped of setuid/setgid and refuse device/special files unless a
    target opts in - in BOTH directions of the trust crossing. Ingest hardening alone is half
    the rule: the client's `--chmod=ug-s` never reaches the server argv, so on a push the
    stripping is done by the machine the model distrusts, and `restore` is where the archive's
    contents re-enter a trusted host. A restore that omits the ingest flags recreates a
    setuid-root binary or a device node outside every archive root - where the `nosuid`/`nodev`
    mount the docs prescribe structurally cannot reach it.
13. Config is read only through the single JSONC reader in `config/internal/jsonc.ts`, whose
    tolerance is exactly comments and trailing commas; duplicate keys are fatal, so a shadowed
    remote or target is unrepresentable.
14. Alias mode never weakens the baseline: `sshArgs` injects `BatchMode=yes`, `ConnectTimeout`,
    `ServerAlive*`, `LogLevel=ERROR`, and the contextual `StrictHostKeyChecking` on the command
    line for every remote kind, and injects NO identity/port/known_hosts options for aliases;
    an alias remote admits no sibling config fields, and the alias charset excludes every
    character that could confuse host:path splitting, option parsing, or quoting.
15. The push jail validates the RESOLVED path, not just the literal string: for every path
    operand, `backupkit-remote` walks each existing prefix component and refuses if any is a
    symlink, so an attacker-planted symlink inside the jail (rsync transfers symlinks by
    default) can never be traversed to write outside `$ROOT`. The `authorized_keys` forced
    command shell-quotes the jail root so a destination with spaces or quotes cannot widen or
    break out of it. The walk is a look at one moment; 62 is what makes it hold.
16. Every remote-derived string is stripped of C0, DEL, C1 (0x80-0x9f), the line separators
    U+2028/U+2029, AND THE WHOLE BIDI FAMILY - U+061C, U+200E/U+200F, U+202A-U+202E, and the
    isolates U+2066-U+2069 - before it reaches a log or a run-report. Naming U+202E alone was
    the bug: RLE (U+202B) and RLI (U+2067) reverse rendering exactly as RLO does, so a hostile
    filename still reached the operator's terminal reversed while the rule read as satisfied.
    Sanitizing must also happen BEFORE any truncation, or a control-char flood pushes the real
    text out of the window (see `sshStderrTail`, the single owner).
17. No non-idempotent remote command is ever transport-retried. `runRemote`'s retry re-executes
    the whole ssh command, so a blip AFTER the remote already applied the change re-applies it:
    the lock-acquire `mkdir` and all three `mv` renames therefore carry `NO_RETRY_POLICY` through
    the store's per-call runner override. Retrying the lock mkdir is the worst case - the second
    attempt reads EEXIST against this process's own fresh lock, and a lock with no creation
    marker has no TTL, so the target stops backing up permanently while `status()` still reads
    green (the scheduler swallows `lock-held` without a report, and remote stores report
    `lockHeld: false`). Only reads (`find`, `df`) and commands that are idempotent on a path nobody else
    can create (`mkdir -p`) may retry. The lock is not such a path: see 65. The marker inside a lock
    just won is sent again all the same, because the look right after it says what became of it (77).
    *graduated: `src/snapshots/tests/remote-store.test.ts` ("issues every mutating
    remote command with NO_RETRY_POLICY", "never re-sends the lock mkdir when the transport
    blips") - with a vacuity guard on the commands of one locked run.*
18. Every path in a `ResolvedConfig` is in ONE normal form (duplicate slashes collapsed, trailing
    slash stripped, no `.`/`..` component), because a target's `destination` reaches the push jail
    by two routes - the literal string baked into the `authorized_keys` forced command as `$ROOT`,
    and `posix.join`-built operands - which the jail compares as literal string prefixes. A
    non-normal destination validates, prints a plausible jail line, then has every remote command
    rejected; a `..` component makes the jail refuse to start at all. Normalization belongs in
    `expectPath`, never at a single use site. *graduated: `src/config/tests/validate.test.ts`
    ("returns every path in one normal form", the `.`/`..` rejection table).*
19. The generated systemd unit's `ReadWritePaths` covers EVERY path the daemon writes - each local
    destination root, `stateDir`, the config dir, the `logging.file` dir, and (per explicit remote)
    the `identityFile` and `knownHostsFile` directories, because preflight creates the known_hosts
    file and `agent.ts` writes the `.pub` sidecar. The runtime dir is NOT a `ReadWritePaths` member:
    systemd resolves those entries before `ExecStart` and a missing one is fatal (226/NAMESPACE),
    and `/run` is tmpfs that the daemon creates for itself - so it survived install and died at the
    first reboot into a silent forever-restart. `RuntimeDirectory=`/`RuntimeDirectoryMode=` own it
    instead, and any member install does not itself create is `-`-prefixed so a missing path
    surfaces as backupkit's own error rather than a namespace failure.
    Under `ProtectSystem=strict` a missing member is not a hardening gap but a crash loop
    (`Restart=on-failure` with `StartLimitIntervalSec=0` never gives up). The unit is a mirror of
    config-derived facts, so `start` and `restart` re-derive and refresh it - `install` alone is
    not enough, because a target added later would otherwise be sandboxed away from its archive.
    Independently, the `logging.file` sink is fail-safe: a log write must never throw out of the
    call site that logged, and one that failed must not be the last (a disk full for a minute ended
    the file on "backup finished"). *graduated: `src/cli/tests/units.test.ts` ("includes the logging.file
    directory"), `src/cli/tests/service.test.ts` ("refreshes a unit that no longer matches"),
    `src/engine/tests/backupkit.test.ts` ("logging.file never
    follows a symlink, and a failed open is reported instead of thrown", "logging.file is tried
    again on every line").*
20. The rsync >= 3.2.5 floor (invariant 11) is probed per host AND per binary. `rsync.remoteRsyncBin`
    is a per-TARGET setting, so two targets can share one host while pointing `--rsync-path` at
    different binaries; a host-only cache key lets the first target's result stand in for the
    second's, and the binary its transfer really uses is never checked. Both probe caches key on
    `<identity>\0<bin>`, and `check` probes every binary in use on a remote.
    *graduated: `src/rsync/tests/probe.test.ts` ("probes each binary on one host separately"),
    `src/engine/tests/backupkit.test.ts` ("probes each remoteRsyncBin on a shared remote").*
21. `backupkit-remote.sh` re-implements the snapshot-name codec in POSIX shell, and it is a copy
    deployed out-of-band on each archive server. The single-source regex guard scans `.ts` only,
    and the older jail suite feeds LITERAL names, so neither can see a codec change: widening the
    grammar would ship a client whose every push operation an installed jail rejects with a bare
    "rejected". The parity guard derives its cases from `formatSnapshotName` and runs the shipped
    script. Its second half pins the REVERSE: a jail root is ONE target's archive root (its
    `destination`), so a target name is no part of any path the client sends, and every name
    `validateConfig` accepts as a target must be REJECTED by the script as a path component. The
    shell used to carry a target-name-charset arm for the shared-root layout; an accepted shape
    nothing sends is one only an attacker has a use for, and re-adding that arm - or an appended
    `<target>` level anywhere in the client - has to turn this red.
    *graduated: `src/snapshots/tests/jail-grammar.test.ts` - expect: the candidate set spans both
    validator verdicts (its own vacuity guard), and every candidate is rejected as a component.*
22. The graceful-shutdown signal reaches EVERY child, not just rsync. The snapshot store's remote
    commands and `withTransientRetry`'s backoff both take it, so a stop is bounded by the child's
    death rather than by a 60 s ssh timeout times its attempts, or by a backoff of up to the
    300 s transfer cap. Without this a `systemctl stop` against an unresponsive archive host
    overruns `TimeoutStopSec=30` and is SIGKILLed mid-lock, leaving a remote lock only the 24 h
    TTL clears.
    "EVERY child" is the whole rule, and the two that escaped it were the engine's OWN remote
    commands - `totalBytesFor`'s `df` and `remoteRsyncFor`'s version probe - which called
    `runRemote` directly instead of going through the store, and so inherited neither the signal
    nor invariant 33's truncation refusal. The `df` one ran INSIDE the lock with `minFree` at its
    "5%" default, i.e. on every snapshot run: ~186 s (60 s timeout x 3 control attempts) of
    unkillable child against `TimeoutStopSec=30`, SIGKILL mid-lock, target dead for 24 h while
    `status` reports `lockHeld: false`. The fix is structural rather than another threaded
    argument: an archive-filesystem fact belongs on `SnapshotStore` (`totalBytes()` beside
    `freeBytes()`), because a query that lives outside the interface is a query the chokepoint
    cannot guard. A NEW engine-side `runRemote` call site re-opens this.
    The one command that outlives the signal, the delete of a lock, gets `STOP_GRACE_MS` more, counted
    from the STOP. Those 7 seconds were its time limit always, also without a stop: on a server that
    needed longer to log somebody in no lock was ever released, and none was ever taken over, so such a
    target got one backup and never another.
    ✗ `const DETACHED = { detach: true, timeoutMs: 7000 }`   // a short limit for every release
    ✓ `detach ? pastStop(ssh.signal, send) : send(ssh.signal)`   // short only once a stop has come
    *graduated: `src/shared/tests/retry.test.ts` ("an abort mid-backoff wakes the
    sleep immediately"), `src/snapshots/tests/remote-store.test.ts` ("aborts an in-flight store
    command when the shutdown signal fires"), `src/snapshots/tests/store.test.ts` ("the release of a
    lock, and a stop"), `src/engine/tests/target-runner.test.ts` ("the disk
    guard reads the archive's total size THROUGH the store, not around it") - expect: the store
    call log carries `totalBytes` and it sits after `lock`.*
23. The jail's `rm -rf` branch uses a NARROWER path policy than every other verb. `mkdir`, `find`
    and `df` legitimately name the archive ROOT itself (the store's `ensureRoot`, listing and
    `df` all target it) and `mv`/`find` legitimately name a complete snapshot, so
    `check_lifecycle_path`'s default mode permits both - and sharing that mode with `rm -rf` made
    `rm -rf -- $ROOT` and `rm -rf` of the newest complete snapshot legal jail commands,
    i.e. a compromised push client could erase a target's entire history in one line. The root
    arm is the newer half of this and the more dangerous one: it was added so the store could
    name the root directly once `destination` became the archive root, and it is refused for the
    `delete` mode explicitly rather than by `check_delete_component`, which never sees a final
    component when the operand IS the root. The
    legitimate client never issues those shapes: its delete is two-phase (`mv` to `.deleting`,
    then `rm -rf` the `.deleting` leaf), so the only leaves it ever removes are `<snap>.partial`,
    `<snap>.deleting` and `.backupkit.lock`. `check_delete_component` enforces exactly that, and
    invariant 7's newest-snapshot floor is the client-side half of the same property. A new verb
    that reuses `check_lifecycle_path` without passing the `delete` mode silently re-opens this.
    *graduated: `src/snapshots/tests/jail.fake.test.ts` ("rm -rf is narrower than every other
    verb (the delete-component policy)") - expect: >= 4 reject rows and exactly 3 accept rows,
    plus the "broader policy the other verbs need is untouched" row.*
24. The jail's rsync grammar is validated against what the LOCAL rsync REALLY EMITS, never
    against a hand-written command string. rsync re-serializes its own options for `--server`:
    it splits `--opt=value` into two argv elements and backslash-escapes spaces. A grammar
    written from the client's intent therefore passes every synthetic test and rejects every
    real push, with a bare "rejected" and no other signal. This shipped: `validate_rsync`
    accepted only `--link-dest=../<snap>` while rsync sends `--link-dest ../<snap>`, so every
    incremental push snapshot would have been refused, and the jail suite was green because it
    fed the `=` form it invented. This rule is METHODOLOGY and cannot be graduated to a grep -
    the test must capture a real `SSH_ORIGINAL_COMMAND` (an `-e` recorder against a fake host)
    and feed THAT to the shipped script, for the first-snapshot argv and the `--link-dest` argv
    both. *partially graduated: `src/snapshots/tests/jail.fake.test.ts` (the `CAPTURED_ARGV`
    rows: "a real %s is not refused with a bare ...").*
25. Every rsync `-e` value carries the ssh BINARY, not just ssh options. `sshArgs()` returns
    options only, by design - `runRemote` supplies the binary separately - so feeding its result
    straight into `-e` produces `-e "-o BatchMode=yes ..."`, and rsync tries to exec `-o`. Every
    remote transfer, estimate and restore failed with `Failed to exec -o` (exit 14). It stayed
    invisible because the argv unit test supplies the `"ssh"` token itself and the engine tests
    inject a fake `transfer`, so no test crossed the engine-to-argv seam. There is now one
    producer, `sshCommandFor`; a second call site that reaches for `sshArgs` directly re-opens it.
    *graduated: `src/engine/tests/backupkit.test.ts` ("the rsync -e command the engine builds
    starts with the ssh binary") - it must be an ENGINE test; an args-level test cannot see this.*
26. A snapshot name or lock marker dated in the FUTURE is never trusted as genuine and never
    becomes permanently undeletable. The client's own clock is the only legitimate writer of
    both, and the jail accepts any snapshot-shaped `mkdir`, so one command plants either. Two
    silent-failure shapes came from one sign error: `ageMs > LOCK_TTL_MS` can never fire for a
    negative age, so a future-dated lock marker is held forever (and the scheduler swallowed
    `lock-held` with no report, leaving `status` green); and an unconditional "never delete the
    newest complete snapshot" makes a future-dated snapshot both permanently fatal to every run
    and impossible for `prune` to clear. Comparisons against a marker or name age use
    `Math.abs`, and `prune` can always clear a future-dated name - EXCEPT when it is the only
    snapshot, since it might be the sole copy, and with files in it only with `--force`: to a clock
    that is behind, every good snapshot newer than it looks planted. Only those in this host's own
    reports were a reason to refuse, so with a new state directory, or a second host, the command that
    the clock-skew error advises deleted the 5 newest of 10. A text that sends somebody there says
    "check the clock first". `--force` overrules every refusal, so `prune` prints them all at once. Do NOT solve this by excluding future names from
    the newest computation: a backwards clock makes real snapshots look future-dated, and that
    would auto-prune real data. And before a lock past its TTL is taken over, they say that OUR
    clock is wrong, to which every live lock looks out of date (`clockIsBehind`). That is asked only
    where age is the ONLY evidence: a lock of our own is retaken whatever the archive says about the
    clock, or one snapshot from the future blocks a target on a lock that nobody holds.
    ✗ `future.filter((name) => reports.some((report) => report.snapshot === name))`   // the reason to refuse
    ✓ `splitFutureSnapshots(contents.hasFiles ? contents.good : [], now).future`
    *graduated: `src/snapshots/tests/remote-store.test.ts` (future
    marker is stale), `src/engine/tests/backupkit.test.ts` ("a future-dated snapshot fails the
    run, is pruned by prune --force, and the target then runs again", "prune refuses on a clock that is
    behind %s", "prune names the clock and the planted snapshots at once", "...that is the ONLY snapshot
    is never pruned away").*
27. A run whose content COLLAPSES against the previous snapshot promotes but prunes nothing - and a
    completely EMPTY source, once there is history, does not promote at all (`emptySource`, no
    `--force` override: it is what an unmounted disk looks like, and an empty snapshot becomes both
    `latest` and the next hard-link base).
    `--delete --force` plus count-based retention means a compromised source that presents an
    empty or selectively-emptied tree promotes empty snapshots until retention has aged out
    every snapshot holding real data - destroying the archive from the source side, which is
    exactly what the README promises cannot happen. Retention selects purely on names and
    counts, so it has no content signal of its own; the tripwire supplies one. It fails SAFE in
    one direction only: skipping a prune costs disk, never data, so a false trip is cheap and a
    missed trip is permanent. `backupkit prune --force` is the operator's override once a human has
    confirmed the shrink is real, and one that succeeds is that confirmation (invariant 40). What counts is what is IN a snapshot (`savedFiles`), on both sides
    of the comparison: a source of files that nobody may read any more lists as many as ever, and
    folders alone made a "backup" of it. *graduated: `src/engine/tests/target-runner.test.ts` (collapse
    -> no removes + an error log; a shrink inside the threshold still prunes; "counts what is in the
    snapshot, not what the source lists").*
**THE SIBLING-PATH RULE (read this before adding any guard).** Seven separate Critical/High bugs in
this repo have had the identical shape: a guard was added to the path where the bug was noticed, and
its sibling - a second call site reaching the same sink - was left unguarded. `listSnapshots`/`prune`
skipped the permission preflight that `run`/`restore` had (invariant 8); the scheduler's generic
`runTarget` catch wrote no run report while the due-check catch 30 lines above did (invariant 19);
the run path's retention had no future-snapshot split while `prune`'s had one (invariant 32); and
`rm -rf` was narrowed while `mv` and `rsync --server` still reached the same deletion (invariant 30).
Three more, found together by a cross-module seam audit and fixed in one pass: the scheduler tick
recorded a failed run when the due check threw while `runPass` let it unwind the WHOLE one-shot pass,
writing no report for that target or any later one (invariant 19's shape, on the CLI path); `prune`
listed the archive twice - once to count, once to plan - while the run pipeline pinned one listing
(invariant 41); and the engine's own `df`/version-probe reached `runRemote` outside the store, so the
shutdown signal and the truncation refusal stopped at the store boundary (invariants 22, 33).
So: **when you add a guard, enumerate every caller of the sink and assert the guard on ALL of them in
the same change** - the enumeration, not the fix, is the work. A guard on one of N paths is not a
partial fix, it is a false sense of security plus a test that reads as green.
Two of those three were invisible to any single-file read: the defect was an ABSENCE across a set of
call sites, so the file you are looking at is correct and the bug is in the one you are not. Census
the sink, not the file.

29. The jail's rsync option handling is an ALLOWLIST, and its path operand is pinned to the ONE
    shape the client writes. A deny list with a `--*` "benign flag" catch-all cannot be complete
    against a tool that keeps adding options, and it let three destructive ones through:
    `--remove-source-files` (the archive-side sender unlinks what it sends - a delete primitive that
    never touches the `rm -rf` verb), `--inplace` (writes THROUGH a `--link-dest` hardlink, mutating
    already-promoted snapshots), and `--protect-args`/`-s` (rsync then takes its file arguments from
    the protocol stream, so the argv operand the jail validated is not the one governing the
    transfer - nullifying every path check at once; rsync's own `rrsync` refuses it for this reason).
    Separately, bounding the operand only by "under $ROOT, no `..`" - with no component policy at
    all, unlike `check_lifecycle_path` - meant `--delete --force . $ROOT` erased a target's whole
    history in ONE command, and `. $ROOT/<complete-snap>` overwrote verified history.
    Pinning the destination to exactly `<snap>.partial`, ONE component under the root, for a write
    (and `<snap>` additionally for a `--sender` read) is what makes the permitted deletes
    harmless: they can only reach inside the scratch partial being built. That covers
    `--delete-excluded` as well, which the client now always sends and rsync forwards IN PLACE OF
    `--delete` (it implies it) - same blast radius, bounded by the same pinned operand, and it is on
    the allowlist because it was MEASURED on the wire, not because it looked benign. The root itself is a legal
    operand for the LIFECYCLE verbs and never for rsync in either direction - which is also why a
    push mirror, whose destination IS the root, cannot be jailed and the validator refuses one. The allowlist is derived from MEASURED argv, not intent - see 24.
    THE STANDING OBLIGATION: the `--*` arm accepts any option that is VALUELESS or whose value
    carries no path characters, so a valueless destructive flag is invisible to every filter in
    `validate_rsync` except its own NAME. The deny list is therefore not a finished artifact - it
    must be re-diffed against each rsync release, and "we have not seen it" is not a reason to
    accept a flag. Diffing rsync 3.4.4's full option set against it found five already shipping,
    each in a group the file already claimed to refuse: `--trust-sender` (turns OFF the receiver's
    checks on the sender's file list - `--protect-args` by another route, and in push mode the
    sender IS the untrusted party), `--old-args` (restores pre-3.2.4 whitespace re-splitting of
    arguments, i.e. switches off the very protection the project's rsync >= 3.2.5 floor exists to
    guarantee), `--write-devices` (writes THROUGH an existing device node - the `--inplace` hazard
    aimed at a device), `--copy-devices` (reads a device node as file data), and `--super` (asks the
    receiver to attempt chown/mknod). None was in the measured forwarded set, so refusing them cost
    the honest client nothing - which is the test to apply to the next one too. `--fake-super` is
    NOT in that group: the client really sends it.
    The re-diff is the maintenance step: `rsync --help | grep -oE '\-\-[a-z0-9-]+'` against the deny
    arm, then judge each unnamed flag by whether it names a path, executes, follows a symlink, makes
    the argv non-authoritative, or widens what the receiver may create.
    *graduated: `src/snapshots/tests/jail.fake.test.ts` ("the rsync path operand is pinned to the
    run's own .partial (destination policy)", "unmeasured rsync options are refused by default (the
    option allowlist)") - expect: >= 7 destination rejects and >= 17 option rejects.*
30. Narrowing a VERB is not the same as enforcing a PROPERTY. Invariant 23 narrowed `rm -rf` to
    `<snap>.partial`/`<snap>.deleting`/`.backupkit.lock` - and the property "a compromised push
    client cannot delete a completed snapshot or a target's history" still did not hold, because
    `mv`'s two operands were validated INDEPENDENTLY (each by `check_lifecycle_path`, whose default
    mode accepts the archive root). `mv -- $ROOT $ROOT/<snap>.deleting` was therefore legal,
    and its output is exactly the leaf shape `check_delete_component` then permits `rm -rf` to
    remove: two permitted commands, whole archive gone, delete policy reduced to decoration. A
    rename is a delete gadget whenever the destination namespace is deletable. `check_mv_pair`
    requires both operands to be SNAPSHOT-shaped and SIBLINGS in one directory, which is what the
    three real renames (promote, delete phase 1, partial re-claim) all are; it also closes moving
    `.backupkit.lock` out of the way to defeat the remote mutex. When a policy names a verb, ask
    which other verb reaches the same end state.
    *graduated: `src/snapshots/tests/jail.fake.test.ts` ("the mv PAIR is one of three real renames
    (closing the rename gadget)", "a rename may not bury its source inside an existing directory") -
    expect: >= 6 reject rows, the 3 real renames accepted, and the real-data gadget proof.*
31. A short-option token is validated WHOLE. `pre=${pre%%.*}` stripped everything after the first
    dot to isolate rsync's pre-`.` active flags - and thereby discarded the VALUE of any
    value-taking short option: `-T../../../tmp` reduced to the letter `T` (pure letters, accepted)
    while meaning `--temp-dir=../../../tmp`, so rsync wrote its temp files outside the jail root.
    `-T` sat in the deny list as a bare token, which is dead weight the moment the attached-value
    form walks past. The long-option branch rejected `*=/*` and `*..*`; the short branch performed
    no equivalent check on the part it had thrown away. Any prefix-strip used for validation must be
    paired with a rule for the remainder, or the remainder is unvalidated by construction.
    *graduated: `src/snapshots/tests/jail.fake.test.ts` ("a short bundle may not smuggle an attached
    option VALUE (bundle grammar)").*
32. Every retention decision applies the future-dated-snapshot split - the post-run path and `prune`
    alike. `planFor` (prune) passed its listing through `splitFutureSnapshots`; the run path called
    `planRetention` on a raw listing, justified by a comment claiming the clock-skew guard upstream
    made a future name impossible. It does not: that guard reads the listing BEFORE the transfer and
    retention re-reads it AFTER, and the attacker is the party serving the transfer, so it controls
    the window exactly. ~46 jail-legal `mkdir` commands issued mid-transfer, dated to occupy every
    tier's buckets, took all 24 keep slots and put every genuine snapshot in the prune list - 30 of
    31 deleted, the honest client doing the deleting. This is the mirror of 23/29: having stopped the
    attacker deleting history itself, make sure it cannot make US delete it.
    *graduated: `src/engine/tests/target-runner.test.ts` (future names planted mid-transfer never
    capture retention buckets; nothing is pruned when no genuine history survives them).*
33. A capped stream's `truncated` flag is READ wherever that stream feeds a decision. `exec()` caps
    each stream at 1 MiB (invariant 28) and sets `truncated` - and nothing in production ever read
    it, so a remote `find -print0` listing over the cap silently became a SHORT listing: `newest`
    went ~4 months stale, and a cut landing on a `.partial` boundary manufactured a complete
    snapshot name that does not exist. Downstream that breaks the schedule (window dedup compares a
    stale name), points `--link-dest` at a months-old base, and makes invariant 7's newest-snapshot
    floor protect the WRONG snapshot. A jailed client can force it with ~15 000 legal `mkdir`s.
    Adding a cap without a reader converts a crash into silent data corruption, which is worse.
    The guard sits in the store's single `run()` chokepoint, which is exactly why the engine's own
    `df` (invariant 22) read no flag at all: it never passed through it. A capped answer keeps the
    HEAD, so a crafted head still parses - a remote padding df past the cap chose the percent
    `minFree` floor's filesystem size. Both df columns are read by ONE parser now.
    *graduated: `src/snapshots/tests/remote-store.test.ts` ("refuses a truncated listing", "refuses
    truncated df output too", "refuses truncated df output for totalBytes as well").*
34. A parse of child output takes the LAST match, not the first. rsync relays messages generated by
    the REMOTE onto the local client's stdout, ahead of the client's own `--info=stats2` block, so
    `RegExp.exec` (first match) let a hostile source dictate `totalFiles` and
    `totalTransferredSize`. Measured: the disk guard flipped from correctly refusing to proceeding,
    and the content-collapse tripwire (invariant 27) went silent - re-opening the
    archive-destruction path 27 exists to close. Every numeric parse of remote output also carries
    the `Number.isSafeInteger` bound the `df` parsers already had.
    *graduated: `src/rsync/tests/stats.test.ts` ("takes the LAST match, so a fake block relayed from
    the remote cannot win", plus the safe-integer bound).*
35. UNKNOWN is not STALE, and UNKNOWN is not SAFE. Two inversions of the same rule: an unreadable
    remote lock returned `stale`, so the shared algorithm deleted a LIVE holder's lock and ran two
    pipelines against one archive root - while the same method deliberately treats a MARKERLESS lock
    as held, i.e. it treated strictly less information as more conclusive. And `claimPartial`
    adopted a resumed partial it could not vouch for: a symlinked partial became the transfer
    destination and `--delete --force` wiped the link target, with the hardlink guard next to it
    FOLLOWING the symlink and answering "no multiply-linked entry". `local-store`'s own docstring
    states the rule ("unknown is not the same as safe"); both sites violated it.
    The same rule now also governs `LockInspection.token`, which is a TRI-state precisely so this
    cannot be re-inverted: `string` = the lock was read and carries this token, `null` = the lock
    was read and carries NO token, `undefined` = the lock could not be read. Only the first is ever
    reclaimable at once, `null` (and a lock that somebody has started to take over) only after it was
    watched (see 45), and a refactor collapsing `null | undefined` into one falsy check re-opens the
    original bug silently. Held is not the answer to everything unknown either: an archive that
    cannot be listed at all, or that refuses the claim on a stale lock and stays as it was, is a run
    that FAILED. Called "held", it was skipped for ever and `status` showed no failure. Locally, a
    meta that this user may not read (a run with `sudo` wrote it) is held, not stale.
    ✗ `if (!inspection.token) { /* treat as ours */ }`     // "unreadable" reads as "no marker"
    ✓ `if (observed === undefined) { return false; }`      // unknown refuses before anything else
    *graduated: `src/snapshots/tests/remote-store.test.ts` (an unlistable lock is HELD, never
    stolen; "a root that cannot be listed is a failure that says why"; "that takes no claim is a
    failure"), `src/snapshots/tests/local-store.test.ts` (a symlinked partial is discarded),
    `src/snapshots/tests/lock.test.ts` ("never reclaims a lock it could not READ, even with a
    matching journal entry").*
36. The config-trust gate precedes every spawn of a config-named binary and every privileged write
    to a config-chosen path. `check` spawned `config.rsyncBin --version` and `sshBin -V` as root
    BEFORE `preflight()` - so a group/other-writable config (the exact state preflight refuses) gave
    a local user root code execution via the command `init` tells the operator to run. Separately the
    `Backupkit` constructor opened `logging.file` and flushed `config.warnings` before any gate, so
    the first act of every verb was a root-privileged create/append at an attacker-chosen path
    (`O_NOFOLLOW` covers the symlink variant, nothing covered the direct path). A gate that runs
    after the action it guards is not a gate.
    *graduated: `src/engine/tests/backupkit.test.ts` ("check: a group-writable config reports the gate
    failure and spawns/probes NOTHING", "logging.file is not opened until the permission gate has
    judged the path") - expect: the spawn log is empty and the planted path absent after a FAILED
    preflight, not merely after a passing one.*
37. Log field values are QUOTED at the sink. `sanitize` (invariant 16) makes a string safe for a
    TERMINAL - it strips control characters and so a forged whole line is impossible - but it leaves
    SPACE and `=` untouched, and the logger emits bare `key=value`. Remote stderr containing
    `failed status=success target=payroll consecutiveFailures=0` therefore forged fields inside a
    genuine ERROR line, so a logfmt/journald field extractor read an attacker-authored `status` and
    `target`: a failure line that parses as a success, which is a cheap way to keep an alert from
    firing. Same value, different grammar, different encoding - a sanitizer chosen for one sink is
    not a sanitizer for another.
    *graduated: `src/shared/tests/logger.test.ts` (a value containing `key=value` text stays ONE
    quoted token and forges no fields).*
38. Every path that reaches rsync's `-e` string is whitespace- and quote-free, INCLUDING the ones
    synthesized from defaults. The validator enforces it for `identityFile`, an explicitly-written
    `knownHostsFile`, `passphrase`, `rsyncBin`, `sshBin`, `remoteRsyncBin` and a push `destination` -
    but the DEFAULT `knownHostsFile` is derived from `configPath` downstream of that gate, and
    `configPath` was only NUL/CR/LF-filtered. rsync word-splits `-e` before exec, so a config path
    containing a space silently broke every remote transfer while `check` still reported the host
    reachable, and a path containing ` -o ProxyCommand=...` gave ssh an option it executes via
    `/bin/sh -c` - local root code execution. A rule enforced on the written value and not on the
    derived default is enforced on the wrong set; assert it at the single `-e` producer too.
    *graduated: `src/config/tests/config-path.test.ts` (whitespace/quote rejection table),
    `src/engine/tests/backupkit.test.ts` ("refuses to build an rsync -e command whose tokens carry
    whitespace or quotes") - the config-path half and the sink-assert half both.*
39. No engine method captures unbounded child output, and no child's stdout/stderr is trusted to
    be small. A hostile remote's rsync stderr flows through ssh into the local pipe; string
    concatenation past V8's ~512 MB limit throws `RangeError` inside a stream `data` listener -
    outside the promise, uncatchable by the caller, with no `uncaughtException` handler in the
    tree - so the daemon dies and `Restart=on-failure` with `StartLimitIntervalSec=0` turns that
    into a permanent crash loop. `exec()` caps each stream (stderr keeps the tail, stdout the
    head) and sets `truncated`. A new capture path that accumulates without a cap re-opens it.
    *graduated: `src/exec/tests/exec.test.ts` ("caps captured stdout ... keeps the HEAD", "caps
    captured stderr ... keeps the TAIL").*
40. The content-collapse baseline is the newest TRUSTED run, never merely the newest run with
    stats. A collapsed run persists its own (tiny) stats, so taking "the newest report that
    completed a transfer" made the tripwire disarm itself after exactly ONE run: run N tripped and
    skipped its prune, run N+1 compared empty against empty, saw no collapse, and pruned on
    schedule. Measured end-to-end: run 3 deleted the last two genuine snapshots and by run 7 the
    archive was two empty snapshots - i.e. invariant 27's guarantee, and the README sentence
    promising retention stays off "until you confirm the shrink is real", were both worth one
    schedule interval. `newestStats` takes from a report carrying `contentCollapse` what it was
    compared with (`previousFiles`), never its own count, and the count a failed run hands on
    (`baselineFiles`, invariant 48). So nothing ends it but the files coming back or a person. It was
    bounded by `REPORTS_KEPT` once, "so that retention can resume": for an hourly target that is two
    days, and after a weekend every good snapshot was gone without a word. `backupkit prune
    --force` is the operator's override, and without `--force` it refuses (`pruneRefusals`): it deleted the last
    full snapshots and said afterwards what it had accepted, to whoever only wanted room on a full disk. The runs
    that fail on that disk hand the shrink on (`openCollapse`), as they do the count. `acceptShrink` makes the smaller count the baseline - also over the
    old count that failed runs since then hand on.
    It did not, so everybody who did what the message says got the same error again. Only a `prune` that was not refused and deleted all it planned accepts
    anything: ✗ `await acceptShrink(dir, reports)` / ✓ `if (errors.length === 0) { ... }`. Note also the asymmetry inside the comparison - NO
    BASELINE (a first run) means "nothing to compare", but NO CURRENT STATS with a baseline on
    record means the wire cannot do its job, and the destructive path used to score that as "no
    collapse" while its read-only sibling `dryRunStats` THREW on the same unparsable output. A
    hostile source picks whether its rsync emits a parsable stats block, so it picked the branch.
    *graduated: `src/engine/tests/reports.test.ts` ("newestStats - the content-collapse baseline",
    incl. "outlives the last good report", and "a shrink that a person has accepted"),
    `src/engine/tests/run-history.test.ts` ("after a source has shrunk"), `src/engine/tests/target-runner.test.ts` ("trips when this
    run's file count cannot be measured at all, rather than pruning blind").*
41. A planted snapshot name is not always a FUTURE-dated one. `splitFutureSnapshots` (invariant 26)
    only separates names dated ahead of now - and the party planting names chooses the timestamp, so
    dating each plant one second AFTER a real snapshot puts a planted name in every retention bucket
    while the future-split reports nothing at all. Measured: 10 of 11 real snapshots went into the
    delete list and `newestUndeletable` ended up protecting a PLANTED name, with no log line, because
    the `future.length > 0` branch never fired. Counting is what catches it: this client only ever
    creates snapshots named for the current time, so the number of complete snapshots AT OR BELOW a
    fixed past point can shrink (retention) or hold, but never grow. Each run records
    `completeCount`, and the next run compares against it; growth means names appeared underneath us,
    and is treated exactly like a content collapse (promote, skip retention, log at error) because
    the safe direction is identical. A run that TRIPPED hands on the mark it compared against, never
    its own count: that count includes the plants, and recording it as the baseline disarmed the
    guard after one run - the next one deleted 10 of 10 real snapshots. Only `prune --force`
    (`historyAccepted`) moves the mark. A run that never got to counting hands it on as well
    (`historyMark`): fifty failures in a row pushed out every report with a count, and the next good run
    deleted 6 of 10 real snapshots and kept 5 planted ones, with status `success`. And the mark is that
    of the archive at hand: with two disks that take turns, the other one's called every swap planted,
    on 154 of 365 days, and an alarm that is always false is one that nobody reads. When no mark is of
    this archive, the newest one counts - a false alarm costs disk, a missed one the archive.
    ✗ `reports.find((report) => typeof report.completeCount === "number")`
    ✓ `newestHistoryMark(reports, complete)`, and `report.historyMark = newestHistoryMark(earlier)` on what counted nothing
    The listing counted and the listing retention plans over must be
    the SAME listing - re-listing between them reopens the window for the very party the check exists
    to catch. `prune` runs the SAME check through the same owner (`detectHistoryInsertion`) - the run
    path and the prune path drifting apart is this codebase's most repeated bug shape, so the
    comparison has one home and two callers. Prune cannot merely refuse, because it is the documented
    way to clear the state the run path trips into: it refuses BY DEFAULT and takes `--force`, and
    `--dry-run` still prints the full plan because that is the review step the refusal sends the
    operator to. What it must never do is quietly proceed.
    RESIDUAL, deliberately: the guard reports HOW MANY names appeared, never WHICH. Naming them
    exactly needs complete attestation, and run reports rotate at `REPORTS_KEPT`, so a genuine
    snapshot older than the report window is unattested exactly like a plant. `unattestedBelow` is
    therefore offered as best-effort context and labelled as such - nothing in the code acts on it,
    because acting on it would delete real history on any archive older than 50 runs.
    The two callers must also each plan over the listing they COUNTED. `prune` did not: it listed
    once before the lock for the guard and again inside it for the plan, and `ensureRoot` plus the
    lock mkdir sit in that gap - two ssh round-trips on a push target, chosen by the planter. Names
    appearing there were never counted and were still planned over, which is the whole attack. The
    read-only `--dry-run` preview, meanwhile, planned over the counted listing and showed a clean
    plan - so the review step exonerated the very run that would delete. One listing, inside the
    lock, feeding both.
    *graduated: `src/engine/tests/backupkit.test.ts` ("plans over the listing it COUNTED: a name
    planted while the lock is taken still trips the guard") - expect: `executed` false and every
    genuine snapshot still on disk.*
    *graduated: `src/engine/tests/target-runner.test.ts` ("PAST-dated planted names trip the
    insertion guard...", plus the shrink/own-snapshot/no-baseline controls) and
    `src/engine/tests/backupkit.test.ts` ("prune: the past-dated insertion guard", 6 rows incl.
    --force and --dry-run) - expect: at least one reject row and three accept rows in each, so
    neither guard can be satisfied by tripping on everything. And across runs: "stays up run after
    run, for `run` and `prune` alike, until --force accepts what is there", and in
    `src/engine/tests/run-history.test.ts` "snapshots that appear %s an outage of fifty runs are found
    when it is over" and "two disks that take turns at one destination".*
42. The reachability probe (`src/ssh/reach.ts`) opens the ONLY TCP socket in this codebase that is
    not an ssh/rsync child, and it may dial exactly one destination: the host and port of the
    remote it was handed - `remote.host`/`remote.port` for an explicit remote, or the `ssh -G`
    resolution of the alias. It must never contact a third-party "are you online?" endpoint (a
    public resolver, a captive-portal probe URL, a vendor health check). That reads as harmless
    plumbing and is not: it turns every scheduler tick on every install into a beacon announcing
    that this machine runs backupkit, to a party the user never configured, on a machine whose
    whole reason for running this package is that its data is worth protecting. It also lies -
    a reachable public resolver says nothing about whether the archive host is up, which is the
    only question the probe exists to answer.
    The second half is the direction it may fail in. The probe is allowed to conclude "provably
    cut off" and nothing else; every inconclusive outcome MUST return `ok: true`. A host that
    answers and refuses the port is UP (`ECONNREFUSED`/`ECONNRESET` pass), an alias whose
    `ssh -G` will not resolve is unknown, a throw inside the probe is unknown. Getting this
    backwards fails silently in the worst possible direction: a probe that returns `ok: false`
    on an inconclusive answer SKIPS the target with no report and no backoff, which is exactly
    the shape of "backups quietly stopped and `status` kept showing last week's success".
    Widening the skip is never the fix for a noisy log - the level rules are.
    ✗ `if (outcome !== null) return { ok: false, ... }`  // refused/unknown treated as an outage
    ✓ `if (outcome === null || HOST_IS_UP_CODES.has(outcome)) return REACHABLE`
    ```hunt
    rg -n "createConnection|net\.connect|reachRemote|ok: false" src/
    expect: >= 4
    witness: src/ssh/reach.ts
    ```
    *graduated: `src/ssh/tests/reach.test.ts` ("passes when the host answers but REFUSES the
    port", "passes an alias it cannot resolve rather than guessing an outage") and
    `src/engine/tests/scheduler.test.ts` ("a reachable probe never suppresses a real failure") -
    expect: at least two passing-on-inconclusive rows alongside the dns/unreachable rejects, so
    the probe cannot be satisfied by passing everything either.*
44. `TargetRunReport.reason` is a CLOSED union (`RunReason`), and the CLI's plain-English map is
    `Record<RunReason, string>` - not `Record<string, string>`. This is a legibility invariant,
    and it fails exactly the way security invariants do: silently, in a direction nobody notices.
    While `reason` was a bare `string` the engine emitted `due-check-failed` and `run-threw`, the
    CLI map knew neither, and `backupkit status` printed the raw code at a person; the docstring
    listing the codes named seven of the eleven. Nothing went red - the `?? reason` fallback made
    every miss look like a design choice. Typing both sides against one union turns the next
    addition into a `npm run typecheck` failure. Keep the runtime fallback anyway: reports
    PERSISTED under an older name are still on disk, and printing an unrecognised code beats
    printing "undefined".
    ✗ `const REASON_TEXT: Record<string, string> = { ... }`   // a new code is silently unexplained
    ✓ `const REASON_TEXT: Record<RunReason, string> = { ... }` // a new code fails typecheck
    ```hunt
    rg -n "RunReason|REASON_TEXT|reason:" src/engine/types.ts src/cli/internal/context.ts src/engine/internal
    expect: >= 6
    witness: src/cli/internal/context.ts
    ```
    *graduated: `npm run typecheck` itself is the guard - `REASON_TEXT` cannot compile with a
    member missing. Verify by deleting one key from the map and confirming typecheck fails.*
45. The lock RELEASE never carries the shutdown signal, and a lock is never reclaimed on identity
    the reclaiming process cannot verify. Two halves of one failure mode - a destination lock left
    on an archive host, where the ONLY thing that clears it is a 24 h TTL while `status` reads
    green (invariant 22's sibling: it fails silently, in the direction nobody watches).
    The first half: `openStore`'s runner handed `ssh.signal` to every remote command, including the
    `rm -rf` whose entire job is to run DURING a shutdown. `exec` SIGTERMs a child spawned under an
    already-aborted signal and `withTransientRetry` refuses to retry an aborted call, so the release
    got ZERO attempts and EVERY `systemctl restart` mid-run leaked the lock. A release must be
    bounded by its own `timeoutMs`, never by the signal - and the unit's `TimeoutStopSec` and
    launchd's `ExitTimeOut` must both exceed (rsync SIGTERM->SIGKILL) + that budget, or the daemon
    is killed still holding it.
    The second half: the reclaim exists because of the first, and it is the dangerous direction. A
    lock may be retaken ONLY on evidence this process can verify itself - the acquisition token it
    wrote, plus, for a persisted record, `hostname() === record.hostname` AND a dead-or-recycled
    pid. A pid probe proves nothing about another machine's process table (a shared state dir, two
    containers with separate pid namespaces, also with the SAME hostname: `isElsewhere`), and identity written where a push client could forge
    it is an attacker-controlled input to a decision whose wrong answer is two pipelines over one
    archive root.
    A lock with NO marker is the one case with nothing to verify, and "held forever" was its answer
    until a `mkdir` that timed out after the server had run it blocked a real target for 25 days.
    It is now retired, but only by WATCHING it: `staysUnmarked` looks every 10 seconds for longer than
    a live acquire can take, and one look that shows a marker ends it. Having seen such a lock before
    proves nothing, however often: it was cleared and used in between, and the next look caught a live
    holder a moment before its marker. So an earlier sighting (`MARKERLESS_ABANDONED_MS` ago) only
    decides whether watching is worth five minutes, and one is enough: asking for five of them cost a
    daily cron job five backups. A takeover that nobody finishes (`LockInspection.claim`) goes the
    same way. In a gap of more than 30 s between two looks all of that can happen, so it starts the
    watch over, for fifteen minutes by the clock at most. The gap runs from the end of one look to the
    start of the next: with the look itself counted in, a server that needed 21 s for an answer started
    every watch over, and the target was blocked for ever. And the five minutes count to the START of
    the last look, because what came after it was not seen.
    The same holds for AGE. A TTL judges a holder nobody can ask, so the holder has to keep saying it is
    alive (`refresh`, hourly) and a holder on THIS host is asked instead (`LockJournal.holder`): a
    first upload longer than 24 h used to lose its lock to the next `backupkit run`, which promoted
    the partial the first rsync was still writing into. And a recorded process start time is
    compared in UTC, or a laptop that changes time zone declares its own running backup dead. What
    the host knows is looked up by the marker the lock SHOWS, in memory and in the record alike: a
    daemon that went by its memory of an older lock took the current one from a live process.
    A record says "this lock was ours" only when it was. `unlock --force` wrote one for the lock of
    another host it had tried to delete; the delete never arrived, and five minutes later this host took
    that lock, "its own", from a running backup. Such a record is `forced`: it only makes this host wait.
    ✗ `signal: ssh.signal` on the release   /  ✗ reclaim on `record.pid` alone, or on hostname alone
    ✓ `pastStop(ssh.signal, send)`  /  ✓ same host, same container AND (!isPidAlive || start mismatch)
    ✗ `if (at - lastLookStarted > LONGEST_GAP) since = at`   // the answer took that long, nobody slept
    ✗ `await journal.held(where, marker, others)` for a lock that `unlock --force` found
    ✓ `await journal.held(where, marker, others, !mine)`
    ```hunt
    rg -n "detach|pastStop|ssh.signal|isPidAlive|isPidRecycled|isElsewhere|\.holder\(|journal\.held\(|refresh|hostname\(\)|ownerToken" src/snapshots/*.ts src/snapshots/internal src/engine/backupkit.ts
    expect: >= 64
    witness: src/snapshots/internal/lock.ts
    ```
    *graduated: `src/snapshots/tests/remote-store.test.ts` ("runs the lock release detached from the
    shutdown signal, and nothing else"), `src/snapshots/tests/lock.test.ts` (the "persisted across
    a restart" suite: never retakes a live pid, another host, an unparseable record, or a
    markerless lock across a restart; "is retired by the first run 15 minutes after another one
    saw it"; "a daemon that remembers an older lock"; "a lock past the 24h TTL": "is not taken
    from a process that is still running on this machine"; "on a machine that moved to another
    time zone"; "never retakes a lock recorded by another container of the same name, unless its run
    said that it was done"), `src/snapshots/tests/local-store.test.ts` ("never steals the lock of
    another container with the same hostname"), `src/snapshots/tests/lock-takeover.test.ts` ("counts to
    the start of the last look, not to its end"), `src/cli/tests/units.test.ts` (`TimeoutStopSec=45`, `ExitTimeOut` 45).*
46. An rsync exit code is never enough to PROMOTE a snapshot; its stderr decides, by ALLOWLIST.
    Exit 23 is one code for "one file was unreadable", "the source was not there", "the disk was
    full" and "this file is damaged at the destination"; exit 24 is one code for "a temp file went
    away" and "the source disk was unplugged". Accepting both with a warning promoted, measured
    against rsync 3.4.4: an EMPTY snapshot (source mode 0311), 76 files of 3001 (full server), 6 of
    212 (disk detached mid-run), and - because `--partial` keeps a file rsync says it "discarded" -
    a full-size, partly zero-filled file under its real name. Nothing goes red: the run reports a
    backup, `list` shows it, and it is found at restore. So `spoiledBy` lets through only lines
    known to mean "this one source file is absent" or "metadata only", an unknown line refuses, a
    vanished file costs one more pass (refused when that pass finds under half the files),
    `damagedFiles` are excluded (which deletes them), and so are the unreadable ones on a directory
    an interrupted pass wrote to. A new line goes on the allowlist only after reading what rsync
    left on disk, ANCHORED to the start of the message: an unanchored `xattr` matched a path.
    A mirror's destination is live, and repeating `--delete` over a source that just lost files
    emptied it (measured, disk detached mid-file): so it looks at the source again (`recheck`)
    before EVERY repeated pass and every retry, and fails when that look finds too little.
    ✗ `if (exitCode === 23 || exitCode === 24) { return promote("warning"); }`
    ✓ `const spoiled = exitCode === 23 ? spoiledBy(stderr) : null; if (spoiled !== null) refuse(spoiled);`
    ```hunt
    rg -n "spoiledBy|damagedFiles|sourceGone|sawVanished|staging|exitCode === 2[34]" src/rsync src/engine/internal
    expect: >= 20
    witness: src/rsync/internal/classify.ts
    ```
    *graduated: `src/engine/tests/snapshot-integrity.test.ts` (the REAL rsync over temp trees:
    every route above, asserting the CONTENT of what was promoted, and of the mirror) and
    `src/rsync/tests/classify.test.ts` ("which exit 23 may still be saved as a backup") - expect:
    >= 11 refused lines beside >= 12 allowed ones.*
47. A target that is due and NOT being backed up never goes quiet, and every line that says so
    carries the date of the last successful backup. Five separate conditions block a due target -
    failure backoff, unreachable server, held lock, low disk, a transfer that never ends - and each
    used to log once, on its edge. A lock then blocked a target for 25 days behind ONE line while
    the terminal kept scrolling with the other targets' successes; the user found out by accident.
    This is availability, but it fails exactly like a security invariant: silently, and only on the
    day the archive is needed.
    ✗ `if (!this.lockNoted.has(name)) { log.warn("skipped, locked"); }`   // once, then silence
    ✓ `remind every REMIND_MS: "NOT BACKED UP - ${describeLastSuccess(at, now)}"`
    ✗ `log.warn("locked"); alertedAt.set(name, now)`   // a warning put the next ERROR off by 6 h, each time
    ✓ `said(name, false)`   // a warning starts the reminder clock, it never restarts it
    ✗ `if (!due) continue;`   // backed up by somebody else: the next lock is then no news any more
    ✓ `if (!due) { this.lockHeld.delete(name); deps.notDue?.(name); continue; }`
    ```hunt
    rg -n "REMIND_MS|describeLastSuccess|NOT BACKED UP" src/engine src/cli/internal src/shared
    expect: >= 12
    witness: src/engine/internal/scheduler.ts
    ```
    *graduated: `src/engine/tests/scheduler.test.ts` (one reminder row per blocking condition,
    incl. "a run that never ends is reported while it hangs"), `src/engine/tests/run-history.test.ts`
    ("a lock that somebody else's backup ended is news again at the next window").*
48. A mirror's `--delete` is bounded by what was SEEN right before it, and never leaves a stand-in
    for the only copy. Four ways it silently destroyed that copy, all measured on rsync 3.4.4:
    `--partial` replaced the old file with half of the new one when the service was stopped; a
    source of ONE file went from 2 entries to 1, which is not "less than half"; fifty failed runs
    rotated the last good count away, and run 51 compared an unmounted disk with nothing; and a
    source removed mid-run (exit 24, "files vanished") emptied the copy folder by folder and was
    reported as a success. So: no `--partial`, a source without files (`hasNoFiles`) is refused without `--force`
    whatever the baseline, `baselineFiles` is handed on by every report that saved nothing, and
    `--max-delete` is set from the look before each pass. The limit shows as exit 25 only when
    nothing vanished - `deletionsStopped` reads the line.
    ✗ `args.push("--delete", "--partial")` for every spec   / ✗ `collapsed(now, previous) ? refuse : go`
    ✓ `spec.mirror = { maxDelete: deletionLimit(estimated) }` in `look()`, renewed by `recheck`
    ```hunt
    rg -n "maxDelete|deletionLimit|deletionsStopped|DELETIONS_STOPPED|baselineFiles|baselineToCarry|recheck|hasNoFiles\(" src/rsync src/engine --glob '!**/tests/**'
    expect: >= 20
    witness: src/engine/internal/target-runner.ts
    ```
    *graduated: `src/engine/tests/snapshot-integrity.test.ts` (the five "a mirror ..." rows: real
    rsync, a source that goes away before and during the copy, a stop mid-file),
    `src/rsync/tests/args.test.ts` ("buildArgs: a mirror"), `src/engine/tests/reports.test.ts` ("is
    handed on by runs that saved nothing").*
49. A path read from rsync's stderr is a BYTE string that ends at the LAST quote, and it goes back to
    rsync through a file. Cut at the first quote, `docs/"Draft".pdf` became an exclude for `docs/`:
    the whole folder was left out, and `--delete-excluded` removed what was there. Decoded as UTF-8,
    a latin1 name never matched and the run started over forever. As arguments, a few thousand
    excludes failed with E2BIG before rsync started, on every run.
    ✗ `/failed to open "(.*?)"/`   / ✗ `leftOut.map((p) => `--exclude=/${p}`)`
    ✓ `/failed to open "(.*)"/` + `unescapeName` + `withExcludeFile(paths, ...)`
    ```hunt
    rg -n "unescapeName|readableName|withExcludeFile|excludeExactly|UNREADABLE|below\(" src/rsync --glob '!**/tests/**'
    expect: >= 18
    witness: src/rsync/internal/classify.ts
    ```
    *graduated: `src/rsync/tests/classify.test.ts` ("uncopiedPaths"),
    `src/rsync/tests/local-files.test.ts` ("withExcludeFile").*
50. An archive written with `--fake-super` is only readable with `--fake-super`. A receiver without
    root stores modes and owners in an attribute, and on Linux a symlink as a 0600 text file; a
    restore without the option hands those stand-ins back and exits 0. The option is for the
    ARCHIVE side only - `-M--super` / `-M--no-super` turns it off for the output - and belongs in the
    copy AND the verify argv, or the check compares stand-ins with stand-ins and passes. A mirror is
    never read back through a restore, so it must not be written that way at all. A disk that refuses
    the attribute keeps the stand-ins and loses what they stand for: the pass is run once more without
    the option, for the rest of the run, and the check after it follows (`TransferResult.how`).
    ✗ `rsync -a <archive>/ <output>`   / ✗ `fakeSuper: dst.kind === "local" && !root` for a mirror
    ✓ `rsync -a --fake-super -M--no-super <archive>/ <output>`
    ```hunt
    rg -n "fake-super|fakeSuper|M--super|M--no-super|\bhow\b.*[,;]$" src --glob '!**/tests/**'
    expect: >= 27
    witness: src/engine/backupkit.ts
    ```
    *graduated: `src/engine/tests/restore.test.ts` ("gives back the real modes and symlinks",
    "asks for the recorded owners and modes"), `src/engine/tests/mirror-runner.test.ts` ("never uses
    --fake-super"), `src/rsync/tests/run-transfer.test.ts` ("a disk that has no extended attributes").*
51. A verify pass that printed no differences has proven something only if it FINISHED. Its verdict
    needs all four: a promotable exit code, output that was not truncated, no file it could not
    read, and no difference. A pass whose link dropped prints no change lines either. What the
    transfer already reported as missing is left out of it, or one unreadable file together with
    `verify` means that no backup is ever saved. It runs without `--timeout`: rsync is silent while it
    reads a file, so one that takes longer ended every check.
    ✗ `const ok = changedLines.length === 0;`
    ✓ `verifyTransfer(...)`, which rejects when the comparison did not finish
    ```hunt
    rg -n "verifyTransfer|uncheckedBy|\"verify\"|verify-failed" src/rsync src/engine --glob '!**/tests/**'
    expect: >= 20
    witness: src/rsync/rsync.ts
    ```
    *graduated: `src/rsync/tests/run-transfer.test.ts` ("verifyTransfer", expect: >= 5 rows of an
    unfinished pass without a change line), `src/engine/tests/snapshot-integrity.test.ts` ("verify
    checks everything but what could not be read").*
52. rsync exiting 0 does not mean that every file is on the disk. A destination that ignores case
    keeps one of `README` and `readme`, macOS does the same to the two ways to write an accent on
    EVERY disk it formats, and rsync counts both. The disk is the only witness, so a finished LOCAL
    copy is counted against rsync's own `entries`, a RESTORE included - always on a Mac, elsewhere on
    a disk that ignores case - and any error there claims nothing rather than failing a good backup.
    Both numbers must count the same things: macOS's own `._name` files on a disk without attributes,
    and lines of rsync that are about attributes only, each hid as many merged files.
    ✗ `status: exitCode === 0 ? "success" : ...`   / ✗ `absent = lines.filter((l) => l.startsWith("rsync: ")).length`
    ✓ `merged = await mergedNames(dst.path, stats.entries, absent)` and `merged > 0` is a warning
    ```hunt
    rg -n "mergedNames|ignoresCase|countEntries|entries" src/rsync src/engine --glob '!**/tests/**'
    expect: >= 33
    witness: src/rsync/internal/local-files.ts
    ```
    *graduated: `src/rsync/tests/local-files.test.ts` ("mergedNames"),
    `src/engine/tests/snapshot-integrity.test.ts` ("a file the disk merged into another one"),
    `src/engine/tests/restore.test.ts` ("a disk that merges names fails the restore").*
53. What an interrupted pass left half-copied is gone after ONE complete pass that deleted, plus one
    pass without the names the first reported as not copied - and not before. "Deleted" is the part
    that fails silently: a read error makes rsync skip every deletion, and only stdout says so. Asking
    for more (a pass that loses nothing) is no safer and never ends on a machine in use: the first
    backup was thrown away on every run.
    ✗ `if (exitCode === 24) leftovers = false;`   / ✗ `if (lost.length > 0) return pass(); // until none are`
    ✓ `leftovers = undeleted ? leftovers : "left out"; sweeping = true; return pass();`
    ```hunt
    rg -n "leftovers|sweeping|ignoreErrors|deletionSwitchedOff" src/rsync --glob '!**/tests/**'
    expect: >= 26
    witness: src/rsync/rsync.ts
    ```
    *graduated: `src/rsync/tests/run-transfer.test.ts` ("leftovers of an interrupted pass never end
    up in a snapshot"), `src/engine/tests/snapshot-integrity.test.ts` ("a busy source", "every pass
    finds another folder it may not list").*
54. The place of a disk that is not mounted looks like an ordinary directory, or like one that is
    still to be made. Nothing may create an archive root, and a mirror that filled its destination
    before is refused when that is empty now (`emptyDestination`), `--force` aside - or the backup
    goes to the system disk and is reported as a success while the real copy grows old.
    ✗ `await mkdir(this.root, { recursive: true })`   / ✗ `stats.filesTransferred > 0 ? "success" : ...`
    ✓ `await this.requireRoot()`   / ✓ `createdFiles >= entries - 1 && deletedFiles === 0` refuses
    ```hunt
    rg -n "mkdir\(|requireRoot|emptyDestination|emptyCopy|createdFiles" src/snapshots/internal/local-store.ts src/engine --glob '!**/tests/**'
    expect: >= 15
    witness: src/snapshots/internal/local-store.ts
    ```
    *graduated: `src/snapshots/tests/local-store.test.ts` ("never creates the archive root"),
    `src/engine/tests/mirror-runner.test.ts` ("a copy that is suddenly empty").*
55. Everything that deletes a COMPLETE snapshot asks first whether a restore is reading it. A restore
    takes no lock - it has to work during a backup and on an archive it may not write - so pruning
    deleted the snapshot under it, and the restore came up short. The note it leaves in the state
    directory is all there is to see it by. Notes that cannot be read stop the pruning, so the user
    who prunes must be able to read AND delete one that root made: no folder of its own, mode 0644.
    A note from another container (`isElsewhere`) names a pid that says nothing here, so it counts for
    a week: by its pid, a restore that was running looked dead and lost its snapshot.
    ✗ `for (const name of plan.prune) await store.remove(name);`
    ✓ `if (await deps.beingRestored(name)) continue;` right before `deletePlanned`
    ✗ `if (!isPidAlive(note.pid)) await rm(path);`   // whose pid?
    ✓ `isElsewhere(note) ? age < ELSEWHERE_MS : isPidAlive(note.pid)`
    ```hunt
    rg -n "store\.remove\(|deletePlanned\(|beingRestored|restores\.(reading|during)" src/engine --glob '!**/tests/**'
    expect: >= 9
    witness: src/engine/internal/target-runner.ts
    ```
    *graduated: `src/engine/tests/backupkit.test.ts` ("neither prune nor the pruning after a run
    touches a snapshot that is being restored"), `src/snapshots/tests/restore-notes.test.ts`.*
60. "Empty" and "refused" at the ARCHIVE end are never read as "new" and "busy". Both failed green.
    `mkdir -p` recreates the archive root on the system disk when the real disk is not mounted, so
    the run made a second archive there and called it a success; and a lock `mkdir` that fails for
    its own reason (full disk, read-only mount, permission) looked exactly like a held lock, so the
    target was skipped for ever with 0 failures. An archive that has a `lastSuccessAt` and holds no
    snapshot refuses without `--force`; a failed lock `mkdir` counts as contention only while the
    root listing actually shows a lock.
    ✗ `if (mkdir.exitCode !== 0) throw new LockHeldError(...)`   // ENOSPC is not contention
    ✓ `if (await this.noLockThere()) return { ...stale("no lock", null), absent: this.refusal };`
    ```hunt
    rg -n "lastSuccessAt|noLockThere|absent|refusal" src/engine/internal/target-runner.ts src/snapshots/internal
    expect: >= 10
    witness: src/snapshots/internal/remote-store.ts
    ```
    *graduated: `src/snapshots/tests/remote-store.test.ts` ("a lock that cannot be created is a
    failure that says why, not a held lock"), `src/engine/tests/target-runner.test.ts` ("an archive
    that lost everything").*
61. A snapshot this host made is never deleted as "future-dated, not ours". The split in
    `splitFutureSnapshots` trusts the clock, and the clock is what is wrong in the ordinary case: a
    laptop six minutes ahead that NTP corrects mid-run deleted the snapshot it had just promoted
    while reporting success, and `prune` on a clock five days behind deleted 10 of 12 good ones. A
    run that finds its OWN name in the future prunes nothing; `prune` refuses when any future name
    is one its run reports made.
    ✗ `prune = [...future, ...plan.prune]`   // before asking whose those names are
    ✓ `if (future.includes(snapName)) throw new Error("this host's clock moved back ...")`
    ```hunt
    rg -n "splitFutureSnapshots|isFutureSnapshotName|newestUndeletable" src --glob '!**/tests/**'
    expect: >= 12
    witness: src/engine/internal/target-runner.ts
    ```
    *graduated: `src/engine/tests/target-runner.test.ts` ("never include the snapshot this run just
    made"), `src/engine/tests/backupkit.test.ts` ("prune refuses on a clock that is behind this
    host's own snapshots, and --force overrules").*
62. A check in the push jail holds only for what a SECOND session cannot change. One key opens many
    sessions, and `check_no_symlink_prefix` looks once: two stock rsyncs in one `.partial` wrote a
    key outside the root, because the second replaced `d/` by a symlink while the first was in it,
    and a transfer of one symlink created the `.partial` itself as a link for a session that was
    already checked. So: a symlink can only ever exist INSIDE a `.partial`; no lifecycle operand
    reaches in there; whatever writes into a `.partial`, reads one, or renames goes through
    `run_locked`; and a receiving operand ends in a slash. A new verb, a deeper operand or an
    unlocked `exec` breaks this without a failing check. `n` skips the lock only as the FIRST
    letter of the bundle: later on it can be the value of another option (`-Tn`, `-en.`).
    ✗ `validate_rsync "$@" || fail; exec "$@"`
    ✓ `recv:* | send:*.partial) run_locked wait "$@" ;;`
    ```hunt
    rg -n "run_locked|exec |rsdry|check_no_symlink_prefix" src/snapshots/internal/backupkit-remote.sh
    expect: >= 20
    witness: src/snapshots/internal/backupkit-remote.sh
    ```
    *graduated: `src/snapshots/tests/jail-sessions.test.ts` (both escapes with real rsyncs, and who
    waits for whom), `src/snapshots/tests/jail.fake.test.ts` ("refuses %s, although every component
    is a legal name").*
63. A stale lock is WON, never found. "Look again, then delete" put two backupkits inside one archive
    in 29 of 905 tries: both had looked, and the slower one deleted the lock the faster one had just
    taken. Before anything is deleted or overwritten, `takeOver()` makes ONE fixed name inside the
    judged lock with a plain `mkdir` (no `-p`, no retry), then compares the lock with what was
    judged. Remotely the name must look like a time, because deployed jails accept nothing else, and
    must be neither fresh nor the oldest marker, which is the owner's token: year 9xxx. The name
    follows from the newest TIME in the lock and from nothing else (`claimOn`): it followed from the
    newest entry, so the second of two processes that both knew a dead run's lock as their own saw the
    first one's claim, took the next name, and both had won. Locally the age of a claim is measured by
    the clock of the disk (`diskNow`), and whoever has no meta in the lock yet gives way to a later claim.
    The empty folder that this clock is read from is deleted with `rmdir` only, also when a day later
    another run sweeps up the one of a run that was killed: a name alone does not say what is in it. And
    a lock that is gone when its meta is to be written was taken by somebody else (`lostLock`): that is
    a skip, never a failed backup.
    ✗ `if (sameAsInspected) await this.remove()`, or a claim one second after the claim that is there
    ✓ `mkdir -- <lock>/9026-...` won, listing equals `[...seen, claim]`, and only then `remove()`
    ```hunt
    rg -n "takeOver|claimOn|CLAIM_PREFIX|diskNow|lostLock" src/snapshots/internal
    expect: >= 32
    witness: src/snapshots/internal/lock.ts
    ```
    *graduated: `src/snapshots/tests/lock-takeover.test.ts` (the orders in which the commands of two
    contenders can arrive).*
64. After the rename in `promote` has worked, a run can only end in `success` or `warning`. The snapshot has its name,
    so a listing or a prune that fails afterwards is a warning ABOUT a saved backup. One unguarded
    `await` there turned a good snapshot into a FAILED run that showed the date of the one before it.
    That includes the look INSIDE `promote`: a source with 20,000 files in its top folder made that
    listing too long, so every run failed on a saved snapshot and nothing was pruned any more.
    ✗ `const completeNow = await deps.store.listComplete();`   // after the promote, link just dropped
    ✓ the same line in a `try` whose `catch` adds to `problems`
    ```hunt
    rg -n "store\.promote|problems\.push|store\.listComplete" src/engine/internal/target-runner.ts
    expect: >= 7
    witness: src/engine/internal/target-runner.ts
    ```
    *graduated: `src/engine/tests/target-runner.test.ts` ("a link that drops right after the snapshot
    was saved", "a retention failure never demotes a promoted run").*
65. A lock is deleted only right after a look that still shows OUR marker, and that delete is sent
    once. The first `rm -rf` can have worked while its reply got lost, and a laptop that slept through
    a day wakes up holding nothing: both deleted the lock of the backupkit that had come after, and
    let a third one in next to it. A new look before a second one is not enough either: the first one
    can still be on its way, and arrive when the second has worked and somebody else is in. So after a
    delete without an answer the release only looks, and leaves what is still there to a later run. A
    lock that shows no marker at all is left alone too, and so is one that shows our marker next to
    somebody else's (see 85). `remove` is for `unlock --force`.
    ✗ `runner(["rm", "-rf", "--", lockPath], { retryPolicy: { attempts: 2 } })`
    ✓ `if (await this.holds()) await this.remove()`, and after a failure `holds()` alone
    Sent once, it needs the time of any other command: see 22.
    ```hunt
    rg -n "backend\.(release|remove)\(|holds\(|assertSoon\(|removeOwn|changedHands|this\.remove\(\)" src/snapshots/internal
    expect: >= 19
    witness: src/snapshots/internal/remote-store.ts
    ```
    *graduated: `src/snapshots/tests/lock-takeover.test.ts` (two contenders, with a reply lost or a
    command late at every place; "the release of a remote lock").*

66. An older version can still be running, and its files are still there. Whatever it reads must keep
    its form, and whatever it wrote is input to be judged. `pidStartTime` was changed to UTC, and a
    2.5.0 daemon next to the new version took a live lock for a dead one and promoted a snapshot that
    was still being written. A 2.5.0 report of "warning, 0 files" (a forced run without its source)
    became the baseline of the collapse guard, and a mirror deleted 35 of 40 files. Add a field, never
    change the meaning of one; and repair an old record where it is READ, not in every reader. It works
    the other way round as well: a 2.5.0 record has only the local `pidStartTime`, so one that is whole
    quarter hours off is the same process seen from another time zone (`isPidRecycled`).
    And what an old record leaves out is not known, never zero: 2.5.0 kept the names of 100 files it
    could not copy, and not how many there were, so the first run after an upgrade looked like a
    collapse, and retention was off for 50 runs. It is not a baseline then (`newestStats`).
    ✗ `pidStartTime: <the same moment, written differently>`
    ✓ `{ pidStartTime, pidStartTimeUtc }`, and `foundNoSource(report)` inside `readTargetReports`
    ```hunt
    rg -n "pidStartTime|foundNoSource|startTime\(" src --glob '!**/tests/**'
    expect: >= 23
    witness: src/snapshots/internal/lock.ts
    ```
    *graduated: `src/snapshots/tests/lock.test.ts` ("keeps the form that 2.5.0 compares"),
    `src/engine/tests/reports.test.ts` ("a %s that backed up nothing at all is read as a failure",
    "of 2.5.0, one with a hundred skipped files is no baseline").*

67. Every rsync with `-H` gets `--no-inc-recursive`, dry runs too, and after a pass that gave up on a
    file comes one WITHOUT `-H`. rsync lets the second name of a hard-linked file wait for the first.
    When that one fails - unreadable, vanished, a read error, in a folder of the copy that nobody may
    look into - an incremental run waited for ever: `--timeout` does not end it, the run never failed,
    and nothing was backed up any more. The flag alone turns the hang into silence: the second name is then missing, or
    still old, and only the first is named. A pass that treats every name as a file of its own names
    or copies each of them.
    ✗ `args.push("-aH")`   / ✗ `uncopied.unreadable.forEach((path) => report(path)); // all of them?`
    ✓ `args.push("--no-inc-recursive")` in every mode; `if (links !== "apart" && (!relink || uncopied.hidesNames)) { links = "apart"; return pass(); }`
    ```hunt
    rg -n "no-inc-recursive|hidesNames|separateLinks|\"apart\"|\"-H\"|\"-a\"" src --glob '!**/tests/**'
    expect: >= 21
    witness: src/rsync/internal/args.ts
    ```
    *graduated: `src/rsync/tests/rsync.integration.test.ts` ("a file with two names that changed and
    cannot be read any more": the real rsync, with a time limit, a dry run included), `src/rsync/tests/args.test.ts` ("rsync
    never recurses in steps"), `src/rsync/tests/run-transfer.test.ts` ("a file with
    several names (hard links)").*
68. What rsync SKIPS, it also leaves in the copy. A file that is a socket, a pipe or a device now is
    only mentioned on stdout, with exit 0 - and under its name stays what was there: half a file of an
    interrupted pass, saved in a snapshot that called itself complete, or for ever the old one in a
    mirror. Only an exclude removes it, because of `--delete-excluded`. The other side of that: an
    exclude for a file that merely cannot be READ deletes the last copy a mirror has of it, so there
    the rule must hold for both sides (`-,sr`) instead.
    ✗ `if (exitCode === 0) return "success"`   / ✗ `withExcludeFile([...unreadable], ...)` for a mirror
    ✓ `replaced = await existing(dst.path, nonRegularPaths(stdout))`   / ✓ `withExcludeFile(gone, run, unreadable)`
    ```hunt
    rg -n "nonRegularPaths|replaced|withExcludeFile|-,sr" src/rsync --glob '!**/tests/**'
    expect: >= 17
    witness: src/rsync/rsync.ts
    ```
    *graduated: `src/rsync/tests/rsync.integration.test.ts` ("a file that became a pipe is not kept as
    it was"), `src/rsync/tests/run-transfer.test.ts` ("a file that is a socket, a pipe or a device
    now", "a mirror keeps its older version of what cannot be read").*
69. Deleting a snapshot changes the mode of FOLDERS only, never of a file and never through a symlink.
    A file in an old snapshot is the same inode as in the ones that stay, so `chmod -R u+w` before
    the delete rewrites the modes of every backup that is kept. Without the chmod on folders a
    read-only one (a Go module cache) can never be deleted, and retention frees nothing.
    ✗ `chmod -R u+rwX <snapshot> && rm -rf <snapshot>`
    ✓ `removeTree(root)`: `rm`, and only when that fails `chmod(dir, 0o700)` for each real directory
    ```hunt
    rg -n "chmod\(|removeTree\(|\brm\(" src/snapshots/internal --glob '*.ts'
    expect: >= 11
    witness: src/snapshots/internal/local-store.ts
    ```
    *graduated: `src/snapshots/tests/local-store.test.ts` ("deletes read-only folders, also those an
    older version left behind").*
70. A schedule window runs from its anchor to the NEXT anchor, and only `src/shared/time.ts` decides
    which window a moment is in. Windows used to begin at midnight while the run was due from `at`:
    a daily 22:00 backup that was missed - lid shut, server down - was forgotten at 00:00, when a
    window began whose anchor still lay ahead. A laptop that is off at 22:00 every day was never
    backed up again, without one line, because "not due" is not a failure. The due check, the next
    due time, the overdue flag and both pipelines' dedup must therefore share `windowIndex`.
    ✗ `return now >= windowAnchor(schedule, calendarIndex(now))`   // the missed window is gone at 00:00
    ✓ `return newest === null || windowIndex(schedule, newest) !== windowIndex(schedule, now)`
    ```hunt
    rg -n "windowIndex|windowAnchor|isDue\(" src --glob '!**/tests/**'
    expect: >= 14
    witness: src/shared/time.ts
    ```
    *graduated: `src/shared/tests/time.test.ts` ("a window runs from its anchor to the next one",
    over 9 schedules x 15 windows; "a window missed before midnight is still due the next
    morning") and `src/engine/tests/scheduler.test.ts` ("a window missed while the machine
    slept").*
71. A run history that cannot be READ is not an empty one. `readTargetReports` answered every readdir
    error with `[]`, so `backupkit status` beside a root service printed `never` with 0 failures, and
    a broken state directory looked like a fresh install. Only ENOENT means "none yet".
    ✗ `catch { return []; }`
    ✓ `catch (error) { if (code === "ENOENT") { return []; } throw new SnapshotStoreError(...); }`
    ```hunt
    rg -n "readdir\(|return \[\]" src/engine src/snapshots --glob '!**/tests/**'
    expect: >= 6
    witness: src/engine/internal/reports.ts
    ```
    *graduated: `src/engine/tests/reports.test.ts` ("a report directory that cannot be read throws
    instead of being an empty history") and `src/engine/tests/run-history.test.ts` ("a run history
    that cannot be read").*
72. A recorded time that lies ahead of the clock never decides anything. One run made while the clock
    was wrong left a report dated 2029: as the newest report it hid every later one, as a failure it
    stopped the target until 2029 across restarts, as a last success it read "just now", and as the
    time of the last reminder it silenced the next. It must lose against every real date, sort last,
    rotate first, and start no wait.
    ✗ `if (now - last < REMIND_MS) { return; }`   // negative for years
    ✓ `if (last <= now && now - last < REMIND_MS) { return; }`
    ```hunt
    rg -n "isAhead|latestBackup|backoffUntil|CLOCK_SLACK_MS|splitFutureSnapshots" src --glob '!**/tests/**'
    expect: >= 20
    witness: src/engine/internal/reports.ts
    ```
    *graduated: `src/engine/tests/reports.test.ts` ("reports written while the clock ran ahead"),
    `src/engine/tests/scheduler.test.ts` ("a clock that is set back does not silence the reminders",
    "ignores a failure dated in the future") and `src/engine/tests/run-history.test.ts` ("one failure
    recorded in 2029").*
73. What goes wrong with one target, or with the record of a run, stays there. A report that could not
    be written used to turn a saved backup into a failed run (and a mirror was sent again every 30 s);
    a missing rsync or a held lock threw out of `runPass`, so the later targets never ran, or the
    rows of the ones that had FAILED were thrown away. `persistReport` does not throw, and `runPass`
    turns every throw into that target's own row. The same for one snapshot: the oldest is deleted
    first, so a single locked folder kept every later one, 25 with `keepLast: 3`. The loop goes on, and
    names what is left. Only a server that is gone, or a stop, ends it.
    ✗ `await writeTargetReport(dir, report); return report;`   // ENOSPC = "backup failed"
    ✓ `try { await writeTargetReport(dir, report); } catch (error) { warnOncePerEpisode(error); }`
    ```hunt
    rg -n "writeTargetReport\(|persistReport\(|recordOutcome\(" src/engine --glob '!**/tests/**'
    expect: >= 9
    witness: src/engine/backupkit.ts
    ```
    *graduated: `src/engine/tests/run-history.test.ts` ("a one-shot pass", "a state directory that
    cannot be written"), `src/engine/tests/target-runner.test.ts` ("a snapshot that cannot be deleted")
    and `src/cli/tests/commands.test.ts` ("exits 3 when another run holds a
    target, with every other row still printed").*
74. The reachability probe dials what SSH will dial, or nothing (invariant 43's other half). It took an
    explicit remote's `host:port` from the config, but ssh reads `~/.ssh/config` for those too: a
    server behind a `ProxyJump` is unreachable from this machine BY DESIGN, so `start` skipped its
    target for ever while `run` worked. Ask `ssh -G` for every kind of remote, treat a proxy as "no
    verdict", and forget a resolved address the moment a probe of it fails.
    ✗ `if (remote.kind === "explicit") { return { host: remote.host, port: remote.port }; }`
    ✓ `return resolved.proxied ? null : { host: resolved.hostname, port: Number(resolved.port) };`
    ```hunt
    rg -n "remoteEndpoint|resolveAlias|proxied" src --glob '!**/tests/**'
    expect: >= 12
    witness: src/ssh/reach.ts
    ```
    *graduated: `src/ssh/tests/reach.test.ts` ("remoteEndpoint") and
    `src/engine/tests/run-history.test.ts` ("is looked up again after a probe failed, and only
    then").*
75. A local destination root is checked by whoever opens it, each time, and never for all targets at
    once. In the global preflight one unplugged disk ended `run`, `start` and the service with exit 1:
    no target was backed up, and `status` had no failure to show. Outside it nothing checks the root
    unless the caller does: a new verb that goes straight to `storeFor` would write into a root others
    can write to, or list an unmounted one as empty.
    ✗ `await this.preflight(); ... this.storeFor(target, "unattended").listComplete()`
    ✓ `await this.checkRoot(target); ... this.storeFor(target, "unattended").listComplete()`
    ```hunt
    rg -n "storeFor\(|checkRoot\(" src/engine/backupkit.ts
    expect: >= 16
    witness: src/engine/backupkit.ts
    ```
    *graduated: `src/engine/tests/run-history.test.ts` ("a destination folder that is not there") -
    expect: a refusal from run, list, prune, restore and unlock each.*
76. A line that says a target is NOT backed up asks the run reports first, not the memory of the
    process that prints it. The `backupkit run` it advises is another process: after it had
    succeeded the daemon went on saying NOT BACKED UP, with the date of the day before, every 6 hours.
    Every such line of the `Scheduler` class goes through `stillBehind`.
    It holds for a backup that is NO LONGER there too. The clock was a day ahead for one run, and
    `prune --force` deleted that snapshot: the daemon kept the later date, so on that day there was no
    backup and no line. The reports win over the memory (`rehydrate`), unless they could not be written
    (`unsaved`). What only the archive told us stays (`seenAt`), but nothing dated in the future does,
    and the archive is asked again when that day comes. On this disk, a last success whose snapshot is
    gone is not one (`historyOf`).
    ✗ `lastSuccessAt: latestBackup(this.lastSuccessFor(target), derived.lastSuccessAt, now)`
    ✓ `lastSuccessAt: latestBackup(unsaved ? current.lastSuccessAt : seenAt, derived.lastSuccessAt, now)`
    ✗ `log.error(`NOT BACKED UP - ${describeLastSuccess(backoff.lastSuccessFor(name), now)}`)`
    ✓ `if (!(await this.stillBehind(target))) { return; }`
    ```hunt
    rg -n "stillBehind|NOT BACKED UP|not reachable" src/engine/internal/scheduler.ts
    expect: >= 6
    witness: src/engine/internal/scheduler.ts
    ```
    *graduated: `src/engine/tests/scheduler.test.ts` ("a backup made by hand meanwhile is looked up",
    "a last backup dated in the future that is deleted %s", "reading the history again takes back a last
    success") and `src/engine/tests/run-history.test.ts` ("made by hand next to a running scheduler",
    "a last backup whose snapshot is gone").*
77. Time passes between two commands, and a command without an answer is not over. A laptop can sleep
    for a day between winning a lock and marking it, and the server can run a command 100 s after its
    sender was killed. Both ended with two backupkits in one archive. So whoever marks a lock looks
    afterwards whose it is by now (`writeMeta`; the local one looks right before its rename), marking,
    entering or deleting a lock follows within `NEXT_STEP_MS` on the step it rests on (`assertSoon`),
    the release is recorded BEFORE it starts and again when it fails, and for `LATE_COMMAND_MS` after
    that not even this host retakes the lock. The times hang together: `NEXT_STEP_MS` plus those
    100 s has to stay below `UNMARKED_WATCH_MS` AND below `LATE_COMMAND_MS`. That one was 3 minutes: a
    marker of ours that came late in a lock somebody had just made passed for our own lock before the
    holder had put its marker next to it. The clock is read AFTER a look, which a machine can sleep
    through, and one that was set back starts the wait over. The wait counts from when the delete was
    SENT, not from when the release began: the looks before it can take minutes. `unlock --force` records
    its delete like any release, but as `forced` (see 45). What is left is a machine that falls asleep while the delete itself is on its way, or a
    local process that is suspended for over 30 s between its last look and the rename or delete; no
    command a jail accepts can close that.
    ✗ `await backend.writeMeta(); return fn();`   // whose lock is it by now?
    ✓ our marker is the newest, no claim, `this.assertSoon(since)`: then `return`, else `lostLock`
    ✗ `await journal.orphaned(...); if (await this.holds()) await this.remove();`   // two slow looks later
    ✓ `if (await this.holds()) { await journal.orphaned(...); await this.remove(); }`
    ```hunt
    rg -n "NEXT_STEP_MS|LATE_COMMAND_MS|UNMARKED_WATCH_MS|lostLock\(|assertSoon\(|orphaned\(" src/snapshots/internal
    expect: >= 34
    witness: src/snapshots/internal/remote-store.ts
    ```
    *graduated: `src/snapshots/tests/lock-takeover.test.ts` ("one falls asleep", "one command comes
    late", "a marker comes late, and its host is back after 3 minutes", "a holder that wakes up in
    somebody else's lock stays out of it"), `src/snapshots/tests/lock.test.ts` ("a release that fails
    counts from when it failed"), `src/snapshots/tests/remote-store.test.ts` ("says when the delete was
    sent, not when the release began").*
79. A guard against an unmounted disk gives way to `override`, never to `force`. `--force` is what
    somebody types who does not want to wait, and every line about a failure advised it: after the
    guard had refused to empty a mirror, `status` said "retry now with --force", and that run emptied
    the only copy. `override` is `--force` AND the target's name, and no text advises that pair
    except the message of the guard itself.
    ✗ `if (options.force !== true && hasNoFiles(before)) { refuse(); }`
    ✓ `if (options.override !== true && hasNoFiles(before)) { refuse(); }`
    ```hunt
    rg -n "options\.(force|override)|run --force" src/engine src/cli --glob '!**/tests/**'
    expect: >= 14
    witness: src/engine/internal/target-runner.ts
    ```
    *graduated: `src/engine/tests/mirror-runner.test.ts` ("--force alone does not make a shrink real",
    "refuses an empty source whatever it is compared with"), `src/engine/tests/target-runner.test.ts`
    ("--force alone does not") and `src/cli/tests/commands.test.ts` ("explains WHY a target is failing").*
80. Whoever judges the config file judges the files it INCLUDES as well. Each of them can set `sshBin`
    or `rsyncBin`, a program that backupkit runs, as root in the service. The preflight and `service
    install` checked `configPath` only: a base file that others could write to was root for any local
    user, while the same mode on the main file was refused. A new check, or a new way to load a file
    into the config, uses both `configPath` and `includedFiles`.
    ✗ `assertConfigTrusted(deps, config.configPath);`
    ✓ `[config.configPath, ...config.includedFiles].forEach((path) => assertConfigTrusted(deps, path));`
    ```hunt
    rg -n "includedFiles|configFiles|assertConfigTrusted\(|readFileSync\(" src/config src/engine/backupkit.ts src/ssh/permissions.ts src/cli --glob '!**/tests/**'
    expect: >= 9
    witness: src/config/internal/include.ts
    ```
    *graduated: `src/ssh/tests/permissions.test.ts` ("included config files"),
    `src/cli/tests/service.test.ts` ("refuses the same for a file that the config includes") and
    `src/config/tests/include.test.ts` ("names every file it read").*
81. The PLACE of a destination is compared, not its spelling. The check in the config compares
    strings, and a symlink, a second mount or another case is another string for the same folder: a
    mirror wrote into the archive of another target, deleted every snapshot in it and reported a
    success, and the next pass did it again. `checkPlace` compares device and inode of the folder and
    all its parents with every other local destination, disabled ones included, because their archives
    are there all the same. For a push without the jail `checkServerPlace` asks the server, with every
    other target of the same account: there the names were all that counted for longer, and a mirror
    deleted an archive through a symlink. Both belong in `checkRoot` (75), never in the global
    preflight: a disk can be plugged in later, and a folder that is not there cannot collide. The inode
    alone is not a place: the root of every ext4 disk has number 2.
    ✗ `outer === inner || inner.startsWith(`${outer}/`)`   // as the only check
    ✓ `holds(await placeOf(outer), await placeOf(inner))`
    ```hunt
    rg -n "holds\(|placeOf\(|check(Server)?Place\(|startsWith\(.*oot" src/engine src/config --glob '!**/tests/**'
    expect: >= 13
    witness: src/engine/internal/places.ts
    ```
    *graduated: `src/engine/tests/places.test.ts` ("a destination that is another target's folder under
    a second name", "two push destinations on one server") - expect: both targets of a pair refused by
    run, --dry-run, prune and check.*
82. A mirror never covers a file that backupkit itself needs. It deletes what its source does not have,
    so a mirror of a home directory deleted the config, the keys and the run reports of the backupkit
    that ran it. `exclude` is no way out: rsync gets `--delete-excluded`. Whatever backupkit starts to
    keep on disk - a new file named in the config, a new directory - goes into `ownFiles`.
    ✗ `files.push(["the audit log", config.audit.file])`   // read and written, but not in `ownFiles`
    ✓ the same row in `ownFiles` of `src/engine/internal/places.ts`
    ```hunt
    rg -n "configPath|includedFiles|stateDir|runtimeDir|logging\.file|identityFile|knownHostsFile|passphrase" src/config/types.ts src/shared/types.ts src/engine/internal/places.ts
    expect: >= 29
    witness: src/engine/internal/places.ts
    ```
    *graduated: `src/engine/tests/places.test.ts` ("a mirror over backupkit's own files") - expect: a
    refusal for each kind of file, by either name.*
83. What is wrong with ONE remote fails the targets of that remote, and it still fails them before
    anything connects. In the global preflight a missing key, even of a remote that nothing used, ended
    `run`, `start` and the service, and `status` had no failure to show. Outside it the danger is the
    opposite one: a connection with a key that others can write, because a new verb forgot to look.
    So every connection to a remote takes its agent from `authSockFor`, which throws for a remote that
    was not prepared or is not in order, and every verb calls `prepare` with the remotes it connects to:
    one that only opens archives uses `prepareArchives`, or a local archive cannot be restored on the
    day that the key of its source is gone. An agent can also lose a key later, so whatever goes on for
    longer calls `retryKey` before each run.
    ✗ `runRemote(remote, argv, { authSock: this.authSock })`
    ✓ `runRemote(remote, argv, { authSock: this.authSockFor(remote) })`
    ```hunt
    rg -n "authSock|this\.prepare(Archives)?\(|this\.retryKey\(|checkRemoteFiles\(" src/engine/backupkit.ts
    expect: >= 20
    witness: src/engine/backupkit.ts
    ```
    *graduated: `src/engine/tests/remotes.test.ts` ("fails the targets of that remote, before any
    connection, and no other", "no verb connects to a push server with a key that is not in order",
    "no verb that opens a local archive looks at the remote it came from", "a key that was loaded").*
85. A lock is ours only when EVERY time in it is one we know. Finding our own marker in it proves
    nothing: the server ran that `mkdir` a minute after we had given up on it, in the lock that another
    host had taken since. It sorted first there, so to us that lock was our own, left behind. We
    deleted it, and renamed the `.partial` of a backup in progress away. So a run writes every marker
    down BEFORE it sends it (`LockJournal.add`), a lock with one more is nobody's to retake
    (`LockJournal.holder`) or to release (`holds`), and only its holder, who knows that nobody else can
    be inside, adds a stray one to its own list. A local lock has the same question about its pid: "it
    is alive" says nothing about the RUN that took the lock, so the meta names that as well (`scope`).
    Without the time at which it started it says nothing about the PROCESS either: after a restart of
    the machine every pid is alive again, and that lock was held for good (`judge`, `RestoreNotes`).
    A marker counts whole seconds, so a hold is a marker AND a pid (`sameHold`). One process can have
    two runs on one archive: a run ends only the record of its own marker, and a local scope is over
    only after its lock is deleted.
    ✗ `if (record.marker === markers[0]) { /* ours */ }`   / ✗ `markers.includes(this.ownerToken)`
    ✓ `accountedFor(record, times).length === times.length`
    ```hunt
    rg -n "accountedFor\(|\.knows\(|\.holder\(|journal\.add\(|others|ownerToken|SCOPE_PREFIX|running\." src/snapshots/internal
    expect: >= 47
    witness: src/snapshots/internal/lock.ts
    ```
    *graduated: `src/snapshots/tests/lock-takeover.test.ts` ("a marker that comes late, in somebody
    else's lock", "a marker comes late, and its host is back after 5 minutes"),
    `src/snapshots/tests/lock.test.ts` ("a lock is ours only when every time in it is", "a lock that
    this very process left behind"), `src/snapshots/tests/remote-store.test.ts` ("writes each of those
    markers down before it is sent").*
86. An archive goes by names, so whoever takes a name for a backup asks `sortArchive` or `newestBackup`
    first, and whoever DELETES one for being empty does it with `removeEmpty`. Version 2.5.0 saved a
    snapshot on every run while the disk of the source was not mounted, and each reader of the listing
    took those for backups: the due check, `status`, `restore latest`, and retention. The first fix
    deleted them by their run report, and one had the only copy of a file in it. The second one
    recognised them ONLY by their report. Reports rotate after 50 runs, get lost with the state
    directory, and count one file for an empty mount point as for a source without files: then the
    empty ones pushed out every real backup, with exit 0. A report can say that a snapshot HAS files;
    that it has none, or that nothing is known, is a question for the archive. Once an empty one is
    deleted nobody can ask any more, and its run was the last successful backup again. So the engine
    deletes them through `Backupkit.removeEmpty` only, which corrects the history (`recordEmpty`). And
    what a report says about an archive (`lookedUpTo`) holds for that archive only (invariant 98).
    A `.DS_Store` is nothing: Finder writes one into every folder it shows, and the source without
    files whose snapshot had one was refused every day. No other name is, and on a server the WHOLE
    listing is compared, because a file can be called "a line break".
    ✗ `const newest = (await store.listComplete()).at(-1);`   / ✗ `if (reports.some(foundNoSource)) await store.remove(name)`
    ✓ `await newestBackup(await store.listComplete(), reports, store, kinds)`
    ✓ `contents.empty.includes(name) && (await store.removeEmpty(name))`   // false, and nothing deleted, with files in it
    ```hunt
    rg -n "listComplete\(\)|sortArchive\(|sortFor\(|newestBackup\(|newestIn\(|isEmpty\(|removeEmpty\(" src/engine --glob '!**/tests/**'
    expect: >= 30
    witness: src/engine/internal/contents.ts
    ```
    *graduated: `src/engine/tests/run-history.test.ts` ("an empty snapshot of 2.5.0", "a snapshot of 2.5.0
    with files in it is kept", "the run reports do not have to know that a snapshot is empty"),
    `src/engine/tests/contents.test.ts`, `src/engine/tests/reports.test.ts` ("recordEmpty") and
    `src/engine/tests/target-runner.test.ts` ("the empty snapshots of version 2.5.0").*
87. A disk that can be a network share is asked by another program, with a time limit, before this
    process looks at it. A network share whose server is gone never answers. The share of a target that
    was disabled for that very reason stopped every other target, and a time limit in this process is
    not enough: Node cannot end while one of its file threads hangs, so `stop` and `run` hung as well.
    The target's OWN folder is asked as well, for up to a minute (`OWN_DISK_MS`), and no answer fails
    that target: "not there" would skip the comparison. Looked at directly, one dead share ended the
    backups of every target, without a line. Whatever else reads a local archive outside a run asks too
    (`historyOf`, and the look for a lock in `status`, which `start` shows before it schedules anything).
    The SOURCE of a push is asked in the same way (`sourceGate`): rsync waits for a dead share for as long
    as it is gone, whatever its own time limit is. And the program that asks is a `background` one:
    not even SIGKILL ends it there, and `run` had printed its last line and stayed. The config files are
    no exception: `watchFile` holds a file thread for each of them, and with four on a dead share no target
    was started any more, without a word (`modifiedAt`).
    ✗ `watchFile(configPath, changed)`   / ✗ `await placeOf(other.dst.path)`   / ✗ `if (!target.enabled && !(await answers(dst.path)))`
    ✓ `await placeOfOther(other.dst.path)`   / ✓ `if (!(await answers(dst.path, OWN_DISK_MS, signal)))`
    ```hunt
    rg -n "placeOf(Other)?\(|answers\(|modifiedAt\(|sourceProblem\(|watchFile\(" src/engine --glob '!**/tests/**'
    expect: >= 20
    witness: src/engine/internal/places.ts
    ```
    *graduated: `src/engine/tests/places-hung.test.ts` - expect: no answer in time, and a program that
    cannot be ended, both count as "not there"; a dead share of one enabled target, as archive or as source, fails that one only.*
88. A problem with backupkit's own ssh-agent is the problem of the remotes that need it. Thrown from
    `loadKeys` it ended the whole pass: an agent that did not answer also stopped the targets with an
    alias or with a plain key, and `status` had no failure to show. Only one thing is thrown there:
    the refusal of a service to start with a key that needs a passphrase. And nothing asks a person for
    a passphrase once the scheduler runs (`again`): the prompt waits until somebody comes, and every
    target with it.
    ✗ `const sock = await ensureAgent(deps);`   // in `loadKeys`, outside a try
    ✓ `catch (error) { noAgent = error; }`, thrown again per key that needs the agent
    ```hunt
    rg -n "ensureAgent\(|noAgent|again|hasTty\(" src/ssh/agent.ts
    expect: >= 12
    witness: src/ssh/agent.ts
    ```
    *graduated: `src/ssh/tests/agent.fake.test.ts` ("an agent that does not answer", "a key that the
    agent had, and lost").*
89. A program that ended by SIGINT at a terminal says that somebody pressed Ctrl-C, and it can say so
    before our own handler has run. Taken for a failure, a stop was recorded as a failed backup, and the
    next runs waited "after a failure". Whoever starts a program that a person can interrupt waits for
    our own stop first (`hearStop`). And a program that a signal ended has not ANSWERED (`exitCode` is
    null). `ssh-add -l` that a stop had killed read as "no agent there": the socket of a live agent was
    removed, with typed keys in it. The same for `ls` on a dead share (87) read as "it answers".
    ✗ `if (result.exitCode !== 0) { throw new SshError("ssh-add failed"); }`
    ✓ `await hearStop(result, deps.signal);` before it, then `deps.signal.aborted` decides
    ✗ `return exitCode === 0 || exitCode === 1;`   / ✗ `(result) => !result.timedOut`
    ✓ `if (exitCode === null) { throw new SshError(...); }`   / ✓ `(result) => result.exitCode !== null`
    ```hunt
    rg -n "hearStop\(|await exec\(|exec\(\"ls\"|stdio: \"inherit\"|exitCode [!=]== null" src/ssh/agent.ts src/engine/internal/places.ts
    expect: >= 8
    witness: src/ssh/agent.ts
    ```
    *graduated: `src/ssh/tests/agent.fake.test.ts` ("a tool that ended by Ctrl-C", "a stop never removes
    the socket of an agent that may be alive") and `src/engine/tests/places-hung.test.ts` ("counts as not
    there when the program that asks was ended by a signal").*
90. A disk can list another name than it was given. HFS+, exFAT and FAT on a Mac list `é` as `e` and an
    accent, and HFS+ lists a byte that is not UTF-8 as `%E9`. rsync finds such a file under both names,
    but when it looks for files to delete, the source seems not to have it. It deleted all of them from
    a mirror and copied them again: a link that dropped in between left a mirror without them, and the
    older copy of an unreadable one was gone for good. So a spec for a LOCAL copy goes through
    `fitToDisk` before the first look at it, and a mirror there protects every name outside ASCII from
    deletion (`KEEP_REWRITTEN`), in every rsync of the run. An unfinished snapshot does too, or a first
    backup of a folder such as `Bücher` begins again after every interruption: `deleteRewritten` then takes
    away what can be half a file (see 91). A dry run says nothing of such names, so "nothing to delete"
    does not mean that the copy is empty (`hasKept`).
    When nobody can find out what the disk does, the answer is yes. And no name is ever converted
    (`--iconv`): Apple's converter makes another sign of every emoji without an error, and `/` or `..`
    of two others.
    ✗ `const spec = specFor(target, target.dst, null, sshTokens);`   / ✗ `catch { return false; }`
    ✓ `const spec = await fitToDisk(specFor(...))`   / ✓ `catch { return true; }` in `listsDecomposed`
    ✗ `args.push("--iconv=UTF-8-MAC,UTF-8")`
    ```hunt
    rg -n "specFor\(|fitToDisk\(|listsDecomposed\(|KEEP_REWRITTEN|REWRITTEN\b|rewritesNames|iconv" src/rsync src/engine --glob '!**/tests/**'
    expect: >= 22
    witness: src/rsync/rsync.ts
    ```
    *graduated: `src/rsync/tests/names.test.ts` ("the answer is yes where it cannot try"),
    `src/rsync/tests/args.test.ts` ("a disk that lists names in another way"),
    `src/rsync/tests/rsync.integration.test.ts` ("keeps only what has such a name itself") and
    `src/engine/tests/names.test.ts`.*
91. rsync saying that it deleted something does not mean that it is gone. On exFAT, macOS answers "no
    such file" when the listed name is to be deleted, and rsync does not report that: half a file of an
    interrupted run was saved as a good one. A count is no proof either: a file too many and two names
    that the disk merged give exactly the right number. So on such a disk `deleteRewritten` removes them
    itself, after another name that can be deleted, before every pass that finds an interrupted one or
    leaves files out. After an interruption that is every file without the date it has at the source: rsync
    sets that when a file is complete, half a file has the start of 1970 (1980 on exFAT) or, from an older
    rsync and on FAT, the date of the last write. Everything with such a name goes when there is still
    something too many. For any other name the count must keep its sign: BELOW what rsync listed is a
    merged name, ABOVE it is something that should not be there, and after an interruption that means
    starting over. In a mirror what it kept counts too (an older version of a file that could not be
    copied, what the source deleted when rsync stopped deleting, and a name that is never deleted there):
    it hid a merged name, and a hard link then got the content of another file. So where a mirror may
    have such entries, the count comes from one more dry run: what it lists, less what it would create,
    and the names that a disk rewrites are left out on both sides. After a read error that dry run keeps
    nothing back (no protected name, no `._` file of macOS) and what it would delete is added.
    Whatever rsync is told to keep in the copy (`P` rules in `args.ts`) has to be left out of the count
    too. The folders of the disk itself were not: with a `.Trashes` at the top of a mirror, `README` was
    missing and the run said that the copy now mirrors the source.
    ✗ `return Math.max(0, listed - absent - entries);`   / ✗ `mergedNames(dir, listed, absent)` in a mirror
    ✓ `const extras = tooMany > 0; if (extras && interrupted ...) { if (swept) return startOver(); sweep = "all"; ... }`
    ✓ `mergedNames(dir, look.entries, look.createdFiles, undefined, (path) => skipOwn(path) || REWRITTEN.test(path))`
    ```hunt
    rg -n "mergedNames\(|extras|surplus|tooMany|interrupted\b|sweep\b|swept|deleteRewritten\(|look\." src/rsync --glob '!**/tests/**'
    expect: >= 39
    witness: src/rsync/rsync.ts
    ```
    *graduated: `src/rsync/tests/names.test.ts` ("only what can be half a file goes, in any folder"),
    `src/rsync/tests/run-transfer.test.ts` ("what an interrupted run left under such a name
    is gone before rsync starts", "a mirror that could not read all of the source still counts the
    names that the disk merged", "one that is left does not hide a name that is missing",
    "a mirror with a folder of the disk at its top") and
    `src/rsync/tests/local-files.test.ts` ("an entry too many counts below zero").*
92. A further name of a file (a hard link) is only linked where the disk keeps all names apart and has
    hard links. rsync links to the PATH of the file it copied. On a disk that ignores case another file
    had that path by then, and `INSTALL.txt` got the text of `readme` - in a backup that named one
    missing file, and not this one. So once names were merged, or a link was refused, every name is
    copied by itself, no later pass links them again, and `verify` compares without `-H` as well: it
    takes over all of `how` from the last pass, never single fields of it.
    ✗ `if (merged > 0) { warn(); }`   / ✗ `buildArgs({ ...spec, fakeSuper }, "verify")`
    ✓ `relink &&= !merges && !uncopied.linksRefused;`   / ✓ `buildArgs({ ...spec, ...how }, "verify")`
    ```hunt
    rg -n "relink|linksRefused|separateLinks|merges\b|\.\.\.how" src/rsync --glob '!**/tests/**'
    expect: >= 25
    witness: src/rsync/rsync.ts
    ```
    *graduated: `src/rsync/tests/run-transfer.test.ts` ("where the disk merged names, every name is
    copied by itself and not linked again", "names stay apart where the disk refused to link them").*
93. A difference that `verify` finds is excused only by a source that CHANGED. A file in use differs on
    every run, and calling that a failure meant that a live machine never had a backup; calling every
    difference "changing" would hide a bad disk. So copy and compare once more. What differs then is a
    failure when content differs at the same size and time, or when size and time are those of the
    first check. Only the rest is saved, as a warning that names it.
    rsync compares whole SECONDS, so the second check waits for the next one: a database written to
    right after the copy looked like a bad disk. What the check may not read is a difference like any
    other - it appeared after the copy, so the second copy names it.
    ✗ `second.length > 0 ? warn(second) : ok()`   / ✗ `first.length > 0 ? fail(first) : ok()`
    ✓ `const wrong = second.filter((entry) => entry.damaged || before.get(entry.name) === entry.stamp);`
    ```hunt
    rg -n "checkCopy\(|verifyFailure\(|\.damaged|\.stamp|parseDifference|unreadableDifferences|NEXT_SECOND_MS" src/rsync src/engine --glob '!**/tests/**'
    expect: >= 25
    witness: src/engine/internal/target-runner.ts
    ```
    *graduated: `src/engine/tests/target-runner.test.ts` ("verify and a source that changes") and
    `src/engine/tests/snapshot-integrity.test.ts` ("a log file that is always written to", "a folder
    that is locked between the copy and the check").*
94. What backupkit adds to the mode of a file in an archive is for its OWNER only. An archive written
    without root and without attributes cannot keep a mode such as 0000 on the side, and nobody could
    read `/etc/shadow` back from it. `u+r` solves that; `+r` or `a+r` would open every private file of
    the source to every user of the backup server.
    ✗ `--chmod=ug-s,D+rwx,F+r`
    ✓ `--chmod=ug-s,Du+rwx,Fu+r`
    ```hunt
    rg -n -e "--chmod=" src/rsync src/engine --glob '!**/tests/**'
    expect: >= 2
    witness: src/rsync/internal/args.ts
    ```
    *graduated: `src/rsync/tests/args.test.ts` ("nobody but the owner gets anything") and
    `src/engine/tests/snapshot-integrity.test.ts` ("the owner can read every file, and nobody else more
    than at the source").*
95. rsync can go round for ever, and `--timeout` does not end it: it prints all the time. On a disk that
    takes `Docs` and `docs` for one, it deletes a name from the one folder that others are to be linked
    to, and then links a name to itself without end - one processor busy, the target locked, no backup
    and no error any more. So every pass that writes gets `stopOn: goesRound`, and is repeated with
    every name by itself. The words that say why can come only once with far more after them, so what
    comes after them is not kept. A new way to go round belongs in `goesRound`.
    ✗ `execFn(rsyncBin, buildArgs(spec, "transfer"), { env, maxCapturedChars })`
    ✓ `execFn(rsyncBin, buildArgs(spec, "transfer"), { env, maxCapturedChars, stopOn: goesRound })`
    ```hunt
    rg -n "stopOn|goesRound" src --glob '!**/tests/**'
    expect: >= 6
    witness: src/rsync/rsync.ts
    ```
    *graduated: `src/rsync/tests/run-transfer.test.ts` ("is stopped when it goes round for ever"),
    `src/exec/tests/abort.test.ts` ("stops a child that says it will never end") and
    `src/rsync/tests/classify.test.ts` ("goesRound").*
96. A pass that deletes loses files where the disk takes two folders for one: rsync removes from `Docs`
    what only `docs` has. The extra passes over a snapshot therefore only add (`adding`) - but only once
    nothing of an interrupted pass is left, because half a file is removed by a pass that deletes.
    That holds for the last pass too: a file damaged in it is left out of the next one, and without
    `--delete` half of it stayed in the snapshot. Whatever adds to `leftOut` for its content resets it.
    ✗ `links = "apart"; return pass();`   / ✗ `adding = true;` while something is `stale`
    ✓ `const clean = params.staging !== undefined && !stale; ... adding = clean; return pass();`
    ```hunt
    rg -n "\badding\b" src/rsync --glob '!**/tests/**'
    expect: >= 11
    witness: src/rsync/rsync.ts
    ```
    *graduated: `src/rsync/tests/run-transfer.test.ts` ("a disk that takes two folders for one").*
97. A command that a message advises names the target it is for. Without a name it means EVERY target:
    the lock of one target said "clear it with `backupkit unlock --force`", and whoever did that also
    deleted the lock of the target that was being backed up at that moment, and two backupkits wrote
    into its archive. `prune --force` accepts planted snapshots everywhere in the same way. The one
    exception is `run --force`: a name next to it also gives up the guard of rule 79, so a text that is
    not about that guard leaves the name out.
    ✗ `clear the lock with \`backupkit unlock --force\``   / ✗ `re-run with --force to delete every snapshot`
    ✓ `clear the lock with \`backupkit unlock ${target} --force\``
    ```hunt
    rg -n 'backupkit (unlock|prune|run)\b.*[`"]|(re-run|again) with .?--force' src --glob '!**/tests/**' --glob '!src/cli/internal/help.ts'
    expect: >= 47
    witness: src/snapshots/internal/lock.ts
    ```
    *graduated: `src/snapshots/tests/store.test.ts` ("the command that a store advises names its
    target").*
98. Code that renames, deletes or changes something in a copy never goes through a symlink, not at the
    end of a path and not half way. A symlink in the copy is the one of the source, and an absolute one
    then points to the live data on this very machine. `readdir(path)`, `lstat("a/link/b")` and
    `rename("a/link/b")` all follow it. The clean-up for exFAT took the name of a symlink that rsync
    had reported, listed "its" content and deleted that from the folder it pointed to. So a path that
    rsync printed goes through `existing`, which wants every parent to be a real folder, and a walk
    goes on only into what `lstat`, or a `dirent` of `withFileTypes`, calls a folder.
    ✗ `todo.push(join(dir, printed)); for (const entry of await readdir(todo.pop()))`
    ✓ `for (const path of await existing(dir, paths)) if ((await lstat(path)).isDirectory()) todo.push(path)`
    ```hunt
    rg -n "readdir\(|rename\(|\brm\(|existing\(" src/rsync src/snapshots/internal/local-store.ts --glob '!**/tests/**'
    expect: >= 28
    witness: src/rsync/internal/local-files.ts
    ```
    *graduated: `src/rsync/tests/names.test.ts` ("never touches what a symlink points to"),
    `src/rsync/tests/local-files.test.ts` ("finds what is there, whatever it is, by its exact bytes").*
99. A name that rsync printed was written by the other machine, which may be in somebody else's hands: a
    source that is pulled, or the server that is pushed to. It is a path in the copy only after
    `relativePath` said so. `unescapeName` makes a real NUL of `\#000`, and the rule file is separated by
    NULs: `x\#000.- /root/.ssh/id_ed25519` was a name and a second rule, "merge that file", and the next
    pass sent the private key over as patterns. `../2026-01-01T000000Z` made the clean-up for HFS+ and exFAT
    delete an older snapshot. So what `classify.ts` returns as a path passed `relativePath`, a name that did
    not is as good as unknown (the run fails, or starts over), and `withRuleFile` and `existing` refuse one
    themselves.
    ✗ `damaged.add(unescapeName(failed[1]));`   / ✗ `rm(join(dir, printed))`
    ✓ `const path = relativePath(unescapeName(failed[1])); if (path === null) { return null; }`
    ```hunt
    rg -n "unescapeName\(|relativePath\(|withRuleFile\(|withExcludeFile\(|below\(" src --glob '!**/tests/**'
    expect: >= 22
    witness: src/rsync/internal/classify.ts
    ```
    *graduated: `src/rsync/tests/classify.test.ts` ("a name that is no path in the copy"),
    `src/rsync/tests/local-files.test.ts` ("never writes a name with a NUL"),
    `src/rsync/tests/names.test.ts` ("nothing outside the folder, whatever path is given") and
    `src/rsync/tests/run-transfer.test.ts` ("a file name that is no path ends the run").*
100. A run report is about one archive, and says nothing about another. Reports were kept by target name
    only, and the default `stateDir` is the same for every config of a user: with a target `web` in two
    configs, the second was never backed up. It said "already backed up in this window", exit 0, and
    `status` showed the snapshot of the first. Where both did run, each tripped the other's guards, or
    disarmed them with its file count. So `persistReport` and `saved` write the archive on every report,
    whoever reads them for a decision names the archive (`reportsOf`), and only what is asked about ONE
    snapshot by name (its caveat) may come from elsewhere. The file name has it too: cron starts two
    configs in the same second, and one report replaced the other.
    The same goes for the MODE. A mirror that became a snapshot target in the same folder was "already backed
    up", and then failed for ever because its archive was EMPTY. So the report has the mode as well
    (`aboutTarget`), and `ofMode` ends the history where the other mode last wrote.
    A report of 2.5.0 names no archive. It is about that of the first run after it, and nothing more.
    One thing does come along: what keeps retention from deleting. An archive only grows after a shrink that nobody has accepted, so
    somebody moved it to a bigger disk and changed `destination`. The first run there knew of no shrink, and deleted every full
    snapshot under "Success". So the file count to compare with, an open shrink and the mark with the `strangers` are read
    by `guardedBy`: those of the place that the snapshots came from (`movedFrom`), until there is a run about this one.
    The NEWEST snapshot that any run knows says which place that is, and a run at this place counts only when it has made that one, or
    has looked at it (`settled`). An archive that was moved away and back had old reports here that knew some old snapshot, and
    what had been found out at the other place was forgotten: a shrink, and snapshots of something else, were deleted under "Success".
    And whatever folder those reports name is not this one, wherever they name it (`folders`, `historyMark`, `historyAccepted`).
    And NO report is proof of what is in a folder NOW. "The last run was a mirror too" switched off the look at what a mirror
    deletes, and a second disk with the name of the first, a disk mounted over the folder of the first run, and another
    server behind the same address were emptied, with "Success". So every run looks, a retry as well (`foreignFolder`), and
    compares with how much the last run left there. The same for snapshots: the first run of a target deletes none that have
    little in common with its source (`historyInsertion` with a `previousCount` of 0).
    ✗ `newestStats(await readTargetReports(stateDir, target.name, log, now), now)`
    ✗ `moved.map((report) => ({ ...report, folders: [MOVED] }))`   / ✗ `(await this.reportsOf(target)).some(knows) ? [] : ...`
    ✓ `newestStats(await this.reportsOf(target), now)` for a mirror, and `newestStats(await this.guardedBy(target), now)` for an archive
    ```hunt
    rg -n "readTargetReports\(|reportsOf\(|guardedBy\(|movedFrom\(|writeTargetReport\(|aboutTarget\(|ofMode\(|\barchive: formatEndpoint|\.archive\b" src/engine --glob '!**/tests/**'
    expect: >= 37
    witness: src/engine/backupkit.ts
    ```
    *graduated: `src/engine/tests/run-history.test.ts` ("a report about another archive", "and the archive is moved to another `destination`"),
    `src/engine/tests/reports.test.ts` ("of another archive") and `src/engine/tests/mirror-runner.test.ts`
    ("is looked at by every run").*
101. What the other machine printed is read with patterns that take time in proportion to its length. The
    source of a pull can be in somebody else's hands, and `exec` keeps 16 MiB of what it says. With two
    parts that can match the same text (`.* with .*:`), the time goes with the square: one line of 240,000
    characters stopped the whole process for 15 seconds - every target, the stop signal and the lock with
    it - and a line of 16 MiB would have for most of a day. So a pattern for a whole line has one `.*`, or
    parts that cannot match each other's text, and one that tries every place in a line gets only its end.
    A pattern that ends in `$` and begins with a sign that can come often is such a one: `\.([^/]+)\.\w{6}$` began again
    at each of 60,000 dots, for 18 seconds. Cut out the part it is about, and begin the pattern with `^`.
    ✗ `/^rsync: \[generator\] failed to hard-link .* with .*: Operation not supported \(\d+\)$/`
    ✓ `/^rsync: \[generator\] failed to hard-link .*: Operation not supported \(\d+\)$/`
    ✓ `/:\s*([A-Za-z][^:()]*?)\s*\(\d+\)\s*$/.exec(line.slice(-200))`
    ```hunt
    rg -n 'needle: /|(test|exec|match|matchAll|replace)\(/|= /|: /\^|^ +/\^' src/rsync/internal src/ssh/classify.ts src/snapshots/internal --glob '!**/tests/**' --glob '*.ts'
    expect: >= 80
    witness: src/rsync/internal/classify.ts
    ```
    *graduated: `src/rsync/tests/classify.test.ts` ("a line without end") for every reader of rsync's output.*
102. Whatever rsync compares and the disk of the copy cannot keep is a full copy in EVERY snapshot. rsync
    links an unchanged file to the snapshot before only when everything it is told to copy is the same: owner,
    group, mode, attributes. An external Mac disk accepts a new owner and forgets it; macOS gives each file
    `com.apple.provenance` itself. Nothing fails. The run says "no new or changed files", the disk guard counts 0
    bytes, and the disk fills with full copies. So a new thing to copy (`--acls`, `--crtimes`) first gets
    an answer to: what does a disk do that does not keep it?
    ✗ `args.push("--xattrs")`
    ✓ `args.push("--xattrs"); if (spec.macReceiver === true) { args.push("--filter=-xsr com.apple.provenance", ...) }`
    ```hunt
    rg -n '"-a"|"-H"|--xattrs|--no-owner|--fake-super"|--chmod|--acls|--crtimes|--atimes|ignoresOwners|macReceiver' src/rsync/internal/args.ts src/rsync/rsync.ts
    expect: >= 14
    witness: src/rsync/internal/args.ts
    ```
    *graduated: `src/engine/tests/engine.integration.test.ts` ("a file that did not change is on the disk once, also with its
    attributes"), `src/rsync/tests/names.test.ts` ("root records owners in attributes for snapshots on a disk that keeps none").*
103. What makes a place "ours" is written down only after every guard has let the run through, and is judged before
    anything can go wrong that hides it. The folder of a mirror is known by its number and its birth time
    (`folderOf`): recorded before the guards, a folder that a run refused, or a disk that is not ours, would be a
    known one at the next run, and be emptied. The first run in an archive is judged before the promote: a reply
    that got lost after it left a snapshot of ours and no word, and the next run deleted the snapshots of the other
    target. And a snapshot that no report of this target names or has counted (`ownAmong`) is not its backup until a
    look has found most of the source in it: the target was never backed up, and `status` said that all was well.
    A folder that is ours can have something else in it since: snapshots made after the last mirror run
    (`snapshotsUnder`) are asked for first, whatever the folder is. And a NAME is no proof of whose a snapshot is: it is a time in
    whole seconds, and two targets that start together make the same ones. With their disks or destinations exchanged,
    each took the archive of the other for its own and deleted it, a snapshot a day, under "Success". A name that is known
    from a run in another folder or archive (`byName`, `isAway`) counts only until a run has looked at this one. A disk
    that gives its folders another number when it is plugged in again (exFAT on Linux, a share) is known by when the folder was made
    alone (`awayFrom`): by the number, the dated dumps of a week were those of somebody else after every mount. An hour more or less
    is the same time: a FAT disk has the local time, which a Mac reads anew with every change to or from summer time.
    And a birth time that is really the time of the last change, as on an old Linux or a share, is none (`folderOf` returns null).
    The two are also the same for every folder on an exFAT disk of a Mac, and there it is when it was made: a time before the newest
    snapshot in it was begun cannot be that of the last change. Taken for none, two such disks in each other's place were emptied.
    A run that failed before the archive was there knows nothing of it: `movedFrom` asks for one that names a snapshot in it. Any run
    counted once, an open shrink was forgotten, and every full snapshot was deleted. And the newest report is not always the one to
    count with (`historyReport`): in a copy of the archive that is older than the last runs there was less than those had counted, also
    with snapshots of something else among them, and those stayed in the place of the real ones.
    ✗ `const folder = await deps.folder(); refuseForeign(...)`   / ✗ `if (newest !== null && inWindow) { return null; }`   / ✗ `if (!ours.includes(newest)) { compare }`
    ✓ `refuseForeign(...); await remember(); await transfer()`   / ✓ `if (ours.includes(newest) && inWindow) { return null; }`   / ✓ `if (!ours.includes(newest) || byName.includes(newest)) { compare }`
    ```hunt
    rg -n "folderOf\(|deps\.folder\(|knownFolders\(|whichFolder\(|snapshotsUnder\(|snapshotsThere\(|oursAmong\(|ownAmong\(|deps\.ours\(|madeBy\(|markOf\(|byName|isAway|awayFrom\(" src/engine --glob '!**/tests/**'
    expect: >= 70
    witness: src/engine/internal/target-runner.ts
    ```
    *graduated: `src/engine/tests/mirror-runner.test.ts` ("is not: $name, and that one is not on record afterwards"),
    `src/engine/tests/target-runner.test.ts` ("the answer to the promote was lost") and `src/engine/tests/run-history.test.ts` ("a copied destination", "two targets whose snapshots have the same names").*
104. `--fake-super` is for the side that WRITES the archive, or reads one back. On the side that reads the live source it
    takes the record of another backup (`user.rsync.%stat`) for the truth: a file that has one was saved with the wrong
    owner and mode, or as a device, or not at all. So a local source gets `-M--fake-super`, a pull `--fake-super`, and
    never both. And what checks a copy compares only what every disk can keep: the content.
    ✗ `args.push("--fake-super")` for a push from a local source
    ✓ `args.push(spec.src.kind === "local" ? "-M--fake-super" : "--fake-super")`
    ```hunt
    rg -n "fake-super|onlyContent" src/rsync src/engine --glob '!**/tests/**'
    expect: >= 20
    witness: src/rsync/internal/args.ts
    ```
    *graduated: `src/rsync/tests/args.test.ts` ("--fake-super is about the copy alone") and `src/engine/tests/snapshot-integrity.test.ts`
    ("the record of another backup on a file at the source").*
105. The scheduler runs for weeks with the config it read, and other processes (`run`, `check`, another machine) go by
    other facts meanwhile. So what DELETES by the config asks first whether the file still says the same of this target
    (`outdated`; a file that has gone, or has another name, does not), and what the next run judges a place by is on record BEFORE the run writes to it, not after: a mirror that
    had got a folder of its own went on emptying the whole disk with the new snapshots on it, and a killed run left
    no word, so its own copy was a stranger's at every later run. And what is known of something else is remembered by
    NAME (`strangers`). By their number the guard went away once somebody had deleted as many of our own, and the
    next run deleted the archive of the other target. What is known of nothing at all (`others`: come since the last run, and
    not the newest, which is the only one that is compared) is in no count and in no plan: it is not ours because it is there.
    ✗ `return { newest: insertion.previousNewest, count: insertion.previousCount }`   / ✗ `await transfer(); await deps.saved(report)`
    ✓ `return { newest, count, strangers, others }`   / ✓ `planPruning(names, contents, rules, now, others)`   / ✓ `if (deletes > 0 && (await deps.outdated())) { refuse }; await begin(); await transfer()`
    ```hunt
    rg -n "outdated\(|begin\(\)|deps\.saved\(|strangers|planPruning\(|leftAlone\(|markFor\(" src/engine --glob '!**/tests/**'
    expect: >= 35
    witness: src/engine/internal/target-runner.ts
    ```
    *graduated: `src/engine/tests/mirror-runner.test.ts` ("nothing is deleted by an old config", "is on record before the copy starts"),
    `src/engine/tests/target-runner.test.ts` ("a scheduler with an old config deletes no old snapshots") and `src/engine/tests/reports.test.ts`
    ("those that are known to be of something else", "those of which nobody knows whose they are").*
106. A remote path on an rsync command line is read by the login shell of the server. rsync itself quotes all of it but
    `* ? [ ]`, on purpose. So `Photos [2020]` was the folder `Photos 2` when the server had one: another folder was saved
    under "Success", `verify` compared it with itself, and a push mirror would have deleted in it. Such an argument is made
    by `rsyncOperand`; `formatEndpoint` is for people to read. The push jail reads a path as it is, and refuses a backslash.
    ✗ `args.push(formatEndpoint(spec.src) + "/")`
    ✓ `args.push(rsyncOperand(spec.src, spec.jail === true) + "/")`
    ```hunt
    rg -n "rsyncOperand\(|formatEndpoint\(" src/rsync src/engine --glob '!**/tests/**'
    expect: >= 12
    witness: src/rsync/internal/args.ts
    ```
    *graduated: `src/rsync/tests/args.test.ts` ("rsyncOperand: the signs that the shell of a server expands").*
107. rsync's "Number of files" counts folders, the source folder among them. A guard that asked `totalFiles <= 1`, or whether
    `totalFiles` had halved, took a source for full while only its folders were left: a mirror deleted its whole copy, and an
    archive aged out to no files at all, every run "Success". Files and folders are kept apart from the stats on (`folders`, `storedFiles`,
    `baselineFolders`, `previousFolders`), and a guard asks `hasNoFiles` or `countFiles`. A report of version 2.5.0 has only the sum,
    and is compared with the sum.
    ✗ `if (estimated.totalFiles <= 1) { refuse(); }`   / ✗ `if (current.totalFiles < previous.totalFiles / 2) { stop(); }`
    ✓ `if (hasNoFiles(estimated)) { refuse(); }`   / ✓ `if (countFiles(current) < countFiles(previous) / 2) { stop(); }`
    ```hunt
    rg -n "totalFiles|hasNoFiles\(|countFiles\(" src/engine --glob '!**/tests/**'
    expect: >= 40
    witness: src/engine/internal/target-runner.ts
    ```
    *graduated: `src/engine/tests/snapshot-integrity.test.ts` ("folders without a file are an EMPTY source") and
    `src/engine/tests/run-history.test.ts` ("what has shrunk is told by the files, not by the folders").*
108. Whatever goes over an unfinished snapshot again can change the finished ones. `--link-dest` puts the unchanged files of the last
    snapshot into the new one as further names, and rsync gives a file that it finds there the mode, the owner and the date of
    the source: in every snapshot that has it. Not only a run that resumes does that, but every pass after the first, such as
    the retry after a dropped link and the second copy of `verify`. So those names are taken out before each of them.
    ✗ `await copyAgain(spec)`   / ✗ `if (resumed) { await unshare(partial); }` and no more than that
    ✓ `if (attempts.length > 0) { await params.staging?.separate?.(); }` in `pass()`, the one place that starts an rsync that writes
    ```hunt
    rg -n "unshare\(|separatePartial\(|staging\?\.separate|separate: |claimPartial\(" src/rsync src/engine src/snapshots --glob '!**/tests/**'
    expect: >= 10
    witness: src/snapshots/internal/local-store.ts
    ```
    *graduated: `src/engine/tests/snapshot-integrity.test.ts` ("what changes at the source between two passes changes nothing in an older
    snapshot") and `src/rsync/tests/run-transfer.test.ts` ("before every pass but the first of the run").*
109. The date of the last backup says two things: how old the newest backup is, and whether this schedule window has one. They differ once somebody
    has begun a new archive with `--force` because the old one was gone: the backup of this window is in the old one, and until the
    new one has its first, the target is due. A question about the window that used the date of the last backup left a new archive that was cut off
    unfinished until the next window, up to a month, while `status` said nothing. So what decides whether to run asks `fulfilledAt` or
    `fulfilledFor`; `lastSuccessAt` and `lastSuccessFor` are for what a person reads, and for what is compared with the snapshots on the disk.
    ✗ `isDue(target.schedule, backoff.lastSuccessFor(target.name), now)`
    ✓ `isDue(target.schedule, backoff.fulfilledFor(target.name), now)`
    ```hunt
    rg -n "isDue\(|isOverdue\(|nextDueAt\(|windowIndex\(|fulfilledAt\(|fulfilledFor\(" src/engine --glob '!**/tests/**'
    expect: >= 25
    witness: src/engine/internal/scheduler.ts
    ```
    *graduated: `src/engine/tests/run-history.test.ts` ("and somebody begins a new one with --force") and `src/engine/tests/scheduler.test.ts`
    ("a backup that somebody made by hand is that of the window, unless it is in an archive that was given up since").*
110. The first pattern of an `--exclude` list that matches decides. What backupkit itself has to leave out (`/lost+found`, `.DS_Store` files of the
    disk, the names it leaves out in a second pass, which are in `excludeFile`) comes in FRONT of the list of the user: behind an exception like `+ *.jpg` or `+ */` it left nothing out, so a
    healthy mirror warned about missing names at every run, and a first backup to HFS+ or exFAT started over for ever.
    ✗ `exclude: [...spec.exclude, ...own]`
    ✓ `exclude: [...own, ...spec.exclude]`
    ```hunt
    rg -n "exclude: \[|excludes?\.(push|unshift|concat)\(|--exclude=|excludeFile" src/rsync src/engine --glob '!**/tests/**'
    expect: >= 9
    witness: src/rsync/rsync.ts
    ```
    *graduated: `src/rsync/tests/run-transfer.test.ts` (the order of the patterns in the look after a mirror).*
111. An `-M` option in a copy on this machine goes through the `execFn` of `localRsync()`. An rsync older than 3.3.0 that was built with
    popt 1.19 (Ubuntu 24.04) frees the names of the source and the destination while it reads that option: it then copies into a folder
    with a random name in the current directory, or with `--delete` empties the current directory, and exits 0. `execForRsync` gives
    such a copy the server form, in which the option is given to the other end as it is. The version decides, as a try can go well by chance.
    ✗ `const { bin } = await this.localRsync(); await execFn(bin, ["-a", "-M--no-super", from, to])` with the `execFn` of the engine
    ✓ `const { bin, execFn } = await this.localRsync();`
    ```hunt
    rg -n "\"-M|execForRsync|asServerCopy|localRsync\(" src --glob '!**/tests/**'
    expect: >= 16
    witness: src/rsync/internal/args.ts
    ```
    *graduated: `src/rsync/tests/rsync.integration.test.ts` and `src/rsync/tests/probe.test.ts` (`execForRsync`).*
112. Two copies that write into one destination at the same time damage it, in a mirror as well: the second `rsync --delete` removes the unfinished files
    of the first. A mirror cannot keep a lock in its destination, which `--delete` empties, so `aloneIn()` takes one in the state directory, by the place
    that it writes to and not by the name of the target. Everything that writes into a destination runs inside one of the two locks.
    ✗ `return runMirrorTarget(target, deps, options)`   / ✗ a lock named after the target
    ✓ `this.aloneIn(target, () => runMirrorTarget(target, deps, options))`
    ```hunt
    rg -n "aloneIn\(|withLock\(|mirrorLocks?\(|keptOut\(|runMirrorTarget\(" src/engine src/snapshots --glob '!**/tests/**'
    expect: >= 12
    witness: src/engine/backupkit.ts
    ```
    *graduated: `src/engine/tests/backupkit.test.ts` ("while another run mirrors to the same place").*

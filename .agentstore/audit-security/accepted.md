# Accepted risks

Risks this project has looked at and decided to carry, each with the compensating control that
makes it tolerable and the `wrong_if:` observation that would reopen it. A rule that cannot be
satisfied belongs here with a reason - never quietly deleted from `rules.md` to make an audit pass.

Reprinted in every `/audit-security` report. Reviewed whenever the code they name moves.

---

## A1. ~~One jail root per `destination`, so push targets sharing an archive host are not isolated~~ - FIXED in 2.0.0

- **Status: no longer accepted - the risk is gone.** Kept as a record of what closed it, not as a
  risk to reprint. Delete this entry once 2.0.0 is the oldest version anyone runs.
- **What it was.** `backupkit check` generated `command="/usr/local/bin/backupkit-remote
  <destination>"` while the store operated at `<destination>/<targetName>`, so two push targets
  sharing a `destination` shared one jail root: a compromised `web1` could `find` (enumerate
  `db1`'s snapshot history) and write a `<snap>.partial` under `db1-data/`, because `db1-data` was
  a legal target-name component.
- **What closed it.** 2.0.0 made `destination` the archive root itself in both modes, so the jail
  root `check` emits IS one target's archive - the fix this entry named
  (`posix.join(destination, name)`), reached by moving the level rather than adding one. Two
  targets may no longer share a destination at all (`checkSnapshotRoots` refuses it), and the
  target-name-charset arm of `check_component` is deleted with the level it served, so no path a
  jailed key may name can carry a foreign target's name. Cross-tenant *enumerate and inject* is
  therefore gone along with the shared root.
- **The migration cost this entry was deferring** - a changed `authorized_keys` line on every
  archive server - was paid deliberately: it is the breaking half of a major version, documented in
  the README and `configuration#upgrading-a-1x-config`, and it fails loudly (an old jail plus a 2.x
  client rejects every push with a bare `rejected`, which `backupkit jail status` and the per-command
  drift warning both name).
- **wrong_if:** a future change re-introduces a shared jail root - a `<target>` level under
  `destination`, or a `jailCommandPrefix` built from anything but the target's own destination.
  `src/snapshots/tests/jail-grammar.test.ts` ("rejects the target name %j as a path component") is
  the guard that turns red first.

## A1b. `"jail": false` opts a push target out of every jail-side control at once

- **Rule in play:** invariant 10 (the jail is the default; opting out is explicit).
- **What is accepted.** A push target may set `"jail": false` for an account whose risk the operator
  accepts, or a restricted appliance (a storage-box style host) where a forced command cannot be
  installed. The key then has whatever authority the account has.
- **Why this entry exists.** Everything invariants 23, 29, 30 and 31 buy is enforced *by the forced
  command*. On an opted-out target none of it applies: the destination pinning, the rename-pair rule,
  the option allowlist and the narrowed delete are all absent, so a compromised source can delete the
  entire archive with one `rm -rf`. The audit's jail hardening therefore raises the floor for jailed
  targets and does nothing for unjailed ones - that asymmetry is the point of the flag, and it should
  stay explicit in config rather than becoming a default anyone can drift into.
- **Compensating controls.** The opt-out is explicit per target and never implicit; `backupkit check`
  notes each `"jail": false` target rather than silently omitting it; the client-side guards
  (newest-snapshot floor, two-phase delete, planted-snapshot guard, path normal form) still apply
  because they live in the client, though a *compromised* client simply skips them.
- **wrong_if:** `"jail": false` ever becomes the default, or is reachable by omission rather than by
  an explicit value; or `check` stops distinguishing jailed from unjailed targets in its output.

## A2. A jailed push key can retire completed snapshots the same way the honest client does

- **Rule in play:** invariants 7 and 23 (the client-side newest-snapshot floor binds only code that
  goes through the store).
- **What is accepted.** In push mode the pushing host runs retention, so the jail must permit the
  two-phase delete (`mv <snap> <snap>.deleting`, then `rm -rf` that leaf). The archive server holds
  no retention policy of its own and therefore cannot tell "prune the oldest, per policy" from
  "delete this one specific snapshot". A compromised push client can retire completed snapshots one
  at a time, exactly as the legitimate client does.
- **Why it is not fixed.** Closing it means moving retention to the archive server - a different
  product shape, not a patch. It is the structural reason **pull is the recommended direction**, and
  it is the honest limit of what a forced command can enforce.
- **Compensating controls.** The blast radius is bounded to one snapshot per command pair rather
  than a whole history (invariants 29, 30). The newest-snapshot floor is CLIENT code and binds only
  the honest client: the jail lets a stolen key delete the last snapshot too. `backupkit prune` is
  the only bulk path and it is operator-invoked. Pull removes the authority entirely.
- **wrong_if:** the README or the security-model page ever claims a compromised push client cannot
  remove a completed snapshot. The docs must describe the bounded property, not an absolute one.

## A3. The jail's `is_snap` accepts calendar-impossible snapshot names

- **Rule in play:** invariant 21 (the jail re-implements the snapshot-name codec in POSIX shell).
- **What is accepted.** `is_snap` is a POSIX glob, so it accepts `9999-99-99T999999Z` while
  `parseSnapshotName` (regex plus a `formatSnapshotName` round-trip) rejects it. The jail grammar is
  therefore strictly wider than the client codec in the calendar dimension.
- **Why it is not fixed.** A POSIX `case` glob cannot express calendar validity, and hand-rolling
  date arithmetic in the forced command would add a parser to the most security-critical file in the
  project to buy a property that no longer has a consumer.
- **Compensating controls.** The names this widens are ones the client can never create, and with
  invariant 30 in place they are no longer usable as a rename-gadget destination: a `.deleting` leaf
  is only reachable from a snapshot-shaped source in the same directory. Invariant 21's parity test
  pins the other, dangerous direction - the jail must never be NARROWER than the codec.
- **wrong_if:** a verb is added whose policy keys on a snapshot name being *real* (rather than
  merely snapshot-shaped), or the client starts trusting a name the jail accepted.

## A4. The disk-guard estimate and the transfer it authorises are separate spawns

- **Rule in play:** invariant 34 (remote-supplied numbers feeding a safety decision).
- **What is accepted.** The pre-transfer `--dry-run` estimate and the real transfer are two rsync
  invocations, both driven by the peer. A source can present a small tree to the estimate and a
  large one to the transfer, so the free-space reservation can be under-computed.
- **Why it is not fixed.** Eliminating it needs a byte budget enforced *during* the transfer, which
  rsync does not offer.
- **Compensating controls.** The guard can only ever *skip* a run, never delete; the estimate is
  parsed last-match with a safe-integer bound (invariant 34); the margin is `delta * 1.2 + 256 MiB`
  plus inode headroom; and the failure mode is a full filesystem, which is loud, not silent data
  loss.
- **wrong_if:** the estimate is ever used for anything other than a skip decision - in particular,
  to size a deletion or to choose what to prune.

## A5. Archive content is stored verbatim and never screened

- **What is accepted.** A backup archive holds whatever the source presented, byte for byte. There
  is no malware scanning on ingest or on `restore`, and `restore` deliberately writes outside every
  archive root - i.e. outside the `nosuid`/`nodev` mount the docs prescribe for the archive.
- **Why it is not fixed.** Screening backup content is the wrong product boundary: a scanner that
  silently declines to store a file makes the backup incomplete, which is a worse failure than
  storing a hostile file.
- **Compensating controls.** setuid/setgid stripping and device/special-file refusal on **both**
  crossings, ingest and restore (invariant 12); `restore` never overwrites and never deletes; the
  documented `nosuid`/`nodev` archive mount.
- **wrong_if:** `restore` gains a path that executes, serves, or auto-imports restored content, or
  the docs stop telling operators that a restored tree is untrusted until scanned.

## A6. A promoted snapshot is as good as one rsync pass, not as a verified one

- **Rule in play:** invariants 7 and 46 (what may carry a complete snapshot name).
- **What is accepted.** Five narrow gaps between "rsync finished cleanly" and "every byte is right":
  1. rsync decides a file is unchanged on size + mtime. A half-copied leftover of an interrupted run
     would pass for the finished file only if it had the full size AND its mtime fell in the same
     second as the source's.
  2. Resuming a `.partial` that already holds hard links into older snapshots can change the MODE or
     OWNER of a file those snapshots share. Never its content: rsync replaces files, it does not
     write into them. The second copy of `rsync.verify` goes by content, and can change the DATE like that.
     That is for an archive on a server only: in a local one the shared files are taken out before every pass (`unshare`).
  3. A `kill -9` of backupkit can orphan its rsync, which keeps writing while the next run resumes.
  4. Nothing is fsynced before the rename, so a power cut on the archive host can lose the newest
     snapshot's data after it got its name.
  5. When ONE name of a hard-linked group is replaced in the source while rsync is copying the group,
     `rsync -H` can store the new content under the group's other names as well. If the size is the
     same too, later runs see nothing to correct.
     In a mirror it also leaves two names as one file when the source has made them two of the same size and time
     with another mode or owner, and in a first backup that was interrupted between the two. The next snapshot has them right.
     Not when nothing but that tells them apart (`cp -p` in the source): `--link-dest` links both to the one file of the
     snapshot before, so a change that somebody makes in one of them after a restore is in the other as well.
- **Why it is not fixed.** 1 and 2 disappear by never resuming, and on the flaky link this package is
  used on, 73 of 93 completed full snapshots needed a resume or a retry: without it there would have
  been no backup at all. 5 is how rsync's `-H` works, and without `-H` hard links are stored as
  separate files, many times the space for some sources. 3 and 4 need a process supervisor and a
  server-side command the deployed jails reject.
- **Compensating controls.** `rsync.verify: true` compares every file by checksum before the
  promote and catches 1, 3 and 5; an exit 23 on a resumed directory removes what it cannot vouch for;
  the orphan dies with its ssh connection or its `--timeout`; older snapshots stay intact in every one of these cases.
- **wrong_if:** a transfer ever runs with `--inplace` or `--append` (then a resume WOULD write into
  older snapshots' content), or a file is found in a promoted snapshot that differs from its source
  at the time of the run.

## A7. A push jail on a server that cannot lock has no protection against its own second session

- **Rule in play:** invariant 62 (one writer per archive).
- **What is accepted.** `run_locked` needs `flock` or `lockf`, and a filesystem that supports it.
  Where one of them is missing the transfer runs without the lock, so a stolen push key can use two
  sessions to follow a symlink out of the jail root, with the rights of the account it logs in as.
- **Why it is not fixed.** The alternative is to refuse the backup. util-linux and busybox both ship
  `flock`, FreeBSD and current macOS ship `lockf`, so this is about old macOS servers and some
  network mounts, and a server that silently stops accepting backups after `jail install` is the
  worse failure for its owner. The attacker cannot bring the situation about: the probe depends on
  the server alone.
- **Compensating controls.** The destination is a directory in every case (the trailing slash) and no
  operand reaches into a partial, which leaves only the race inside one running transfer. A push
  account that is not root bounds what that race can reach. The docs say it.
- **wrong_if:** the probe can fail for a reason the client controls, or the docs claim the protection
  without naming the condition.

## A8. A backupkit 2.5.0 or older that still runs can take a push lock from a newer one

- **Rule in play:** invariants 63 and 66 (a lock is won, an older version can still be running).
- **What is accepted.** 2.5.0 judges a remote lock by ONE marker, the first that the listing shows. So
  it calls a live lock stale when that is the acquisition of a run longer than 24 hours (it does not
  know the hourly refresh), or the year-9xxx claim a newer version leaves in a lock it took over
  without a marker. It then deletes the lock.
- **Why it is not fixed.** The judging is done by the old code. A jail accepts nothing but names that
  look like a time, so there is no marker that 2.5.0 would read as "do not touch".
- **Compensating controls.** Everything a 2.5.0 on the same host reads (`pidStartTime`) kept its form,
  so it does refuse a live lock in every ordinary case. README and `daemon-setup` say to restart
  whatever is still running right after an upgrade, and `service install` names the command.
- **wrong_if:** the docs stop saying so, or a version newer than 2.5.0 judges a lock by one marker.

## A9. A clock that jumps forward right after an unconfirmed release

- **Rule in play:** invariant 77 (a command without an answer is not over).
- **What is accepted.** The release of a remote lock got no answer, and within about 100 s this host's
  clock jumps more than 5 minutes ahead. The host then retakes its lock too early, and the old delete
  can still remove the new one.
- **Why it is not fixed.** Only time that does not follow the clock would help, and that does not
  outlive the process that remembers it.
- **Compensating controls.** It takes a lost answer, a late delete and a jump within the same two
  minutes. A clock that is set back starts the wait over.
- **wrong_if:** `LATE_COMMAND_MS` becomes shorter, or the wait is no longer kept on disk.

## A10. Two hosts, or two runs of one process, that take a push lock within one second

- **Rule in play:** invariant 85 (a lock is ours only when every time in it is one we know).
- **What is accepted.** A marker counts whole seconds and carries no identity, so such two holds look
  the same to `LockJournal`. For two hosts that second is the one of their own clocks: with one clock
  nine minutes behind, two holds nine minutes apart can carry the same marker as well.
- **Why it is not fixed.** A jail accepts only names that look like a time.
- **Compensating controls.** `mkdir` lets one of them win, so it takes a lost answer or a crash as well.
  Two processes of one host are told apart by their pid.
- **wrong_if:** a marker can carry more than a time.

## A11. A clock that is more than 24 hours ahead calls the live lock of another host stale

- **Rule in play:** invariants 26 and 45 (a TTL judges a holder nobody can ask).
- **What is accepted.** Such a machine takes over the lock of a backup that is running elsewhere.
- **Why it is not fixed.** Old snapshots are normal, so the archive cannot show that a clock is ahead,
  and the jail has no command that tells the server's time.
- **Compensating controls.** A clock that is behind is caught (`clockIsBehind`). A holder on the same
  host is asked by pid, not by age. Two machines that back up to one archive are not the normal case.
- **wrong_if:** the jail gets a way to tell the time.

## A12. Two names outside ASCII that a Mac disk takes for one, in a mirror next to one that was kept

- **Rule in play:** invariant 90 (a disk that lists another name than it was given).
- **What is accepted.** On HFS+, exFAT and FAT a mirror never deletes a name outside ASCII. When the
  source has both `Été` and `été`, one file covers the other, and one such name that the source no longer
  has makes up for it in the count: nobody is told. If one of the two is a hard link as well, its other
  names can have the wrong content until the next run. The same goes for the snapshot of a first backup
  that was interrupted, when the source deleted such a file, already copied in full, before it was resumed:
  that file is in the snapshot too. Half a file never is.
- **Why it is not fixed.** It takes a full list of the names in the source, on every run.
- **Compensating controls.** No other snapshot is affected, and `rsync.verify` finds both. The docs name the
  disk formats, and advise APFS for a mirror.
- **wrong_if:** a mirror gets a list of the names in its source for another reason.

## A13. A snapshot with `rsync.xattrs` of a symlink `BUILD` next to a folder `build`, on a disk that ignores case

- **Rule in play:** invariant 96 (a disk that takes two names for one).
- **What is accepted.** Every run fails, with rsync's own error, until one of the two gets another name.
- **Why it is not fixed.** Nothing wrong is saved, and nothing is lost: the earlier snapshots stay.
- **wrong_if:** the run ends in anything but a failure.

## A14. The disk guard does not see files that are stored again for their attributes only

- **Rule in play:** invariant 102 (what never matches is a full copy each time).
- **What is accepted.** After a `chmod -R` of the source every file gets a copy of its own, and rsync's
  estimate of that is 0 bytes. The disk can go below `minFree` once, or get full: then the run fails, and
  says so.
- **Why it is not fixed.** rsync has no count of it. It takes a line of output for every file, on every run.
- **Compensating controls.** Documented. The next run counts the space that is really free.
- **wrong_if:** a disk that is full makes a run save an incomplete snapshot.

## A15. Whose snapshots these are, where nothing but the newest one can tell

- **Rule in play:** invariants 100 and 103 (what a run report is about, and what makes a place "ours").
- **What is accepted.**
  1. A target that gets another NAME has no run on record. When there are snapshots of another target in its archive, and
     somebody has ignored the warning about them until then, the first run under the new name looks at the newest snapshot
     only, finds its own files in it, and takes all of them for its own.
  2. The top folder of a whole exFAT or FAT disk on a Mac has no number that says which disk it is. When two targets have such a disk
     each, the disks are exchanged, and the names of the snapshots are the same to the second, each takes the other's for its own.
     So does a disk that gives its folders other numbers at every mount and does not say when they were made: some network
     shares, and an old FAT driver.
- **Why it is not fixed.** A state directory knows a target by its name. A mark in the archive itself would tell, and would be the
  first thing in there that is no snapshot: a mirror of an archive, a jail and every older version would have to know of it.
- **Compensating controls.** The first case needs a warning on every run that was left as it is, the second an exchange of
  disks. A folder on such a disk (`/Volumes/Disk/backups`) does have one: on a Mac when it was made, from the first run on that finds a
  snapshot in it that is an hour younger than the folder.
- **wrong_if:** a snapshot of another target is deleted that no warning was about, on a disk whose folders have a number.

## A16. A file with an accent in its name that changes during a backup of several sessions, on HFS+ or exFAT

- **What is accepted.** A Mac lists such a name in another way than it was given, so rsync cannot delete half a file of it, and
  backupkit takes every one that is newer than the unfinished snapshot for such a half. One that changed at the source
  after the first session is sent again in every session.
- **Why it is not fixed.** The date of half a file and that of a whole one of that time look the same, and half a file that is saved as a good one is
  worse than one that is sent twice.
- **wrong_if:** a file that did not change since the first session is sent again.

## A17. A snapshot target whose source hands over far fewer files goes on deleting old snapshots

- **Rule in play:** invariant 27. Until 2.6.3 a snapshot with under half the files of the one before it stopped retention until a
  person ran `prune --force`.
- **What is accepted.** A folder that is missing at the source, or a compromised source that hands over a nearly empty tree, makes small
  snapshots without a warning, and retention deletes the full ones one by one by the rules of the target.
- **Why.** Daan's decision of 2026-12-27. The count cannot tell that from a longer `exclude`, which is what it was in practice:
  adding `node_modules` and `.next` gave a warning on every run and in `status`, and an archive that only grew.
- **Compensating controls.** A source without any file is refused, `--force` or not; a snapshot with less than half of what the source
  lists, or without a count, deletes nothing; the newest snapshot is never deleted; a mirror, which has no older copy, still refuses.
  How long there is to notice is the retention: `keepWeekly` and `keepMonthly` reach back months. `docs/content/retention/en.mdx`,
  `security-model/en.mdx` and `README.md` say so.
- **wrong_if:** somebody loses the last full snapshot to a source that shrank unnoticed, or a source without files is saved over one that had some.

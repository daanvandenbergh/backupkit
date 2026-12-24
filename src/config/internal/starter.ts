/**
 * The fully commented starter config `backupkit init` writes - and the
 * canonical schema example. A unit test feeds this text through parseJsonc +
 * the validator, so the shipped example can never drift from the schema.
 * Every field comment is that field's docstring from `config/types.ts`.
 */

/** The starter config.jsonc text, written verbatim by `backupkit init`. */
export const STARTER_CONFIG: string = `// backupkit - /etc/backupkit/config.jsonc
// Comments (// and /* */) and trailing commas are allowed; otherwise strict JSON.
// Reference: https://daanvandenbergh.github.io/backupkit/configuration
{
    // A label for this config. Nothing shows it yet.
    "name": "backupkit",

    // Machines this host talks to, keyed by a short name targets refer to.
    "remotes": {
        "example": {
            // Hostname or IP. IPv6 literals are fine.
            "host": "10.0.0.11",
            // SSH user on the remote. For pull targets a read-only user is enough.
            "user": "backup-reader",
            // "port": 22,
            // Absolute path to the SSH private key (mode 0600).
            "identityFile": "/etc/backupkit/keys/example_ed25519",
            // Only for encrypted keys, and only when you run the scheduler
            // yourself with \`backupkit start\` - the SERVICE refuses every
            // passphrase-protected key, having no terminal to unlock one on.
            // "file:/abs/path" = a 0600 file holding the passphrase; "prompt" =
            // you type it. NEVER the passphrase itself.
            // "passphrase": "file:/etc/backupkit/keys/example.pass",
        },
        // Alternatively: a Host alias from your ~/.ssh/config or /etc/ssh/ssh_config.
        // ssh resolves the hostname, user, key, and port itself; backupkit manages
        // nothing but its safety options. "alias" takes no siblings except
        // "restrictedShell": true, for an appliance account whose shell parses no
        // quoting (a Hetzner Storage Box) - commands then go as bare words, which
        // the push jail's quoted grammar rejects, so such a remote's push targets
        // need "jail": false as well.
        // "myserver": { "alias": "myserver" },
    },

    // What to back up. The key is the target name - the CLI and log identifier.
    // It is no part of any path: where a target writes is its "destination"
    // alone, so give every target a destination directory of its own.
    "targets": {
        "example-var-www": {
            // Required on every target, no default.
            // "snapshot": versioned archive at <destination>/<timestamp>/,
            //   hardlinked against the previous snapshot, pruned by retention.
            // "mirror": <destination> IS the tree - one in-place copy of the
            //   source, no history, no retention. Anything in the destination
            //   that the source does not have is DELETED.
            "mode": "snapshot",
            // "pull": this machine fetches from the remote (recommended).
            // "push": this machine sends to the remote. Recommended: jail the key
            // with the forced command \`backupkit check\` prints; or set
            // "jail": false to push to a plain account (accepted risk).
            "direction": "pull",
            // A key of "remotes" above.
            "remote": "example",
            // Directory to back up. pull: path ON the remote. push: local path.
            "source": "/var/www",
            // This target's own directory, shared with no other target.
            // pull: local path. push: path ON the remote.
            // snapshot mode writes <destination>/<timestamp>/;
            // mirror mode writes <destination> itself.
            "destination": "/srv/backups/example-var-www",
            // rsync exclude patterns. A pattern with no "/" matches by name at
            // any depth. Note these are DESTRUCTIVE on the destination side:
            // adding one deletes what it matches from the destination on the
            // next run (--delete-excluded), it does not just stop sending it.
            "exclude": ["cache/", "*.tmp"],
            // How often: "interval" is "minute" | "hour" | "day" | "week" | "month";
            // "intervalCount" = every N intervals (default 1). Optional anchors:
            // "at" "HH:MM" UTC (day/week/month), "on" "mon".."sun" (week),
            // "dayOfMonth" 1-28 (month). Default { "interval": "day" }.
            "schedule": { "interval": "day", "at": "03:00" },
            // Per-target override of the default retention below.
            // false = never prune this target.
            // "retention": { "keepLast": 24, "keepDaily": 30 },
            // Transfer retry attempts per run (transient failures only, 1-10).
            // "retry": { "attempts": 5 },
            // Keep this much free on the archive filesystem: "5%" or "10G".
            // false disables the free-space guard. Default "5%".
            // "minFree": "5%",
            // Tuning knobs, all optional: compress, bwlimit ("10M"), ioTimeoutSec,
            // xattrs, preserveOwnership, preserveDevices, remoteRsyncBin, verify.
            // "rsync": { "bwlimit": "10M" },
            // false = configured but never scheduled.
            // "enabled": true,
        },

        // A mirror target: keep one directory an exact in-place copy of another
        // (two clones of the same tree, not an archive). No snapshots, no
        // history, no "retention" or "minFree" keys - and anything the source
        // no longer has is deleted from the destination on the next run.
        // A push mirror must also write "jail": false: the forced command pins
        // every transfer to <destination>/<snapshot>.partial, which is what
        // keeps its permitted --delete confined, and a mirror writes the
        // destination itself. Mirror the other way ("direction": "pull")
        // to keep the archive host in control of the transfer.
        // "persistance": {
        //     "mode": "mirror",
        //     "direction": "push",
        //     "remote": "myserver",
        //     "source": "/home/me/persistance",
        //     "destination": "/srv/persistance",
        //     "jail": false,
        //     "schedule": { "interval": "hour" },
        // },
    },

    // Default retention for targets that define none. A snapshot survives if ANY
    // rule claims it. Omit the whole object to keep everything forever.
    "retention": {
        "keepLast": 7,      // the 7 newest, unconditionally
        "keepDaily": 14,    // newest snapshot of each day, 14 days
        "keepWeekly": 8,    // newest per ISO week, 8 weeks
        "keepMonthly": 12,  // newest per month, 12 months
    },

    // Run reports live here. Default (root): /var/lib/backupkit on Linux,
    // /var/db/backupkit on macOS; else ~/.local/state/backupkit.
    // "stateDir": "/var/lib/backupkit",

    // "error" | "warn" | "info" | "debug"; optional "file" for a log path.
    // Paths on THIS machine may start with "~" (expanded against the home of
    // whoever runs backupkit); paths on the remote must be written out.
    "logging": { "level": "info" },
}
`;

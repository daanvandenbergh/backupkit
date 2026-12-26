/**
 * The single rsync argv builder: `buildArgs(spec, mode)` produces the exact,
 * fixed-order argument vector from spec section 3 for all three modes
 * ("transfer", "estimate", "verify"). Pure - no fs, no process state; every
 * environment-dependent fact (fake-super, ssh tokens, link-dest base) arrives
 * as data on the TransferSpec.
 */

import { TransferError } from "../../shared/errors.js";
import { formatEndpoint } from "../../shared/format.js";
import { parseSnapshotName } from "../../shared/snapshot-name.js";
import type { Endpoint } from "../../shared/types.js";

/**
 * Rsync tuning consumed by the argv builder. Structurally satisfied by
 * config's `ResolvedRsyncOptions` (which adds `verify`, irrelevant here - the
 * mode parameter carries that decision); declared locally because the module
 * graph is `rsync -> ssh, exec, shared` and never `rsync -> config`.
 */
export interface TransferOptions {
    /** -z compression. */
    compress: boolean;
    /** Validated --bwlimit token passed verbatim, or null for unlimited. */
    bwlimit: string | null;
    /** rsync --timeout seconds; not used for a verify pass (see `buildArgs`). */
    ioTimeoutSec: number;
    /** --xattrs. */
    xattrs: boolean;
    /** Receive owner/group; false adds --no-owner --no-group. */
    preserveOwnership: boolean;
    /** Allow device/special files; false adds --no-devices --no-specials. */
    preserveDevices: boolean;
    /**
     * Absolute remote rsync binary path (`--rsync-path`), or null for the
     * remote default. Honored only for a pull (remote source); on a push the
     * jail's forced command fixes the server binary and this is not emitted
     * (see `buildArgs`).
     */
    remoteRsyncBin: string | null;
}

/** Everything one rsync invocation needs, resolved and validated upstream. */
export interface TransferSpec {
    /** Transfer source endpoint (formatted with exactly one trailing slash - contents are synced). */
    src: Endpoint;
    /** Transfer destination endpoint - the `<destination>/<snap>.partial` directory (the destination itself for a mirror). */
    dst: Endpoint;
    /** Resolved rsync tuning. */
    options: TransferOptions;
    /** Exclude patterns; each becomes one `--exclude=<p>` argv element, verbatim. */
    exclude: string[];
    /**
     * A local file with rsync filter rules, NUL-separated, that win over
     * `exclude` (see `withExcludeFile`). For the paths one run leaves out:
     * thousands of unreadable files do not fit on a command line. rsync reads
     * it on this side only; a remote rsync never sees the option.
     */
    excludeFile?: string;
    /**
     * Prebuilt ssh token array from ssh/'s `sshArgs` (explicit or alias form -
     * this module is kind-blind). Joined with spaces into one `-e` value
     * whenever either endpoint is remote; every token is pre-validated
     * whitespace/quote-free upstream.
     */
    sshTokens: string[];
    /**
     * Complete previous snapshot name for `--link-dest=../<base>`, or null for
     * the first snapshot. Must match the snapshot-name codec (defense in depth
     * against a hostile store listing).
     */
    linkDestBase: string | null;
    /**
     * Copy every name of a file with several (hard links) as a file of its own.
     * Only for a repeated pass, see `links` in `runTransfer`.
     */
    separateLinks?: boolean;
    /** Send changed files in full, not as what differs from the copy. Only for a repeated pass, see `merges` in `runTransfer`. */
    wholeFiles?: boolean;
    /** Delete nothing. Only for a last pass over a staging directory that has nothing to delete, see `adding` in `runTransfer`. */
    adding?: boolean;
    /**
     * True when the receiving side runs as non-root (spec: `process.getuid() !== 0`
     * on the receiver), or its disk ignores owners: adds --fake-super. "refused" once its disk turned out to
     * have no attributes to record owners and modes in: the modes the files get
     * are then the only ones there are.
     */
    fakeSuper: boolean | "refused";
    /**
     * True when the copy is a mirror that has to stay open to its owner, who is not root as far as is known here: every folder
     * and file gets the owner's right to look into it. In one with a folder of mode 0000 (Docker has them) the look before a run
     * saw nothing to delete, so the run stopped at its limit, and no check and no later deletion came through.
     */
    ownerReads?: boolean;
    /** True when the key of the server runs the push jail, which reads a path as it is; see `rsyncOperand`. */
    jail?: boolean;
    /** True when the disk of the copy, here, takes every new owner or group and keeps none; see `ignoresOwners`. */
    ignoresOwners?: boolean;
    /** True when the machine with the copy, this one or the far end, is a Mac. */
    macReceiver?: boolean;
    /** True when the disk of the copy, here, may list names in another way than it was given them; see `KEEP_REWRITTEN`. */
    rewritesNames?: boolean;
    /** True when macOS keeps attributes in `._name` files on the disk of the copy, here; see `hasSidecar`. */
    sidecars?: boolean;
    /**
     * Set when the destination is a MIRROR: a live tree with nothing to fall
     * back on, instead of the `.partial` of a snapshot.
     */
    mirror?: {
        /** The most entries the transfer may delete from it; see `deletionLimit` in the engine. */
        maxDelete: number;
    };
    /**
     * Delete what the source no longer has even when part of the source could
     * not be read (`--ignore-errors`). rsync then sees an unreadable folder as
     * an empty one, so this is only for a repeated pass over a staging
     * directory; see `leftovers` in `runTransfer`.
     */
    ignoreErrors?: boolean;
    /**
     * Compare files by content instead of size and time (`--checksum`), in a
     * transfer. For the second copy of `rsync.verify`: a file that differs at
     * the same size and time was never replaced, and failed every later run.
     */
    checksum?: boolean;
}

/**
 * The options that compare no owners, modes and attributes, for a checksum pass: it is about content. A disk that keeps none of them
 * differs in every file, and with 200,000 lines about that every run failed on more output than is read.
 */
export function onlyContent(xattrs: boolean): string[] {
    return ["--no-perms", "--no-owner", "--no-group", ...(xattrs ? ["--no-xattrs"] : [])];
}

/** Argv flavor: "estimate" = transfer + --dry-run; "verify" = transfer + --dry-run --checksum and a line for every difference. */
export type BuildMode = "transfer" | "estimate" | "verify";

/** The names that `KEEP_REWRITTEN` is about, as rsync patterns: on such a disk nobody can tell whether the source has one of them. */
export const REWRITTEN_PATTERNS: readonly string[] = ["*[! -~]*", "*%[89A-F][0-9A-F]*"];

/** The same for a path. */
export const REWRITTEN = /[^ -~]|%[89A-F][0-9A-F]/;

/**
 * What rsync keeps on a disk that lists names in another way than it was
 * given them: HFS+, and exFAT and FAT on a Mac, list `é` as an `e` with an
 * accent. rsync finds a file under both, so an unchanged one stays. But when it
 * looks for files to delete, the source seems not to have any of these names.
 * It deleted them all and copied them again on each run: a link that dropped in
 * between left a mirror without them, and one that could not be read that day
 * was gone for good. And a first backup that was interrupted began again with
 * everything in such a folder, each time.
 *
 * So there a name outside ASCII is never deleted by itself, also when the
 * source no longer has it. `p`: with the folder it is in, it is. In a mirror it
 * stays; in a snapshot `deleteRewritten` takes away what may be half a file, and
 * `runTransfer` notices one too many.
 * rsync's own unfinished files, `.name.AbC123`, still have to go. Hidden files
 * such as `.é.config` and `.é.202412` look like one of those, so six lower-case
 * letters and six digits are left alone.
 * HFS+ lists what is not valid UTF-8 as `%E9`, and has the same trouble with it.
 *
 * Not `--iconv`: Apple's converter silently turns an emoji into another sign,
 * and two signs of which nobody would think into `/` and `..`.
 */
const KEEP_REWRITTEN: readonly string[] = REWRITTEN_PATTERNS.flatMap((name) => [
    `P,p ${name}.${"[a-z]".repeat(6)}`,
    `P,p ${name}.${"[0-9]".repeat(6)}`,
    `R .${name}.${"[0-9A-Za-z]".repeat(6)}`,
    `P,p ${name}`,
]);

/**
 * What a MIRROR keeps at its top: folders that belong to the disk itself, when
 * the copy is a whole one. Nobody may delete most of them, and saying so made a
 * warning of every run. The source's own are copied like anything else.
 */
export const DISK_FOLDERS: readonly string[] = [
    ".Spotlight-V100",
    ".Trashes",
    ".fseventsd",
    ".TemporaryItems",
    ".DocumentRevisions-V100",
    "lost+found",
];

/**
 * What a MIRROR keeps where macOS stores attributes in `._name` files: rsync
 * saw those as extra ones too, and every run reported them as deleted.
 */
const KEEP_SIDECARS = "P,p ._*";

/**
 * An endpoint as rsync takes it on its command line. The login shell of the server reads a remote path, and rsync
 * quotes everything in it for that but `* ? [ ]`: `Photos [2020]` was the folder `Photos 2` when there was one, and in
 * zsh, the shell of every Mac, an error. Not for the push jail and a restricted account, where no shell reads it.
 */
export function rsyncOperand(endpoint: Endpoint, jail: boolean): string {
    if (endpoint.kind === "local" || jail || endpoint.remote.restrictedShell) {
        return formatEndpoint(endpoint);
    }
    return formatEndpoint({ ...endpoint, path: endpoint.path.replace(/[*?[\]]/g, "\\$&") });
}

/** Ensure a formatted endpoint ends with exactly one "/" (rsync contents-of semantics). */
function withTrailingSlash(formatted: string): string {
    return formatted.endsWith("/") ? formatted : formatted + "/";
}

/**
 * Strip one trailing "/" from a formatted destination, except when removing it
 * would change meaning ("/" itself, or a remote home-dir form ending in ":").
 */
function withoutTrailingSlash(formatted: string): string {
    if (formatted.length > 1 && formatted.endsWith("/") && !formatted.endsWith(":/")) {
        return formatted.slice(0, -1);
    }
    return formatted;
}

/** What takes the place of ssh in `asServerCopy`: a shell that drops the name of the host and becomes the command behind it. */
const NO_SSH = `/bin/sh -c 'shift; exec "$@"' sh`;

/**
 * The argv of a copy from one folder of this machine to another, both absolute and last in `args`, as if the second one were
 * on a server: `bin` is started once more for it, by `NO_SSH`.
 *
 * For an rsync before 3.3.0, when there is a `-M` in `args`. In a local copy it reads those options after its own, and that of
 * Ubuntu 24.04 (popt 1.19) has thrown away the two paths by then. It copied to a folder with a random name in its current
 * directory or, with `--delete`, made that one like the source, whatever was in it - and exited 0.
 *
 * The rsync at that end reads the second path as a pattern: a restore to `restored [1]` went into `restored 1`, over the files that
 * were in there. When it is one, give `isInside` and start this in that folder, which it then calls `.`; with a pattern that
 * matches nothing it makes a folder with the backslashes in its name. That is no matter in a dry run to a folder that is not there. It takes a backslash for
 * itself in a part of the path that has no wildcard. The files go whole, as in any local copy.
 */
export function asServerCopy(args: readonly string[], bin: string, isInside = false): string[] {
    const [src, dst] = args.slice(-2);
    const exact = dst.split("/").map((part) => (isPattern(part) ? part.replace(/[\\*?[]/g, "\\$&") : part)).join("/");
    return [...args.slice(0, -2), "--whole-file", "-s", `--rsync-path=${bin}`, "-e", NO_SSH, src, `localhost:${isInside ? "." : exact}`];
}

/** Whether rsync takes a path on a server for a pattern. */
export function isPattern(path: string): boolean {
    return /[*?[]/.test(path);
}

/**
 * Build the full rsync argv (excluding the binary itself) for one transfer
 * spec in the given mode. The order is fixed by spec section 3's table; a mode
 * can never inherit a flag the table does not give it. Throws TransferError on
 * a linkDestBase that fails the snapshot-name codec.
 */
export function buildArgs(spec: TransferSpec, mode: BuildMode): string[] {
    const o = spec.options;
    const args: string[] = ["-a", ...(spec.separateLinks === true ? [] : ["-H"]), "--numeric-ids", "--sparse"];
    // Without it, rsync 3.4.4 waits for ever on a file with two names when one
    // of them fails. The other name waits for it and counts as "in progress",
    // and nothing takes it off that count again (hard_link_check in hlink.c,
    // recv_generator in generator.c, got_flist_entry_status in io.c); with
    // incremental recursion rsync does not finish a directory before the count
    // is zero. --timeout does not help: the waiting side keeps the connection
    // alive. Dry runs too: the copy can have a folder nobody may look into.
    args.push("--no-inc-recursive");
    if (!o.preserveDevices) {
        args.push("--no-devices", "--no-specials");
    }
    // The owner of a snapshot needs to get at all of it. The account on a push
    // server cannot `rm -rf` a directory it may not write to, so one read-only
    // directory in the source (a Go module cache) made every snapshot
    // undeletable, and retention freed nothing; and one file with mode 0000
    // (/etc/shadow on Red Hat) could be copied but never read again, so every
    // restore and every `verify` failed. The owner's bits only: nobody else may
    // read more than before. A pull has no such problem: root can do anything,
    // and --fake-super records the mode and keeps the file open to its owner -
    // unless the disk refuses to record it.
    const ownModes = spec.mirror === undefined && (spec.dst.kind === "remote" || spec.fakeSuper === "refused");
    const mirrorModes = spec.mirror !== undefined && spec.ownerReads === true;
    args.push(ownModes ? "--chmod=ug-s,Du+rwx,Fu+r" : mirrorModes ? "--chmod=ug-s,Du+rx,Fu+r" : "--chmod=ug-s");
    if (o.compress) {
        args.push("-z");
    }
    if (spec.wholeFiles === true) {
        args.push("--whole-file");
    }
    // --delete-excluded makes an exclude mean "must not be in the destination"
    // rather than rsync's default "do not transfer it, and protect whatever copy
    // the destination already has". Without it an exclude added to a mirror
    // target is only ever honored for FUTURE content: the stale copy already in
    // the archive is hidden from the delete scan and lives there forever, which
    // reads as the exclude silently not working. It is unconditional because in
    // snapshot mode it cannot reach history - the destination is the run's own
    // `<snap>.partial`, so it only sweeps a resumed partial - and in mirror mode
    // it is what "the destination IS the tree" already promises. rsync folds
    // --delete into it on the wire (see the jail parity fixtures).
    if (spec.adding !== true) {
        args.push("--delete", "--delete-excluded");
    }
    args.push("--force");
    if (spec.ignoreErrors === true) {
        args.push("--ignore-errors");
    }
    // --partial keeps a half-copied file under its real name when the transfer
    // is interrupted. In a `.partial` that is what makes a resume cheap. In a
    // mirror it REPLACES the good old copy, the only one there is, with half of
    // the new one - and an ordinary stop of the service is an interruption.
    if (spec.mirror === undefined) {
        args.push("--partial");
    } else if (mode === "transfer") {
        args.push(`--max-delete=${spec.mirror.maxDelete}`);
    }
    // rsync sends nothing while it computes checksums, a whole file at a time,
    // so the timeout ended every verify pass over a file that takes longer than
    // that to read, on every run. A dead link still ends: ssh notices by itself.
    const checksum = mode === "verify" || (mode === "transfer" && spec.checksum === true);
    args.push(checksum ? "--checksum" : `--timeout=${o.ioTimeoutSec}`);
    args.push("--info=stats2");
    // An owner that a disk does not keep never matches, and rsync makes a new copy
    // of a file with another owner in the place of a link to the one before.
    if (!o.preserveOwnership || (spec.ignoresOwners === true && spec.fakeSuper !== true)) {
        args.push("--no-owner", "--no-group");
    }
    // In a local copy the plain option is about the source as well: a file there that has such a record of its own,
    // out of an archive, was saved as what the record says, and one that says "a pipe" was not saved at all.
    if (spec.fakeSuper === true) {
        args.push(spec.src.kind === "local" ? "-M--fake-super" : "--fake-super");
    }
    if (o.xattrs) {
        // Twice in a mirror, for the records of --fake-super: the source can be an archive, and a copy without
        // them has lost its owners and modes. Next to --fake-super itself rsync does not take it.
        args.push("--xattrs", ...(spec.mirror === undefined ? [] : ["--xattrs"]));
        // macOS gives each file this mark of the program that wrote it, and lets
        // nobody change it: no file ever matched its copy, so each snapshot was a
        // full one, under "no new or changed files". Any rule about attributes
        // switches off the one that rsync has on Linux, so that comes with it.
        // "sr": --delete-excluded makes a rule without it one for the sender.
        if (spec.macReceiver === true) {
            args.push("--filter=-xsr com.apple.provenance", "--filter=-xsr system.*");
        }
    }
    if (o.bwlimit !== null) {
        args.push(`--bwlimit=${o.bwlimit}`);
    }
    // First, because rsync stops at the first pattern that matches; and --from0
    // before the file, because rsync reads the file as soon as it sees the option.
    if (spec.excludeFile !== undefined) {
        args.push("--from0", `--filter=merge ${spec.excludeFile}`);
    }
    for (const pattern of spec.exclude) {
        args.push(`--exclude=${pattern}`);
    }
    const kept = [
        ...(spec.rewritesNames === true ? KEEP_REWRITTEN : []),
        ...(spec.mirror !== undefined && spec.sidecars === true ? [KEEP_SIDECARS] : []),
        ...(spec.mirror !== undefined ? DISK_FOLDERS.map((name) => `P,p /${name}`) : []),
    ];
    args.push(...kept.map((rule) => `--filter=${rule}`));
    // --rsync-path selects the server binary on the FAR side, so it is honored
    // only for a pull (remote SOURCE). A push destination is the jailed archive
    // server whose forced command (`backupkit-remote`) already fixes the server
    // binary; a client-supplied `--rsync-path=<bin>` would make ssh's original
    // command `<bin> --server ...`, which the jail rejects by design (it must
    // never exec a client-chosen binary - that is a shell escape). So on a push
    // target `remoteRsyncBin` is a no-op at the wire: the operator points the
    // jail account's own PATH at a rsync >= 3.2.5. ponytail: pull-only knob.
    if (o.remoteRsyncBin !== null && spec.src.kind === "remote") {
        args.push(`--rsync-path=${o.remoteRsyncBin}`);
    }
    if (spec.src.kind === "remote" || spec.dst.kind === "remote") {
        args.push("-e", spec.sshTokens.join(" "));
    }
    // Only the copy itself is checked: with it a file that is missing there is found in the snapshot before.
    if (spec.linkDestBase !== null && mode !== "verify") {
        if (parseSnapshotName(spec.linkDestBase) === null) {
            throw new TransferError(`invalid link-dest base "${spec.linkDestBase}": not a snapshot name`, {
                exitCode: null,
                retriable: false,
                stderrTail: "",
            });
        }
        args.push(`--link-dest=../${spec.linkDestBase}`);
    }
    if (mode !== "transfer") {
        args.push("--dry-run");
    }
    if (mode === "verify") {
        // The format of --itemize-changes, plus size and time (see `parseDifference`).
        args.push("--out-format=%i %n%L [%l %M]", ...onlyContent(o.xattrs));
    }
    args.push(withTrailingSlash(rsyncOperand(spec.src, spec.jail === true)), withoutTrailingSlash(rsyncOperand(spec.dst, spec.jail === true)));
    return args;
}

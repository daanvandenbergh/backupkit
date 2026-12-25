/**
 * What this process writes to its terminal, or to whatever stands in for it,
 * and that it goes on when nobody reads that.
 */

/** The terminals that Node does not wait for. */
const terminals = new Set<NodeJS.WriteStream>();

/**
 * Tell Node again not to wait for them. For a child that gets this process's own
 * terminal it starts to: once a passphrase had been typed for `ssh-add`, a Ctrl-S
 * stopped every backup until the Ctrl-Q.
 */
export function neverWait(): void {
    for (const stream of terminals) {
        // ponytail: Node has no public way to say this; without the handle it is as it was.
        (stream as { _handle?: { setBlocking?: (blocking: boolean) => unknown } })._handle?.setBlocking?.(false);
    }
}

/**
 * Make sure that output which cannot be written stops nothing.
 *
 * Nobody is reading (`| head`, a `tee` that died) or nothing can be written
 * (`> file` on a full disk). Node turns an `error` event without a listener
 * into a crash, and that ended a scheduler halfway through a backup, its lock
 * left behind. The line is lost; the next one is tried again.
 *
 * And Node waits for a terminal with every line. Ctrl-S holds one until Ctrl-Q:
 * one such key, weeks ago, and no target had a backup since, below a green line.
 * Now the lines wait, and the backups go on.
 */
export function neverStopFor(stream: NodeJS.WriteStream): void {
    stream.on("error", () => undefined);
    if (stream.isTTY) {
        terminals.add(stream);
        neverWait();
    }
}

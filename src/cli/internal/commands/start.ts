/**
 * The `backupkit start` command - the same foreground scheduler loop as
 * `backupkit daemon`, but run BY the operator in their own session instead of
 * by systemd/launchd.
 *
 * That is the supported home for passphrase-protected keys: preflight starts
 * backupkit's ssh-agent and adds every explicit remote's key to it, prompting
 * on this terminal for each encrypted one, and the loop then schedules against
 * the unlocked agent for as long as the process lives. A service cannot do
 * that (no terminal to prompt on), which is why `daemon` refuses such a key.
 * At a terminal a key that does NOT load (a mistyped passphrase, an unreadable
 * file) aborts startup instead of scheduling with that key's targets failing
 * on every tick - the person who can fix it is right there.
 *
 * `--force` runs every target once before the loop starts - the same pass
 * `backupkit run --force` performs - so a session does not have to wait for
 * the first schedule tick to know the config works.
 */

import { describeError } from "../../../shared/errors.js";
import type { CliDeps } from "../context.js";
import { count, parseFlags, printRunReport, schedulePreview } from "../context.js";
import { COMMAND_HELP } from "../help.js";

/** The `backupkit start` command entry. */
export async function startCommand(argv: string[], deps: CliDeps): Promise<number> {
    const { values } = parseFlags(argv, { force: { type: "boolean" }, config: { type: "string" } }, false);
    if (values.help === true) {
        deps.stdout(COMMAND_HELP.start);
        return 0;
    }
    const { config, engine } = deps.loadContext(values.config as string | undefined, { longRunning: true });
    let stopped = false;
    deps.wireSignals(() => {
        stopped = true;
        return engine.stop();
    });
    // No serviceMode: encrypted keys are prompted for here, not refused. And
    // every key must load (when a TTY is present - see `preflight`).
    await engine.preflight({ requireKeys: true });
    const enabled = config.targets.filter((target) => target.enabled).length;
    deps.stdout(
        `Scheduler started - ${enabled} of ${count(config.targets.length, "configured target")} scheduled. ` +
            "Backups run while this process stays alive; Ctrl-C stops it.",
    );
    // Ctrl-C while it was still connecting: `engine.start()` below knows about
    // it, and the pass before it must not run first.
    if (values.force === true && enabled > 0 && !stopped) {
        // The immediate pass must not take the scheduler down with it: a held
        // destination lock (or any other run failure) is reported here and the
        // loop starts anyway, exactly as it would have without --force.
        try {
            deps.stdout("Running every target once now (--force), then scheduling.");
            printRunReport(await engine.run({ force: true, quietFailures: true }), deps.stdout);
        } catch (error) {
            deps.stderr(`Error: the first --force pass failed - ${describeError(error)}`);
        }
    }
    // Then say WHEN - after any --force pass, whose runs move the very times
    // this prints. Without it the next thing a person saw was silence, for up
    // to six hours on a daily schedule, with no way to tell a working
    // scheduler from a wedged one short of reading the config and doing the
    // arithmetic themselves. `status()` is documented read-only and instant,
    // so this costs nothing, and a failure to produce it must never stop the
    // scheduler that is the point of the command.
    try {
        for (const line of await schedulePreview(engine)) {
            deps.stdout(line);
        }
    } catch (error) {
        deps.stderr(`(could not read the current schedule: ${describeError(error)})`);
    }

    await engine.start();
    deps.stdout("Scheduler stopped cleanly.");
    return 0;
}

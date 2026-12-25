/**
 * `check` asks a server what is in a folder, and gives up after some time. A
 * run waits for a very large folder or a disk that has to wake up, so that is
 * no reason to call the target wrong.
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ResolvedTarget } from "../../config/types.js";
import { SshError } from "../../shared/errors.js";
import type { ResolvedRemote } from "../../shared/types.js";
import { SSH_TOO_SLOW_MESSAGE } from "../../ssh/classify.js";
import { Backupkit } from "../backupkit.js";
import { captureLogger, makeConfig, makeExecResult, makeKit, type KitFixture } from "./fakes.js";

/** What `ls` on the server ends in, or the command that is `slow` there. */
const ls = vi.hoisted(() => ({ error: "", slow: "ls" }));

vi.mock("../../ssh/ssh.js", async (original) => ({
    ...(await original<typeof import("../../ssh/ssh.js")>()),
    runRemote: async (_remote: unknown, argv: readonly string[]) => {
        if (argv[0] === ls.slow) {
            throw new SshError(ls.error, { retriable: true });
        }
        return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false };
    },
}));

describe("check: a server that is slow to list a folder", () => {
    let fixture: KitFixture | undefined;

    afterEach(async () => {
        await rm(fixture?.root as string, { recursive: true, force: true });
    });

    const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" };
    const there = { kind: "remote" as const, remote, path: "/srv/web" };
    const pull: Partial<ResolvedTarget> = { source: "/srv/web", src: there };
    const mirror: Partial<ResolvedTarget> = { direction: "push", mode: "mirror", jail: false, destination: "/srv/web", dst: there, retention: null };

    it.each([
        { name: "a pull", over: pull, error: `ssh srv gave up after 20s: ${SSH_TOO_SLOW_MESSAGE}`, says: [] },
        { name: "a mirror", over: mirror, error: `ssh srv gave up after 20s: ${SSH_TOO_SLOW_MESSAGE}`, says: [] },
        // A disk that spins up, or a share of a NAS behind the server.
        { name: "a pull whose disk does not say how full it is", over: pull, slow: "df", error: `ssh srv gave up after 20s: ${SSH_TOO_SLOW_MESSAGE}`, says: [] },
        { name: "a mirror whose disk does not say how full it is", over: mirror, slow: "df", error: `ssh srv gave up after 20s: ${SSH_TOO_SLOW_MESSAGE}`, says: [] },
        { name: "a pull of a server that is gone at once", over: pull, slow: "df", error: "Connection refused", says: ["target web: Connection refused"] },
        { name: "a pull of a server that is gone by then", over: pull, error: "Connection refused", says: ["target web: Connection refused"] },
    ])("$name", async ({ over, slow, error, says }) => {
        ls.error = error;
        ls.slow = slow ?? "ls";
        fixture = await makeKit();
        const { root, target, stateDir, clock } = fixture;
        const kit = new Backupkit(makeConfig({ configPath: join(root, "config.jsonc"), stateDir, targets: [{ ...target, ...over }], remotes: [remote] }), {
            now: () => clock.now, runtimeDir: join(root, "run"), env: {}, hasTty: false, logger: captureLogger("error").log,
            execFn: async () => makeExecResult(), probeRsync: async () => ({ bin: "/fake/rsync", version: "3.4.4" }), probeRemote: async () => "3.4.4",
        });
        // The source of the mirror is a folder that does not exist here.
        expect((await kit.check()).errors.filter((line) => !line.includes("/data/src"))).toEqual(says);
    });
});

/**
 * The files of one remote - its key, passphrase file and known_hosts - are the
 * business of that remote's targets. In the global preflight one missing key,
 * even of a remote that nothing used, ended `run`, `start` and the service: no
 * target was backed up, and `status` had no failure to show.
 */

import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ResolvedRemote } from "../../shared/types.js";
import { clearRemoteVersionCache, probeRemoteRsync } from "../../rsync/rsync.js";
import { defaultPermissionDeps } from "../../ssh/permissions.js";
import type { BackupkitDeps } from "../backupkit.js";
import { captureLogger, makeKit, makeRemote, makeStats, makeTarget, makeTransferResult, type KitFixture } from "./fakes.js";

/** An explicit remote. */
type Explicit = Extract<ResolvedRemote, { kind: "explicit" }>;

describe("a server that is a Mac", () => {
    it.each([["crtimes", true], ["no crtimes", false]])("is known by its rsync (%s) before the first copy goes there", async (last, mac) => {
        clearRemoteVersionCache();
        const seen: unknown[] = [];
        const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" };
        const fixture = await makeKit({
            target: { direction: "push", jail: false, dst: { kind: "remote", remote, path: "/unused" }, retention: null },
            ssh: `case "$*" in *--version*) echo "rsync  version 3.4.4  protocol version 32"; echo "    iconv, stop-at, ${last}";; *) for last; do :; done; eval "$last";; esac`,
            deps: {
                probeRemote: probeRemoteRsync,
                transfer: async (params) => {
                    seen.push(params.spec.macReceiver);
                    throw new Error("enough");
                },
            },
        });
        fixture.target.dst.path = fixture.destination;
        try {
            await fixture.kit.run();
            expect(seen).toEqual([mac]);
        } finally {
            clearRemoteVersionCache();
            await rm(fixture.root, { recursive: true, force: true });
        }
    });
});

describe("the first mirror into a new folder on a Mac server", () => {
    it.each([[".DS_Store", "success"], ["photo", "failed"]])("that has %s in it: %s", async (name, status) => {
        clearRemoteVersionCache();
        const remote: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" };
        const fixture = await makeKit({
            target: { mode: "mirror", direction: "push", jail: false, dst: { kind: "remote", remote, path: "/unused" }, retention: null, minFree: null },
            ssh: 'case "$*" in *--version*) echo "rsync  version 3.4.4  protocol version 32"; echo "    iconv, stop-at, crtimes";; *) for last; do :; done; eval "$last";; esac',
            deps: { probeRemote: probeRemoteRsync, estimate: async () => makeStats({ createdFiles: 9, deletedFiles: 1 }), transfer: async () => makeTransferResult() },
        });
        fixture.target.dst.path = fixture.destination;
        await writeFile(join(fixture.destination, name), "x");
        try {
            expect((await fixture.kit.run()).targets).toMatchObject([{ status }]);
        } finally {
            clearRemoteVersionCache();
            await rm(fixture.root, { recursive: true, force: true });
        }
    });
});

describe.skipIf(process.getuid?.() === 0)("the files of one remote", () => {
    const fixtures: KitFixture[] = [];

    afterEach(async () => {
        for (const { root } of fixtures.splice(0)) {
            await rm(root, { recursive: true, force: true });
        }
    });

    /** What `twoServers` hands out. */
    interface TwoServers extends KitFixture {
        /** The remote of `web`. */
        srv: Explicit;
        /** The remote of `db`. */
        nas: Explicit;
        /** Names of the remotes each key load was asked for. */
        loads: string[][];
        /** `user@host:port` of every remote that was connected to. */
        probed: string[];
    }

    /** `web` from the remote `srv`, and `db` from the remote `nas`. */
    async function twoServers(deps: Partial<BackupkitDeps> = {}, db: { enabled?: boolean } = {}): Promise<TwoServers> {
        const loads: string[][] = [];
        const probed: string[] = [];
        let nas: Explicit | undefined;
        const fixture = await makeKit({
            remote: "src",
            ssh: "exit 0",
            extraTargets: async (root) => {
                nas = await makeRemote(root, "nas");
                const path = join(root, "db");
                return [makeTarget({ name: "db", src: { kind: "remote", remote: nas, path: "/srv/db" }, dst: { kind: "local", path }, destination: path, ...db })];
            },
            deps: {
                loadKeysFn: async (remotes) => {
                    loads.push(remotes.map((remote) => remote.name));
                    return { sock: remotes.length === 0 ? null : "/agent.sock", failures: new Map() };
                },
                probeRemote: async ({ identity }) => {
                    probed.push(identity);
                    return "3.2.7";
                },
                ...deps,
            },
        });
        fixtures.push(fixture);
        const remotes = (fixture.kit as unknown as { config: { remotes: Record<string, ResolvedRemote> } }).config.remotes;
        remotes.nas = nas!;
        return { ...fixture, srv: remotes.srv as Explicit, nas: nas!, loads, probed };
    }

    it.each([
        { label: "a key that is not there", spoil: async ({ srv }: TwoServers) => rm(srv.identityFile), says: /private key .* does not exist/ },
        { label: "a key that others can read", spoil: async ({ srv }: TwoServers) => chmod(srv.identityFile, 0o644), says: /private key .* run: chmod 600/ },
        {
            label: "a passphrase file that is not there",
            spoil: async ({ srv, root }: TwoServers) => void (srv.passphrase = { kind: "file", value: join(root, "gone") }),
            says: /passphrase file .* does not exist/,
        },
        {
            label: "a known_hosts that others can write",
            spoil: async ({ srv, root }: TwoServers) => {
                srv.knownHostsFile = join(root, "kh");
                await writeFile(srv.knownHostsFile, "");
                await chmod(srv.knownHostsFile, 0o666);
            },
            says: /known_hosts .* is group\/other-writable/,
        },
    ])("$label fails the targets of that remote, before any connection, and no other", async ({ spoil, says }) => {
        const servers = await twoServers();
        await spoil(servers);
        await expect(servers.kit.preflight()).resolves.toBeUndefined();
        const { targets } = await servers.kit.run({ force: true });
        expect(targets.map((t) => [t.target, t.status, t.reason])).toEqual([
            ["web", "failed", "remote-unavailable"],
            ["db", "success", null],
        ]);
        expect(targets[0].error).toMatch(says);
        expect(servers.probed).toEqual(["backup@nas.test:22"]);
        // First both, then the one that each target needs.
        expect(servers.loads).toEqual([["nas"], [], ["nas"]]);
        // And `status` knows of it.
        expect((await servers.kit.status())[0]).toMatchObject({ lastResult: "failed", lastError: targets[0].error });
    });

    it("is looked at again by the next attempt, so a file that was put right needs no restart", async () => {
        const servers = await twoServers();
        await chmod(servers.srv.identityFile, 0o644);
        expect((await servers.kit.run({ targets: ["web"] })).targets).toMatchObject([{ status: "failed" }]);
        await chmod(servers.srv.identityFile, 0o600);
        expect((await servers.kit.run({ targets: ["web"] })).targets).toMatchObject([{ status: "success" }]);
        expect(servers.loads.at(-1)).toEqual(["srv"]);
    });

    it("is not looked at while no enabled target uses the remote, unless its target is named", async () => {
        const looked: string[] = [];
        const real = defaultPermissionDeps();
        const servers = await twoServers(
            { permissionDeps: { ...real, stat: async (path) => (looked.push(path), real.stat(path)) } },
            { enabled: false },
        );
        await rm(servers.nas.identityFile);
        await servers.kit.preflight({ serviceMode: true });
        expect((await servers.kit.run({ force: true })).targets).toMatchObject([{ target: "web", status: "success" }]);
        expect(looked).toContain(servers.srv.identityFile);
        expect(looked).not.toContain(servers.nas.identityFile);
        expect(servers.loads).toEqual([["srv"], ["srv"]]);
        expect((await servers.kit.run({ targets: ["db"], force: true })).targets).toMatchObject([
            { target: "db", status: "failed", error: expect.stringContaining("does not exist") },
        ]);
    });

    // The agent was killed, or a logout took its socket: the key failed until the
    // process was started again, with an error that blamed the server.
    describe("a key that was loaded", () => {
        /** The kit of `twoServers`, with an agent that has the keys while `has.keys`. */
        async function withAgent(hasTty: boolean): Promise<TwoServers & { has: { keys: boolean }; asked: (boolean | undefined)[] }> {
            const has = { keys: true };
            const asked: (boolean | undefined)[] = [];
            const servers = await twoServers(
                {
                    hasTty,
                    loadKeysFn: async (remotes, { again }) => {
                        asked.push(again);
                        return { sock: "/agent.sock", failures: new Map(has.keys ? [] : remotes.map((remote) => [remote.name, "no longer has the key"])) };
                    },
                },
                { enabled: false },
            );
            return { ...servers, has, asked };
        }

        it.each([true, false])("is made sure of before each run, and nobody is asked for it, at a terminal: %s", async (hasTty) => {
            const { kit, has, asked, probed } = await withAgent(hasTty);
            await kit.preflight();
            has.keys = false;
            expect((await kit.run({ force: true })).targets).toMatchObject([{ status: "failed", reason: "remote-unavailable", error: "no longer has the key" }]);
            expect(probed).toEqual([]);
            has.keys = true;
            expect((await kit.run({ force: true })).targets).toMatchObject([{ status: "success" }]);
            expect(asked).toEqual([false, true, true]);
        });

        it("is not looked at again when it never was, and a person has just been asked", async () => {
            const { kit, has, asked } = await withAgent(true);
            has.keys = false;
            expect((await kit.run({ force: true })).targets).toMatchObject([{ status: "failed", error: "no longer has the key" }]);
            expect(asked).toEqual([false]);
        });

        it("a stop while it is looked at is no failure", async () => {
            const { kit, has } = await withAgent(false);
            await kit.preflight();
            has.keys = false;
            const { deps } = kit as unknown as { deps: BackupkitDeps };
            const load = deps.loadKeysFn!;
            deps.loadKeysFn = async (...args) => (void kit.stop(), load(...args));
            expect((await kit.run({ force: true })).targets).toMatchObject([{ status: "aborted", reason: "aborted" }]);
            expect((await kit.status())[0]).toMatchObject({ lastResult: "aborted", consecutiveFailures: 0 });
        });
    });

    it("ssh is not pointed at an agent that no longer answers", async () => {
        let sock: string | null = "/agent.sock";
        const fixture = await makeKit({
            remote: "dst",
            ssh: 'echo "${SSH_AUTH_SOCK-none}" >> socks; exit 0',
            deps: { loadKeysFn: async () => ({ sock, failures: new Map() }), probeRemote: async () => "3.2.7" },
        });
        fixtures.push(fixture);
        await fixture.kit.run({ force: true });
        sock = null;
        await fixture.kit.run({ force: true });
        const used = (await readFile(join(fixture.root, "socks"), "utf8")).trim().split("\n");
        expect([used[0], used.at(-1)]).toEqual(["/agent.sock", "none"]);
    });

    it("a remote whose files are not in order takes the agent from no other", async () => {
        const servers = await twoServers();
        await servers.kit.preflight();
        await rm(servers.srv.identityFile);
        await servers.kit.run({ targets: ["web"], force: true });
        expect(servers.loads.at(-1)).toEqual([]);
        expect((servers.kit as unknown as { agentSock: string | null }).agentSock).toBe("/agent.sock");
    });

    // They asked for the passphrase of the source, and failed without its key.
    it("no verb that opens a local archive looks at the remote it came from", async () => {
        const servers = await twoServers();
        const { kit, destination, root, loads } = servers;
        await mkdir(join(destination, "2026-08-01T120000Z"));
        expect(await kit.listSnapshots({ targets: ["web"] })).toHaveLength(1);
        await expect(kit.prune({ targets: ["web"], force: true })).resolves.toMatchObject({ targets: [{ target: "web" }] });
        await expect(kit.unlock({ targets: ["web"] })).resolves.toMatchObject([{ status: "none" }]);
        await expect(kit.restore({ target: "web", snapshot: "latest", output: join(root, "out") })).resolves.toMatchObject({ target: "web" });
        expect(loads.flat()).toEqual([]);
    });

    // The one thing that is not that target's problem alone.
    it("does not come before the config file: nothing runs on the word of a config that others can write", async () => {
        const servers = await twoServers();
        await chmod(join(servers.root, "config.jsonc"), 0o666);
        await expect(servers.kit.run()).rejects.toThrow(/config file .* is group\/other-writable/);
        expect(servers.loads).toEqual([]);
        expect(await servers.kit.check()).toMatchObject({ ok: false, untested: true, remotes: [] });
        expect(servers.probed).toEqual([]);
    });

    it("no verb connects to a push server with a key that is not in order", async () => {
        const fixture = await makeKit({ remote: "dst", ssh: "echo called >> calls; exit 0", deps: { loadKeysFn: async () => ({ sock: null, failures: new Map() }) } });
        fixtures.push(fixture);
        const { dst } = fixture.target;
        await chmod((dst as { remote: Explicit }).remote.identityFile, 0o644);
        const says = /private key .* is group\/other-accessible/;
        expect((await fixture.kit.run()).targets).toMatchObject([{ status: "failed", reason: "due-check-failed", error: expect.stringMatching(says) }]);
        await expect(fixture.kit.listSnapshots()).rejects.toThrow(says);
        await expect(fixture.kit.prune()).rejects.toThrow(says);
        await expect(fixture.kit.restore({ target: "web", snapshot: "latest", output: join(fixture.root, "out") })).rejects.toThrow(says);
        expect(await fixture.kit.unlock()).toMatchObject([{ status: "failed", detail: expect.stringMatching(says) }]);
        expect(existsSync(join(fixture.root, "calls"))).toBe(false);
    });

    describe("at the start of a scheduler", () => {
        it("stops `start` at a terminal, naming the remote", async () => {
            const servers = await twoServers({ hasTty: true });
            await rm(servers.srv.identityFile);
            await expect(servers.kit.preflight({ requireKeys: true })).rejects.toThrow(
                /^a remote cannot be used, so the scheduler was not started - remote "srv": private key .* does not exist/,
            );
        });

        it("asks a service only about the keys of enabled targets, also when one is tried again", async () => {
            const modes: (boolean | undefined)[] = [];
            const servers = await twoServers(
                {
                    loadKeysFn: async (remotes, deps) => {
                        modes.push(deps.serviceMode);
                        if (modes.length > 1) {
                            throw new Error("passphrase-protected keys are not supported");
                        }
                        return { sock: null, failures: new Map(remotes.map((remote) => [remote.name, "timed out"])) };
                    },
                },
                { enabled: false },
            );
            await servers.kit.preflight({ serviceMode: true });
            expect((await servers.kit.run({ force: true })).targets).toMatchObject([{ status: "failed", error: "passphrase-protected keys are not supported" }]);
            expect(modes).toEqual([true, true]);
        });

        it("asks for each key once, however many ask at the same time", async () => {
            const servers = await twoServers();
            await Promise.all([servers.kit.preflight(), servers.kit.preflight(), servers.kit.run({ dryRun: true })]);
            expect(servers.loads).toEqual([["srv", "nas"], ["srv"], ["nas"]]);
        });

        it("a stop ends the prompt, starts nothing, and is no failure", async () => {
            let ended = false;
            const servers: TwoServers = await twoServers({
                hasTty: true,
                loadKeysFn: async (_remotes, { signal }) => {
                    void servers.kit.stop();
                    ended = signal?.aborted === true;
                    throw new Error("ssh-add failed (exit signal)");
                },
            });
            await expect(servers.kit.preflight({ requireKeys: true })).resolves.toBeUndefined();
            expect(ended).toBe(true);
            expect(servers.probed).toEqual([]);
            // Nobody has looked at that key now, so nothing may connect with it.
            await expect(servers.kit.run({ targets: ["web"], force: true })).resolves.toMatchObject({ targets: [{ status: "skipped", reason: "aborted" }] });
        });
    });

    describe("check", () => {
        /** A `check` with room for a real `ssh -V`. */
        const checked = async (servers: KitFixture) => servers.kit.check();

        it("says it once, on the row of the remote, and does not connect", async () => {
            const servers = await twoServers();
            await rm(servers.srv.identityFile);
            const { ok, errors, remotes, untested } = await checked(servers);
            expect({ ok, untested }).toEqual({ ok: false, untested: undefined });
            expect(remotes[0]).toMatchObject({ remote: "srv", reachable: false, error: expect.stringContaining("does not exist") });
            expect(errors).toEqual([`remote srv: ${remotes[0].error}`]);
            expect(remotes[1]).toMatchObject({ remote: "nas", reachable: true, error: null });
            expect(servers.probed).toEqual(["backup@nas.test:22"]);
        });

        it("shows what is wrong with a remote no enabled target uses, and passes", async () => {
            const servers = await twoServers({}, { enabled: false });
            await rm(servers.nas.identityFile);
            const { ok, errors, remotes } = await checked(servers);
            expect({ ok, errors }).toEqual({ ok: true, errors: [] });
            expect(remotes[1]).toMatchObject({ remote: "nas", reachable: false, error: expect.stringContaining("does not exist") });
        });

        it("the same for one that does not answer", async () => {
            const servers = await twoServers(
                {
                    probeRemote: async ({ identity }) => {
                        if (identity.includes("nas")) {
                            throw new Error("no answer");
                        }
                        return "3.2.7";
                    },
                },
                { enabled: false },
            );
            const { ok, remotes } = await checked(servers);
            expect(ok).toBe(true);
            expect(remotes[1]).toMatchObject({ reachable: false, error: "no answer" });
        });

        // The .pub is what somebody else may have written: `check` would hand
        // out their key as the line for authorized_keys.
        it("prints no authorized_keys line from a .pub that others can write", async () => {
            const fixture = await makeKit({
                remote: "dst",
                ssh: "exit 0",
                target: { jail: true },
                deps: { loadKeysFn: async () => ({ sock: null, failures: new Map() }), probeRemote: async () => "3.2.7" },
            });
            fixtures.push(fixture);
            const pub = `${(fixture.target.dst as { remote: Explicit }).remote.identityFile}.pub`;
            await writeFile(pub, "ssh-ed25519 THEIRS x\n");
            expect((await fixture.kit.check()).jailLines[0].line).toContain("THEIRS");
            await chmod(pub, 0o666);
            const { log } = captureLogger("error");
            const again = await makeKit({ remote: "dst", target: { jail: true }, deps: { logger: log, loadKeysFn: async () => ({ sock: null, failures: new Map() }) } });
            fixtures.push(again);
            const theirs = `${(again.target.dst as { remote: Explicit }).remote.identityFile}.pub`;
            await writeFile(theirs, "ssh-ed25519 THEIRS x\n");
            await chmod(theirs, 0o666);
            const { ok, jailLines, errors } = await again.kit.check();
            expect({ ok, jailLines }).toEqual({ ok: false, jailLines: [] });
            expect(errors).toEqual([expect.stringMatching(/public key .* is group\/other-writable/)]);
        });
    });
});

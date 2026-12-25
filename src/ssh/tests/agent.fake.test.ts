import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exec } from "../../exec/exec.js";
import { Logger } from "../../shared/logger.js";
import type { ResolvedRemote } from "../../shared/types.js";
import { agentSocketPath, ensureAgent, loadKeys, type AgentDeps } from "../agent.js";
import { askpassScriptPath } from "../internal/askpass.js";
import { FakeBinDir, type FakeCallBehavior } from "./fake-bin.js";

/** Silent logger for the suites. */
const log = new Logger({ level: "debug", stdout: { write() {} }, stderr: { write() {} } });

/** What `ssh-keygen -y -P ""` answers for a key that has a passphrase. */
const LOCKED: FakeCallBehavior = { exit: 255, stderr: 'Load key "k": incorrect passphrase supplied to decrypt private key' };

/** An explicit remote over the given key/passphrase fixture paths. */
function explicitRemote(identityFile: string, passphrase: { kind: "file" | "prompt"; value: string } | null): ResolvedRemote {
    return {
        kind: "explicit",
        restrictedShell: false,
        name: "example",
        host: "10.0.0.11",
        user: "backup",
        port: 22,
        identityFile,
        passphrase,
        knownHostsFile: "/tmp/unused_known_hosts",
    };
}

// ssh-add asks again for as long as the passphrase is wrong, and the helper went
// on giving the same one until the time limit: "did not answer within 10000ms".
describe("the askpass helper", () => {
    it("gives the passphrase once, and says that it is wrong instead of giving it again", async () => {
        const dir = await mkdtemp(join(tmpdir(), "backupkit-askpass-"));
        const file = join(dir, "key.pass");
        await writeFile(file, "s3cret\n", { mode: 0o600 });
        const env = { PATH: "/usr/bin:/bin", BACKUPKIT_PASSPHRASE_FILE: file };
        const ask = (prompt: string) => exec("/bin/sh", [askpassScriptPath(), prompt], { env, timeoutMs: 5000 });
        expect(await ask("Enter passphrase for /keys/id: ")).toMatchObject({ exitCode: 0, stdout: "s3cret\n" });
        expect(await ask("Bad passphrase, try again for /keys/id: ")).toMatchObject({
            exitCode: 1,
            stdout: "",
            stderr: `the passphrase in ${file} is wrong\n`,
        });
        await rm(dir, { recursive: true });
    });
});

describe("ssh agent lifecycle (fake binaries)", () => {
    let fake: FakeBinDir;
    let runtimeDir: string;
    let keyPath: string;
    let pubPath: string;

    beforeEach(async () => {
        fake = await FakeBinDir.create();
        runtimeDir = join(fake.dir, "run");
        await mkdir(runtimeDir, { mode: 0o700 });
        keyPath = join(fake.dir, "id_ed25519");
        pubPath = `${keyPath}.pub`;
        await writeFile(keyPath, "FAKE PRIVATE KEY\n", { mode: 0o600 });
        await fake.install("ssh-add");
        await fake.install("ssh-agent");
        await fake.install("ssh-keygen");
    });

    afterEach(async () => {
        await fake.dispose();
    });

    /** AgentDeps over the fake-bin dir with the given behaviors. */
    function deps(behaviors: Record<string, FakeCallBehavior[]>, extra?: Partial<AgentDeps>): AgentDeps {
        return { runtimeDir, log, env: fake.env(behaviors), hasTty: false, timeoutMs: 5000, ...extra };
    }

    it("adopts a live agent: ssh-add -l answers, ssh-agent is never spawned", async () => {
        const sock = await ensureAgent(deps({ "ssh-add": [{ exit: 0 }] }));
        expect(sock).toBe(agentSocketPath(runtimeDir));
        const calls = await fake.calls();
        expect(calls.map((c) => [c.bin, ...c.argv])).toEqual([["ssh-add", "-l"]]);
        expect(calls[0].env.SSH_AUTH_SOCK).toBe(sock);
    });

    it("exit 1 (agent alive, no identities) also adopts", async () => {
        await ensureAgent(deps({ "ssh-add": [{ exit: 1 }] }));
        expect((await fake.calls()).map((c) => c.bin)).toEqual(["ssh-add"]);
    });

    it("spawns ssh-agent -a <sock> when the probe cannot connect, removing the stale socket", async () => {
        const sock = agentSocketPath(runtimeDir);
        await writeFile(sock, "stale");
        await ensureAgent(deps({ "ssh-add": [{ exit: 2 }], "ssh-agent": [{ exit: 1, stderr: "File exists" }, { exit: 0 }] }));
        const calls = await fake.calls();
        expect(calls.map((c) => [c.bin, ...c.argv])).toEqual([
            ["ssh-add", "-l"],
            ["ssh-agent", "-a", sock],
            ["ssh-add", "-l"],
            ["ssh-agent", "-a", sock],
        ]);
        await expect(stat(sock)).rejects.toThrow();
    });

    // Both found the stale socket of before a crash, both removed it, and the
    // slower one failed its backup with "Address already in use".
    it("shares the agent of another backupkit that removed the same stale socket first", async () => {
        const sock = agentSocketPath(runtimeDir);
        await writeFile(sock, "stale");
        await expect(
            ensureAgent(deps({ "ssh-add": [{ exit: 2 }, { exit: 2 }, { exit: 1 }], "ssh-agent": [{ exit: 1, stderr: "Address already in use" }] })),
        ).resolves.toBe(sock);
        expect((await fake.calls()).map((c) => c.bin)).toEqual(["ssh-add", "ssh-agent", "ssh-add", "ssh-agent", "ssh-add"]);
    });

    it("does not remove a socket that came in the place of the stale one", async () => {
        const sock = agentSocketPath(runtimeDir);
        await writeFile(sock, "stale");
        // The second probe gets no answer from the old one, and right then the other agent starts.
        await writeFile(join(fake.dir, "ssh-add"), `#!/bin/sh\n[ -e '${sock}.asked' ] && grep -q stale '${sock}' && { rm '${sock}'; echo theirs > '${sock}'; }\n: > '${sock}.asked'\nexit 2\n`);
        await expect(ensureAgent(deps({ "ssh-agent": [{ exit: 1, stderr: "Address already in use" }] }))).rejects.toThrow("Address already in use");
        expect(await readFile(sock, "utf8")).toBe("theirs\n");
    });

    // The stop ended the question as well, and that was taken for "nobody answers".
    it("a stop never removes the socket of an agent that may be alive", async () => {
        const sock = agentSocketPath(runtimeDir);
        await writeFile(sock, "live");
        const behaviors = { "ssh-add": [{ exit: 0, sleepMs: 3000 }], "ssh-agent": [{ exit: 1, stderr: "Address already in use" }] };
        for (const signal of [AbortSignal.abort(), AbortSignal.timeout(300)]) {
            await expect(ensureAgent(deps(behaviors, { signal }))).rejects.toThrow("stopped before it could ask the agent");
        }
        expect(await readFile(sock, "utf8")).toBe("live");
        expect((await fake.calls()).filter((c) => c.bin === "ssh-agent")).toEqual([]);
    });

    // On Linux the last logout removes $XDG_RUNTIME_DIR with the socket in it.
    it("makes the folder of the socket again, for its owner only", async () => {
        await rm(runtimeDir, { recursive: true });
        await ensureAgent(deps({ "ssh-add": [{ exit: 2 }] }));
        expect((await stat(runtimeDir)).mode & 0o777).toBe(0o700);
    });

    it("says how to keep that folder when it cannot be made again", async () => {
        await rm(runtimeDir, { recursive: true });
        await writeFile(runtimeDir, "");
        await expect(ensureAgent(deps({ "ssh-add": [{ exit: 2 }] }, { runtimeDir: join(runtimeDir, "backupkit") }))).rejects.toThrow(
            /is gone and cannot be made again: .*Fix: run `loginctl enable-linger` once/,
        );
        expect((await fake.calls()).map((c) => c.bin)).toEqual(["ssh-add"]);
    });

    // Two `backupkit run` in one crontab line each, after a reboot: the second
    // failed with "cannot bind to path ...: File exists", or took the socket
    // away from the first.
    it("shares the agent that another backupkit started between the probe and the start", async () => {
        const sock = agentSocketPath(runtimeDir);
        await writeFile(sock, "theirs");
        await expect(
            ensureAgent(deps({ "ssh-add": [{ exit: 2 }, { exit: 1 }], "ssh-agent": [{ exit: 1, stderr: "File exists" }] })),
        ).resolves.toBe(sock);
        expect((await fake.calls()).map((c) => c.bin)).toEqual(["ssh-add", "ssh-agent", "ssh-add"]);
        await expect(stat(sock)).resolves.toBeDefined();
    });

    it("surfaces an ssh-agent spawn failure with its stderr", async () => {
        await expect(
            ensureAgent(deps({ "ssh-add": [{ exit: 2 }], "ssh-agent": [{ exit: 1, stderr: "bind: boom" }] })),
        ).rejects.toThrowError(/ssh-agent .*boom/);
    });

    it("hang prevention: a sleeping ssh-add times out instead of hanging", async () => {
        const started = Date.now();
        await expect(
            ensureAgent(deps({ "ssh-add": [{ sleepMs: 30_000 }] }, { timeoutMs: 250 })),
        ).rejects.toThrowError(/did not answer within 250ms/);
        expect(Date.now() - started).toBeLessThan(10_000);
    });

    it("an all-alias remote list starts no agent and spawns nothing", async () => {
        const aliases: ResolvedRemote[] = [
            { kind: "alias", restrictedShell: false, name: "a", alias: "a" },
            { kind: "alias", restrictedShell: false, name: "b", alias: "b" },
        ];
        const result = await loadKeys(aliases, deps({}));
        expect(result.sock).toBeNull();
        expect(result.failures.size).toBe(0);
        expect(await fake.calls()).toEqual([]);
    });

    it("primes an unencrypted key: probe, fingerprint, ssh-add argv order; passphrase never in argv", async () => {
        await writeFile(pubPath, "ssh-ed25519 AAAA c\n", { mode: 0o644 });
        const { sock, failures } = await loadKeys([explicitRemote(keyPath, null)], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
            "ssh-keygen": [
                { exit: 0, stdout: "256 SHA256:AAAA c (ED25519)\n" },
                { exit: 0, stdout: "ssh-ed25519 AAAA c\n" },
            ],
        }));
        expect(sock).toBe(agentSocketPath(runtimeDir));
        expect(failures.size).toBe(0);
        const calls = await fake.calls();
        expect(calls.map((c) => [c.bin, ...c.argv])).toEqual([
            ["ssh-add", "-l"],
            ["ssh-add", "-l"],
            ["ssh-keygen", "-lf", pubPath],
            ["ssh-keygen", "-y", "-P", "", "-f", keyPath],
            ["ssh-add", keyPath],
        ]);
        const add = calls[4];
        expect(add.env.SSH_AUTH_SOCK).toBe(sock);
        expect(add.env.SSH_ASKPASS).toBeUndefined();
        expect(add.env.BACKUPKIT_PASSPHRASE_FILE).toBeUndefined();
    });

    it("fingerprint skip: an already-loaded key is never re-added", async () => {
        await writeFile(pubPath, "ssh-ed25519 AAAA c\n", { mode: 0o644 });
        const listing = "256 SHA256:AAAA c (ED25519)\n";
        await loadKeys([explicitRemote(keyPath, null)], deps({
            "ssh-add": [{ exit: 0 }, { exit: 0, stdout: listing }],
            "ssh-keygen": [{ exit: 0, stdout: listing }],
        }));
        const calls = await fake.calls();
        expect(calls.map((c) => [c.bin, ...c.argv])).toEqual([
            ["ssh-add", "-l"],
            ["ssh-add", "-l"],
            ["ssh-keygen", "-lf", pubPath],
        ]);
    });

    it("file: passphrase keys get exactly the askpass env - the passphrase file path, never a passphrase", async () => {
        await writeFile(pubPath, "ssh-ed25519 BBBB c\n", { mode: 0o644 });
        const passFile = join(fake.dir, "key.pass");
        await loadKeys([explicitRemote(keyPath, { kind: "file", value: passFile })], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
            "ssh-keygen": [{ exit: 0, stdout: "256 SHA256:BBBB c (ED25519)\n" }, LOCKED],
        }));
        const calls = await fake.calls();
        const add = calls.at(-1);
        expect(add?.bin).toBe("ssh-add");
        expect(add?.argv).toEqual([keyPath]);
        expect(add?.env.SSH_ASKPASS).toBe(askpassScriptPath());
        expect(add?.env.SSH_ASKPASS_REQUIRE).toBe("force");
        expect(add?.env.BACKUPKIT_PASSPHRASE_FILE).toBe(passFile);
        expect(add?.env.SSH_AUTH_SOCK).toBe(agentSocketPath(runtimeDir));
        // The askpass helper itself is the shipped POSIX script.
        expect(await readFile(askpassScriptPath(), "utf8")).toContain('cat "$BACKUPKIT_PASSPHRASE_FILE"');
    });

    it("prompt keys without a TTY fail fast with the actionable message and never spawn an add", async () => {
        await writeFile(pubPath, "ssh-ed25519 CCCC c\n", { mode: 0o644 });
        const { failures } = await loadKeys([explicitRemote(keyPath, { kind: "prompt", value: "" })], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }],
            "ssh-keygen": [{ exit: 0, stdout: "256 SHA256:CCCC c (ED25519)\n" }, LOCKED],
        }));
        expect(failures.get("example")).toMatch(
            /is encrypted and not loaded; run "backupkit check" in a terminal$/,
        );
        const addCalls = (await fake.calls()).filter((c) => c.bin === "ssh-add");
        expect(addCalls.map((c) => c.argv)).toEqual([["-l"], ["-l"]]);
    });

    it("per-remote fault isolation: an un-primeable prompt key fails only its remote, the other key still primes", async () => {
        // Remote "example" uses an encrypted prompt key with no TTY; remote
        // "other" uses a distinct unencrypted key. loadKeys must resolve with a
        // failure for "example" only and still add "other"'s key - the seam that
        // keeps a daemon restart from crash-looping on one bad key (spec 4/5).
        await writeFile(pubPath, "ssh-ed25519 FFFF c\n", { mode: 0o644 });
        const otherKey = join(fake.dir, "id_other");
        await writeFile(otherKey, "FAKE OTHER KEY\n", { mode: 0o600 });
        await writeFile(`${otherKey}.pub`, "ssh-ed25519 GGGG c\n", { mode: 0o644 });
        const prompt = explicitRemote(keyPath, { kind: "prompt", value: "" });
        const other = { ...explicitRemote(otherKey, null), name: "other" } as ResolvedRemote;
        const { sock, failures } = await loadKeys([prompt, other], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
            "ssh-keygen": [
                { exit: 0, stdout: "256 SHA256:FFFF c (ED25519)\n" },
                LOCKED,
                { exit: 0, stdout: "256 SHA256:GGGG c (ED25519)\n" },
                { exit: 0, stdout: "ssh-ed25519 GGGG c\n" },
            ],
        }));
        expect(sock).toBe(agentSocketPath(runtimeDir));
        expect([...failures.keys()]).toEqual(["example"]);
        expect(failures.get("example")).toMatch(/run "backupkit check" in a terminal/);
        // The other remote's key was still added despite the earlier failure.
        const addCalls = (await fake.calls()).filter((c) => c.bin === "ssh-add" && c.argv[0] !== "-l");
        expect(addCalls.map((c) => c.argv)).toEqual([[otherKey]]);
    });

    it("both remotes sharing one un-primeable key are marked failed", async () => {
        const first = explicitRemote(keyPath, { kind: "prompt", value: "" });
        const second = { ...first, name: "other" } as ResolvedRemote;
        await writeFile(pubPath, "ssh-ed25519 HHHH c\n", { mode: 0o644 });
        const { failures } = await loadKeys([first, second], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }],
            "ssh-keygen": [{ exit: 0, stdout: "256 SHA256:HHHH c (ED25519)\n" }, LOCKED],
        }));
        expect([...failures.keys()].sort()).toEqual(["example", "other"]);
    });

    // An empty file, or something else by that name: ssh does not need it, and the target failed on every run.
    it.each([
        ["asks the key itself, which is loaded", [{ exit: 255, stderr: "is not a public key file." }, { stdout: "256 SHA256:DDDD c (ED25519)\n" }], [], undefined],
        ["and it is not loaded: adds it", [{ exit: 255, stderr: "is not a public key file." }, { stdout: "256 SHA256:EEEE c (ED25519)\n" }, { stdout: "ssh-ed25519 EEEE c\n" }], [["KEY"]], undefined],
        ["and it cannot tell either: names the .pub", [{ exit: 255, stderr: "is not a public key file." }, { exit: 255, stderr: "is not a key file." }], [], expect.stringMatching(/id_[^ ]*\.pub failed \(exit 255\): is not a public key file/)],
    ])("a .pub that is no public key %s", async (_label, keygen, added, failure) => {
        await writeFile(pubPath, "", { mode: 0o644 });
        const { failures } = await loadKeys([explicitRemote(keyPath, null)], deps({
            "ssh-add": [{ exit: 0 }, { exit: 0, stdout: "256 SHA256:DDDD c (ED25519)\n" }, { exit: 0 }], "ssh-keygen": keygen,
        }));
        expect(failures.get("example")).toEqual(failure);
        const calls = (await fake.calls()).filter((c) => c.bin === "ssh-add" && c.argv[0] !== "-l").map((c) => c.argv);
        expect(calls).toEqual(added.map((argv) => argv.map(() => keyPath)));
    });

    it("generates a missing .pub for an unencrypted key (0644) and reuses the probe for the add", async () => {
        const pub = "ssh-ed25519 DDDD c\n";
        await loadKeys([explicitRemote(keyPath, null)], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
            "ssh-keygen": [
                { exit: 0, stdout: pub },
                { exit: 0, stdout: "256 SHA256:DDDD c (ED25519)\n" },
            ],
        }));
        const calls = await fake.calls();
        expect(calls.filter((c) => c.bin === "ssh-keygen").map((c) => c.argv)).toEqual([
            ["-y", "-P", "", "-f", keyPath],
            ["-lf", pubPath],
        ]);
        expect(await readFile(pubPath, "utf8")).toBe(pub);
        expect(((await stat(pubPath)).mode & 0o777)).toBe(0o644);
    });

    // Such as a secret that is mounted read-only. Its backups were refused for ever, for a file that ssh does not need.
    it.each([
        ["does not stop a key without a passphrase", [{ exit: 0, stdout: "ssh-ed25519 DDDD c\n" }], undefined],
        ["stops one that needs its .pub", [LOCKED, { exit: 255, stderr: "k is not a key file." }, { stdout: "ssh-rsa UUUU c\n" }], expect.stringMatching(/id\.pub could not be written: /)],
    ])("a folder that cannot be written to %s", async (_label, keygen, failure) => {
        const secrets = join(fake.dir, "secrets");
        const key = join(secrets, "id");
        await mkdir(secrets);
        await writeFile(key, "FAKE PRIVATE KEY\n", { mode: 0o600 });
        await chmod(secrets, 0o500);
        const { failures } = await loadKeys([explicitRemote(key, null)], deps({ "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }], "ssh-keygen": keygen }, { hasTty: true }));
        await chmod(secrets, 0o700);
        expect(failures.get("example")).toEqual(failure);
        expect((await fake.calls()).filter((c) => c.bin === "ssh-add").map((c) => c.argv)).toContainEqual([key]);
    });

    it("a DANGLING symlink at <key>.pub never gets followed: no victim file, an actionable per-remote failure", async () => {
        // fileExists() probes with stat, which follows symlinks, so a broken
        // symlink reads as "absent" - and a plain writeFile would then create
        // whatever it points at, with backupkit's uid (root for the daemon).
        // O_EXCL (flag: "wx") makes the kernel refuse instead.
        const victim = join(fake.dir, "victim-authorized_keys");
        await symlink(victim, pubPath);
        const { failures } = await loadKeys([explicitRemote(keyPath, null)], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }],
            "ssh-keygen": [{ exit: 0, stdout: "ssh-ed25519 PWNED c\n" }],
        }));
        expect(failures.get("example")).toMatch(/appeared while backupkit was generating it/);
        expect(existsSync(victim)).toBe(false);
        expect((await lstat(pubPath)).isSymbolicLink()).toBe(true);
        // The key was never added on the strength of a sidecar we did not write.
        const addCalls = (await fake.calls()).filter((c) => c.bin === "ssh-add" && c.argv[0] !== "-l");
        expect(addCalls).toEqual([]);
    });

    it("a symlink at <key>.pub pointing at an EXISTING file is left alone (never truncated)", async () => {
        const other = join(fake.dir, "other-file");
        await writeFile(other, "PRECIOUS\n", { mode: 0o644 });
        await symlink(other, pubPath);
        await loadKeys([explicitRemote(keyPath, null)], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
            "ssh-keygen": [{ exit: 0, stdout: "256 SHA256:IIII c (ED25519)\n" }, { exit: 0, stdout: "x\n" }],
        }));
        expect(await readFile(other, "utf8")).toBe("PRECIOUS\n");
    });

    it("encrypted key with a missing .pub fails unattended, pointing at backupkit check", async () => {
        const { failures } = await loadKeys([explicitRemote(keyPath, { kind: "file", value: join(fake.dir, "p") })], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }],
            "ssh-keygen": [LOCKED],
        }));
        expect(failures.get("example")).toMatch(/is encrypted and has no .*\.pub sidecar; run "backupkit check"/);
        expect((await fake.calls()).filter((c) => c.bin === "ssh-add" && c.argv[0] !== "-l")).toEqual([]);
    });

    it("a key that needs a passphrase but configures none is an actionable per-remote failure", async () => {
        const { failures } = await loadKeys([explicitRemote(keyPath, null)], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }],
            "ssh-keygen": [LOCKED],
        }));
        expect(failures.get("example")).toMatch(/is encrypted but remote "example" configures no passphrase; add "passphrase"/);
    });

    // Every key that ssh-keygen could not read was called encrypted: people went
    // looking for a passphrase that a damaged file never had.
    it.each([
        ["no passphrase", null],
        ["a passphrase", { kind: "prompt", value: "" } as const],
    ])("a key that is damaged is called that, declared with %s", async (_label, passphrase) => {
        await writeFile(pubPath, "ssh-ed25519 IIII c\n", { mode: 0o644 });
        const { failures } = await loadKeys([explicitRemote(keyPath, passphrase)], deps(
            {
                "ssh-add": [{ exit: 0 }, { exit: 1 }],
                "ssh-keygen": [{ stdout: "256 SHA256:IIII c (ED25519)\n" }, { exit: 255, stderr: `Load key "${keyPath}": invalid format` }],
            },
            { hasTty: true },
        ));
        expect(failures.get("example")).toBe(`key ${keyPath} cannot be read: Load key "${keyPath}": invalid format`);
        // And nobody is asked for a passphrase it does not have.
        expect((await fake.calls()).filter((c) => c.bin === "ssh-add" && c.argv[0] !== "-l")).toEqual([]);
    });

    it("a declared passphrase that the key does not need is not asked for", async () => {
        await writeFile(pubPath, "ssh-ed25519 JJJJ c\n", { mode: 0o644 });
        const { failures } = await loadKeys([explicitRemote(keyPath, { kind: "prompt", value: "" })], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
            "ssh-keygen": [{ stdout: "256 SHA256:JJJJ c (ED25519)\n" }, { stdout: "ssh-ed25519 JJJJ c\n" }],
        }));
        expect(failures.size).toBe(0);
        expect((await fake.calls()).at(-1)).toMatchObject({ bin: "ssh-add", argv: [keyPath] });
    });

    // A service (launchd/systemd) has no terminal, so an encrypted key can
    // never be unlocked there - and unlike every other priming failure, no
    // later tick can fix it. It is therefore a FATAL startup error, not a
    // per-remote failure: the operator gets one message telling them to use an
    // unencrypted key or run `backupkit start` themselves.
    describe("serviceMode refuses passphrase-protected keys", () => {
        it.each([
            ["a prompt passphrase", { kind: "prompt", value: "" } as const],
            ["a file passphrase", { kind: "file", value: "/tmp/pass" } as const],
        ])("throws for %s, before any agent is started", async (_label, passphrase) => {
            await expect(
                loadKeys([explicitRemote(keyPath, passphrase)], deps({ "ssh-keygen": [LOCKED] }, { serviceMode: true })),
            ).rejects.toThrowError(/passphrase-protected keys are not supported.*backupkit start/s);
            // Only the key was looked at: the refusal precedes ensureAgent.
            expect((await fake.calls()).map((c) => c.bin)).toEqual(["ssh-keygen"]);
        });

        // One damaged file kept the service, and every other target with it,
        // from starting, under the name of a passphrase.
        it.each([
            ["a key that cannot be read", null, { exit: 255, stderr: 'Load key "/keys/my-passphrase-key": invalid format' }],
            ["a declared passphrase on a key without one", { kind: "file", value: "/tmp/pass" } as const, { stdout: "ssh-ed25519 KKKK c\n" }],
        ])("does not refuse the service for %s", async (_label, passphrase, probe) => {
            await writeFile(pubPath, "ssh-ed25519 KKKK c\n", { mode: 0o644 });
            const { failures } = await loadKeys([explicitRemote(keyPath, passphrase)], deps(
                { "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }], "ssh-keygen": [probe, { stdout: "256 SHA256:KKKK c (ED25519)\n" }, probe] },
                { serviceMode: true },
            ));
            expect([...failures.keys()]).toEqual("exit" in probe ? ["example"] : []);
        });

        it("throws for an ENCRYPTED key whose remote declares no passphrase", async () => {
            await expect(
                loadKeys(
                    [explicitRemote(keyPath, null)],
                    deps({ "ssh-keygen": [{ exit: 1, stderr: "incorrect passphrase supplied" }] }, { serviceMode: true }),
                ),
            ).rejects.toThrowError(/passphrase-protected keys are not supported/);
            expect((await fake.calls()).map((c) => c.bin)).toEqual(["ssh-keygen"]);
        });

        it("names every offending key and its remote", async () => {
            const error = await loadKeys(
                [explicitRemote(keyPath, { kind: "prompt", value: "" })],
                deps({ "ssh-keygen": [LOCKED] }, { serviceMode: true }),
            ).then(
                () => null,
                (e: unknown) => e as Error,
            );
            expect(error?.message).toContain(keyPath);
            expect(error?.message).toContain('remote "example"');
        });

        it("primes an unencrypted key normally - service mode changes nothing else", async () => {
            await writeFile(pubPath, "ssh-ed25519 SSSS c\n", { mode: 0o644 });
            const { sock, failures } = await loadKeys(
                [explicitRemote(keyPath, null)],
                deps(
                    {
                        "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
                        "ssh-keygen": [
                            { exit: 0, stdout: "ssh-ed25519 SSSS c\n" },
                            { exit: 0, stdout: "256 SHA256:SSSS c (ED25519)\n" },
                            { exit: 0, stdout: "ssh-ed25519 SSSS c\n" },
                        ],
                    },
                    { serviceMode: true },
                ),
            );
            expect(sock).toBe(agentSocketPath(runtimeDir));
            expect(failures.size).toBe(0);
        });

        it("an all-alias config starts nothing and never probes a key", async () => {
            const alias: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "box", alias: "box" };
            const { sock } = await loadKeys([alias], deps({}, { serviceMode: true }));
            expect(sock).toBeNull();
            expect(await fake.calls()).toEqual([]);
        });
    });

    // `backupkit start` exists to load EVERY key, so an encrypted key whose
    // remote forgot the "passphrase" declaration must still be promptable when
    // a human is at the terminal - the declaration cannot be a hoop that stops
    // the interactive path the service refusal points people at.
    describe("an undeclared encrypted key with a TTY", () => {
        it("prompts via ssh-add instead of failing on the missing declaration", async () => {
            await writeFile(pubPath, "ssh-ed25519 TTTT c\n", { mode: 0o644 });
            const { failures } = await loadKeys(
                [explicitRemote(keyPath, null)],
                deps(
                    {
                        "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
                        "ssh-keygen": [
                            { exit: 0, stdout: "256 SHA256:TTTT c (ED25519)\n" },
                            { exit: 1, stderr: "incorrect passphrase supplied" },
                        ],
                    },
                    { hasTty: true },
                ),
            );
            expect(failures.size).toBe(0);
            const addCalls = (await fake.calls()).filter((c) => c.bin === "ssh-add" && c.argv[0] !== "-l");
            expect(addCalls.map((c) => c.argv)).toEqual([[keyPath]]);
        });

        // ssh-keygen asked for the passphrase to write the .pub, and then
        // ssh-add asked for it again.
        it("takes a missing .pub from the agent, so that there is one prompt", async () => {
            const blob = Buffer.from("our public key");
            const print = `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
            const ours = `ssh-ed25519 ${blob.toString("base64")} us@here`;
            await loadKeys([explicitRemote(keyPath, null)], deps(
                {
                    "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }, { stdout: `ssh-ed25519 ${Buffer.from("another").toString("base64")} x\n${ours}\n` }],
                    "ssh-keygen": [LOCKED, { stdout: `256 ${print} us@here (ED25519)\n` }],
                },
                { hasTty: true },
            ));
            expect(await readFile(pubPath, "utf8")).toBe(`${ours}\n`);
            expect((await fake.calls()).map((c) => [c.bin, ...c.argv]).slice(2)).toEqual([
                ["ssh-keygen", "-y", "-P", "", "-f", keyPath],
                ["ssh-add", keyPath],
                ["ssh-keygen", "-lf", keyPath],
                ["ssh-add", "-L"],
            ]);
        });

        // This prompt was cut off after the time limit of a tool, 10 seconds.
        it("asks ssh-keygen for the .pub of an older key format, for as long as the person needs", async () => {
            await loadKeys([explicitRemote(keyPath, null)], deps(
                {
                    "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }, { stdout: "ssh-rsa AAAA x\n" }],
                    "ssh-keygen": [LOCKED, { exit: 255, stderr: "k is not a key file." }, { stdout: "ssh-rsa UUUU c\n", sleepMs: 7000 }],
                },
                { hasTty: true, timeoutMs: 6000 },
            ));
            expect(await readFile(pubPath, "utf8")).toBe("ssh-rsa UUUU c\n");
            // The plain `-y -f` form (no -P ""): ssh-keygen prompts on /dev/tty for that.
            expect((await fake.calls()).at(-1)?.argv).toEqual(["-y", "-f", keyPath]);
        });

        it("a stop ends the prompt: no key has failed, and the next one is not asked for", async () => {
            await writeFile(pubPath, "ssh-ed25519 VVVV c\n", { mode: 0o644 });
            const stop = new AbortController();
            const next = { ...explicitRemote(`${keyPath}2`, null), name: "next" } as ResolvedRemote;
            const pending = loadKeys(
                [explicitRemote(keyPath, { kind: "prompt", value: "" }), next],
                deps(
                    {
                        "ssh-add": [{ exit: 0 }, { exit: 1 }, { sleepMs: 60_000 }],
                        "ssh-keygen": [{ stdout: "256 SHA256:VVVV c (ED25519)\n" }, LOCKED],
                    },
                    { hasTty: true, signal: stop.signal },
                ),
            );
            await vi.waitFor(async () => expect((await fake.calls()).at(-1)?.argv).toEqual([keyPath]), { timeout: 20_000 });
            stop.abort();
            expect((await pending).failures.size).toBe(0);
            expect((await fake.calls()).at(-1)?.argv).toEqual([keyPath]);
        }, 30_000);
    });

    describe("an agent that does not answer", () => {
        const agent = { "ssh-add": [{ exit: 2 }], "ssh-agent": [{ exit: 1, stderr: "bind: boom" }] };

        it("fails only the remotes whose key needs it", async () => {
            const plain = { ...explicitRemote(`${keyPath}2`, null), name: "plain" } as ResolvedRemote;
            const alias: ResolvedRemote = { kind: "alias", restrictedShell: false, name: "nas", alias: "nas" };
            const { sock, failures } = await loadKeys(
                [explicitRemote(keyPath, { kind: "file", value: join(fake.dir, "p") }), plain, alias],
                deps({ ...agent, "ssh-keygen": [LOCKED, { exit: 0 }] }),
            );
            expect(sock).toBeNull();
            expect([...failures]).toEqual([["example", expect.stringMatching(/ssh-agent .*boom/)]]);
        });

        it("still leaves the refusal of a service to its caller", async () => {
            await expect(
                loadKeys([explicitRemote(keyPath, { kind: "file", value: join(fake.dir, "p") })], deps({ ...agent, "ssh-keygen": [LOCKED] }, { serviceMode: true })),
            ).rejects.toThrow(/passphrase/);
        });
    });

    describe("a key that the agent had, and lost", () => {
        it.each([{ kind: "prompt" as const, value: "" }, null])("is asked for at no terminal in the middle of a schedule: %o", async (passphrase) => {
            const { failures } = await loadKeys(
                [explicitRemote(keyPath, passphrase)],
                deps({ "ssh-add": [{ exit: 1 }], "ssh-keygen": [LOCKED] }, { hasTty: true, again: true }),
            );
            expect(failures.get("example")).toBe(`the ssh-agent no longer has the key ${keyPath}. Fix: run \`backupkit check\` in a terminal`);
            expect((await fake.calls()).filter((c) => c.bin === "ssh-add" && c.argv[0] !== "-l")).toEqual([]);
        });

        it("is loaded again when its passphrase is in a file", async () => {
            await writeFile(pubPath, "ssh-ed25519 WWWW c\n", { mode: 0o644 });
            const { failures } = await loadKeys(
                [explicitRemote(keyPath, { kind: "file", value: join(fake.dir, "p") })],
                deps(
                    { "ssh-add": [{ exit: 1 }, { exit: 1 }, { exit: 0 }], "ssh-keygen": [{ stdout: "256 SHA256:WWWW c (ED25519)\n" }, LOCKED] },
                    { hasTty: true, again: true },
                ),
            );
            expect(failures.size).toBe(0);
            expect((await fake.calls()).at(-1)?.argv).toEqual([keyPath]);
        });
    });

    // Ctrl-C reaches ssh-add as well, and it can be the first to end.
    describe("a tool that ended by Ctrl-C", () => {
        /** Load the key with an ssh-add, or an ssh-keygen, that ends by SIGINT where a person would type. */
        const interrupted = async (tool: "ssh-add" | "ssh-keygen", signal?: AbortSignal): Promise<Map<string, string>> => {
            await writeFile(join(fake.dir, tool), `#!/bin/sh\n[ "$1" = -l ] && exit 1\nkill -INT $$\n`);
            await chmod(join(fake.dir, tool), 0o755);
            const behaviors = { "ssh-add": [{ exit: 1 }], "ssh-keygen": [LOCKED] };
            return (await loadKeys([explicitRemote(keyPath, null)], deps(behaviors, { hasTty: true, signal }))).failures;
        };

        it.each(["ssh-add", "ssh-keygen"] as const)("is a stop that we are about to hear of, not a failure: %s", async (tool) => {
            const stop = new AbortController();
            setTimeout(() => stop.abort(), 1200);
            expect((await interrupted(tool, stop.signal)).size).toBe(0);
        });

        it("is a failure when nobody stops us", async () => {
            expect((await interrupted("ssh-add", new AbortController().signal)).get("example")).toMatch(/failed \(exit signal\)$/);
        });
    });

    it("the same with an empty passphrase in a file", async () => {
        const remote = explicitRemote(keyPath, { kind: "file", value: join(fake.dir, "p") });
        await writeFile(pubPath, "ssh-ed25519 VVVV c\n", { mode: 0o644 });
        const behaviors = { "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 1 }], "ssh-keygen": [{ stdout: "256 SHA256:VVVV c (ED25519)\n" }, LOCKED] };
        const { failures } = await loadKeys([remote], deps(behaviors));
        expect(failures.get("example")).toContain("failed (exit 1): it gave no reason - is the passphrase empty?");
    });

    // ssh-add takes an empty passphrase as giving up, and prints nothing.
    it("a prompt that ended without the key says where the reason is", async () => {
        const { failures } = await loadKeys([explicitRemote(keyPath, null)], deps({ "ssh-add": [{ exit: 1 }, { exit: 1 }], "ssh-keygen": [LOCKED] }, { hasTty: true }));
        expect(failures.get("example")).toContain(`ssh-add ${keyPath} failed (exit 1) - ssh-add says why above; if it does not, the passphrase was empty`);
    });

    it("dedupes remotes sharing one identityFile: the key is primed once", async () => {
        await writeFile(pubPath, "ssh-ed25519 EEEE c\n", { mode: 0o644 });
        const first = explicitRemote(keyPath, null);
        const second = { ...first, name: "other" } as ResolvedRemote;
        await loadKeys([first, second], deps({
            "ssh-add": [{ exit: 0 }, { exit: 1 }, { exit: 0 }],
            "ssh-keygen": [
                { exit: 0, stdout: "256 SHA256:EEEE c (ED25519)\n" },
                { exit: 0, stdout: "ssh-ed25519 EEEE c\n" },
            ],
        }));
        const addCalls = (await fake.calls()).filter((c) => c.bin === "ssh-add" && c.argv[0] !== "-l");
        expect(addCalls).toHaveLength(1);
    });
});

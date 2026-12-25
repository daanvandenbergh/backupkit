/**
 * `check` with a state directory on a disk that is full or read-only. The
 * filesystem call is mocked, so this is a file of its own.
 */

import { readdir, rm } from "node:fs/promises";

import { afterEach, expect, it, vi } from "vitest";

import { makeKit, type KitFixture } from "./fakes.js";

/** With what error the test file of `check` cannot be written, or null when it can. */
const refused = vi.hoisted(() => ({ code: null as string | null, asked: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return {
        ...real,
        writeFile: vi.fn(async (...args: Parameters<typeof real.writeFile>) => {
            if (String(args[0]).includes("/.check-")) {
                refused.asked += 1;
                if (refused.code !== null) {
                    throw Object.assign(new Error(`${refused.code}: refused`), { code: refused.code });
                }
            }
            return real.writeFile(...args);
        }),
    };
});

const fixtures: KitFixture[] = [];

afterEach(async () => {
    refused.code = null;
    refused.asked = 0;
    for (const { root } of fixtures.splice(0)) {
        await rm(root, { recursive: true, force: true });
    }
});

// Every run saved its backup, and no history of it: "ready", said `check`, and `status` had known nothing for weeks.
it.each(["ENOSPC", "EDQUOT", "EROFS"])("a state directory that takes no file fails the check (%s)", async (code) => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    refused.code = code;
    const { ok, errors } = await fixture.kit.check();
    expect([ok, errors]).toEqual([false, [expect.stringMatching(new RegExp(`^the state directory ${fixture.stateDir} cannot be written: ${code}`))]]);
});

it("another error is not taken for that, and a good one leaves nothing behind", async () => {
    const fixture = await makeKit();
    fixtures.push(fixture);
    for (const code of ["EACCES", null]) {
        refused.code = code;
        expect(await fixture.kit.check()).toMatchObject({ ok: true, errors: [] });
    }
    expect(refused.asked).toBe(2);
    expect((await readdir(fixture.stateDir)).filter((name) => name.startsWith(".check"))).toEqual([]);
});

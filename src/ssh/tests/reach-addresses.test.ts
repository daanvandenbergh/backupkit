/**
 * How long the reachability probe gives EACH address of a host with several.
 * The one probe test that mocks node:net: a hostname with a dead IPv6 address
 * and a slow IPv4 one cannot be conjured up on loopback.
 */

import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

import { reachRemote } from "../reach.js";

const { createConnection } = vi.hoisted(() => ({ createConnection: vi.fn() }));

vi.mock("node:net", async (original) => ({ ...(await original<typeof import("node:net")>()), createConnection }));

// Node's own default is 250-500 ms. On a link slower than that every address
// of a perfectly good server failed, the probe said "unreachable", and the
// daemon waited for ever.
it("gives an address half of the probe's budget, so the second one has its turn", async () => {
    createConnection.mockImplementation(() => {
        const socket = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn() });
        setImmediate(() => socket.emit("connect"));
        return socket;
    });
    const result = await reachRemote(
        { kind: "alias", name: "box", alias: "box", restrictedShell: false },
        { sshBin: "/nonexistent/ssh", endpoint: { host: "127.0.0.1", port: 22 }, probeTimeoutMs: 8000 },
    );
    expect(result.ok).toBe(true);
    expect(createConnection).toHaveBeenCalledWith(expect.objectContaining({ autoSelectFamilyAttemptTimeout: 4000 }));
});

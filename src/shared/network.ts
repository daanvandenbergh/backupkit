/**
 * The one "is this machine on a network at all?" check, read from the local
 * interface table - no probe, no packet, no dependency.
 *
 * It exists to keep an OFFLINE laptop from producing a night of alarming
 * logs. Without it every due target dialled its remote, burned three retries
 * and a 60 s timeout, and logged a failure that read exactly like a revoked
 * key - so a week of flaky Wi-Fi and a genuinely broken config were
 * indistinguishable at a glance.
 *
 * Deliberately one-sided: it can prove the machine is OFF the network, never
 * that a route to the archive exists. A captive portal, a dead uplink or a
 * powered-off backup server all still read as "connected" here, and the ssh
 * classifier stays the authority on what actually went wrong. That asymmetry
 * is the safety property - only a certainty is allowed to skip a backup.
 */

import { networkInterfaces } from "node:os";

/**
 * IPv6 link-local addresses, which every interface has, connected or not. Not
 * 169.254.x: a NAS on a direct cable has nothing else, and was never backed up to.
 */
const LINK_LOCAL = /^fe80:/i;

/** The shape this reads out of the interface table - one address entry. */
interface InterfaceAddress {
    /** The IPv4/IPv6 address as a string. */
    address: string;
    /** True for loopback and other host-internal interfaces. */
    internal: boolean;
}

/**
 * Whether this machine has any usable network interface: one that is not the
 * loopback and whose address is not IPv6 link-local. False means every
 * interface is loopback or link-local, i.e. nothing can be reached and there
 * is no point dialling.
 *
 * `interfaces` is the reader, injectable for tests ONLY. Testing this against
 * the live machine is what a first attempt did, and it failed the first time
 * the developer's Wi-Fi dropped mid-run - an assertion about the room the test
 * is running in, not about the code. The rule worth pinning is which addresses
 * count, and that needs fixtures.
 */
export function hasNetworkLink(interfaces: () => Record<string, InterfaceAddress[] | undefined> = networkInterfaces): boolean {
    for (const addresses of Object.values(interfaces())) {
        for (const address of addresses ?? []) {
            if (!address.internal && !LINK_LOCAL.test(address.address)) {
                return true;
            }
        }
    }
    return false;
}

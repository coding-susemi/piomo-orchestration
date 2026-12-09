// PatchSource-free inheritance test, added for senpi 2026.11.19-5.
//
// The shipped permission-decision.js now carries the cross-copy decision-session
// registry natively (@earendil-works/pi-realm-registry), so the old local Symbol
// delta is retired. This test reads the on-disk file directly, imports it as the
// parent engine copy, and imports one rewritten copy as the second (bundle) copy.
// It never calls patchSource, so a passing run proves the installed bytes alone
// provide the behavior.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.SENPI_TEST_ROOT;
assert.ok(root, "SENPI_TEST_ROOT must name the staged installed SDK");
const file = join(root, "dist/core/permission-decision.js");
const shipped = await readFile(file, "utf8");
assert.ok(
    shipped.includes('realmRegistry("@code-yeongyu/senpi/decision-sessions/v1"'),
    "shipped permission-decision.js must carry the native realm decision-session registry",
);
assert.ok(
    !shipped.includes('Symbol.for("senpi.permission-decision.liveSessions")'),
    "the retired local inheritance delta must be absent from the shipped bytes",
);

const parentModule = await import(pathToFileURL(file).href);
const registry = await import(pathToFileURL(join(root,
    "dist/core/extensions/builtin/permission-system/preset-registry.js")).href);
const turnOrigin = await import(pathToFileURL(join(root, "dist/core/turn-origin.js")).href);

const nodeModules = dirname(dirname(root));
const tempDir = await mkdtemp(join(tmpdir(), "senpi-permission-direct-"));
const linked = existsSync(nodeModules);
if (linked) await symlink(nodeModules, join(tempDir, "node_modules"), "junction");
const childFile = join(tempDir, "permission-decision-child.mjs");
const rewritten = shipped.replace(/from "([^"]+)"/g, (match, specifier) =>
    specifier.startsWith(".")
        ? `from "${new URL(specifier, pathToFileURL(file)).href}"`
        : match);
await writeFile(childFile, `${rewritten}\n// direct-read second copy\n`);
const childModule = await import(pathToFileURL(childFile).href);

after(async () => {
    if (linked) await unlink(join(tempDir, "node_modules")).catch(() => {});
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let serial = 0;
for (const scenario of [
    { name: "inherits local full access across bundle and SDK copies", parentMode: undefined, expected: undefined },
    { name: "inherits explicitly named full access", parentMode: "full-access", expected: "full-access" },
    { name: "retains explicitly named ask", parentMode: "ask", expected: "ask" },
    { name: "orphan child still asks", orphan: true, expected: "ask" },
    { name: "delegated child still asks before parent inheritance", delegated: true, parentMode: "full-access", expected: "ask" },
]) {
    test(scenario.name, async () => {
        const id = `direct-inheritance-${serial++}`;
        const manager = (child) => ({
            getSessionId: () => child ? `${id}-child` : id,
            getHeader: () => child ? { spawnedBy: { parentSessionId: id } } : {},
            getEntries: () => [],
        });
        const parent = manager(false);
        const child = manager(true);
        const session = (sessionManager, mode) => ({
            sessionManager, namedPreset: () => mode,
            launchFlagNamed: () => false, recordedPreset: () => undefined,
        });
        const bindAndRead = async () => {
            childModule.bindDecisionPreset(session(child));
            return registry.readDecisionPresetOverride(child);
        };
        try {
            if (!scenario.orphan) parentModule.bindDecisionPreset(session(parent, scenario.parentMode));
            const actual = scenario.delegated
                ? await turnOrigin.runInRecordScope("delegated", async () => {
                    turnOrigin.noteRunStart(child);
                    return bindAndRead();
                })
                : await bindAndRead();
            assert.equal(actual, scenario.expected);
        } finally {
            parentModule.releaseDecisionPreset(parent);
            childModule.releaseDecisionPreset(child);
        }
    });
}

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { patchSource } from "./patch.mjs";

const root = process.env.SENPI_TEST_ROOT;
assert.ok(root, "SENPI_TEST_ROOT must name the installed SDK");
const path = join(root, "dist/core/permission-decision.js");
const original = await readFile(path, "utf8");
const registry = await import(pathToFileURL(join(root,
    "dist/core/extensions/builtin/permission-system/preset-registry.js")).href);
const turnOrigin = await import(pathToFileURL(join(root, "dist/core/turn-origin.js")).href);
let serial = 0;

// 2026.11.19-5 imports a bare realm-registry package, which a data: URL cannot
// resolve. Materialize each copy as a real file beside a node_modules junction.
const nodeModules = dirname(dirname(root));
const tempDir = await mkdtemp(join(tmpdir(), "senpi-inheritance-test-"));
const linked = existsSync(nodeModules);
if (linked) await symlink(nodeModules, join(tempDir, "node_modules"), "junction");
after(async () => {
    if (linked) await unlink(join(tempDir, "node_modules")).catch(() => {});
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function copies() {
    const source = patchSource(original, "inheritance-sdk").source.replace(
        /from "([^"]+)"/g, (match, specifier) => specifier.startsWith(".")
            ? `from "${new URL(specifier, pathToFileURL(path)).href}"` : match);
    const modules = [];
    for (const copy of [1, 2]) {
        const file = join(tempDir, `permission-decision-copy-${copy}-${serial}.mjs`);
        await writeFile(file, `${source}\n// copy ${copy} run ${serial++}\n`);
        modules.push(await import(pathToFileURL(file).href));
    }
    return modules;
}

for (const scenario of [
    { name: "inherits local full access across bundle and SDK copies", parentMode: undefined, expected: undefined },
    { name: "inherits explicitly named full access", parentMode: "full-access", expected: "full-access" },
    { name: "retains explicitly named ask", parentMode: "ask", expected: "ask" },
    { name: "orphan child still asks", orphan: true, expected: "ask" },
    { name: "delegated child still asks before parent inheritance", delegated: true, parentMode: "full-access", expected: "ask" },
]) {
    test(scenario.name, async () => {
        const [parentModule, childModule] = await copies();
        const id = `inheritance-test-${serial}`;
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
            // 2026.11.19-5 records a delegated origin on the deciding turn itself
            // (turn-origin AsyncLocalStorage), not as a `delegated_origin` entry.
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

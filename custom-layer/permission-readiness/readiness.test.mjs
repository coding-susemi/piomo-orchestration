import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setImmediate } from "node:timers/promises";
import { patchSource } from "./patch.mjs";

const root = process.env.SENPI_TEST_ROOT;
assert.ok(root, "SENPI_TEST_ROOT must name the real installed SDK or a fixture");
const indexPath = join(root, "dist/core/extensions/builtin/permission-system/index.js");

async function loadExtension() {
    let source = await readFile(indexPath, "utf8");
    if (!process.env.PERMISSION_BASELINE) source = patchSource(source, "sdk").source;
    // Use the actual extension and its real dependencies, without editing the installed files.
    source = source.replace(/from "([^"]+)"/g, (match, specifier) =>
        specifier.startsWith(".")
            ? `from "${new URL(specifier, pathToFileURL(indexPath)).href}"`
            : match);
    return (await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))).default;
}

const extension = await loadExtension();
const identityHost = await import(pathToFileURL(join(root, "dist/core/extensions/builtin/permission-system/path-identity-host.js")).href);
after(async () => {
    await identityHost.sharedPathIdentityResolver().close();
});

for (const scenario of [
    { name: "asks once after asynchronous path identity and returns allowed", rule: "ask", ui: true, choice: "Allow once", blocked: false, prompts: 1 },
    { name: "returns a refusal after asynchronous identity with no UI", rule: "ask", ui: false, choice: "Deny", blocked: true, prompts: 0 },
    { name: "preserves an explicit deny without prompting", rule: "deny", ui: true, choice: "Allow once", blocked: true, prompts: 0 },
    { name: "preserves an explicit allow without prompting", rule: "allow", ui: true, choice: "Deny", blocked: false, prompts: 0 },
]) {
    test(scenario.name, { timeout: 15000 }, async () => {
        const dir = await mkdtemp(join(tmpdir(), "permission-readiness-"));
        const cwd = join(dir, "project");
        const agentDir = join(dir, "agent");
        await mkdir(cwd);
        await mkdir(agentDir);
        const target = join(cwd, "sample.md").replaceAll("\\", "/");
        await writeFile(target, "readable\n");
        await writeFile(join(agentDir, "settings.json"), JSON.stringify({
            permissionPreset: "ask",
            permission: { read: { [target]: scenario.rule } },
        }));
        const handlers = new Map();
        const listeners = new Map();
        let prompts = 0;
        let asked;
        const askedPromise = new Promise(resolve => { asked = resolve; });
        const events = {
            on(name, handler) {
                const group = listeners.get(name) ?? new Set();
                listeners.set(name, group);
                group.add(handler);
                return () => group.delete(handler);
            },
            emit(name, value) {
                for (const handler of listeners.get(name) ?? []) handler(value);
                if (name === "permission_asked") asked();
            },
        };
        const pi = {
            on: (name, handler) => handlers.set(name, handler),
            registerFlag() {},
            getFlag: () => undefined,
            getAllTools: () => [{ name: "read" }],
            getActiveTools: () => ["read"],
            setActiveTools() {},
            events,
        };
        const ctx = {
            cwd, agentDir, hasUI: scenario.ui,
            ui: { select: async () => { prompts++; return scenario.choice; } },
        };
        let call;
        let settled = false;
        try {
            extension(pi);
            call = handlers.get("tool_call")({
                type: "tool_call", toolName: "read", toolCallId: "read-1",
                input: { path: target, offset: 1, limit: 1 },
            }, ctx).then(result => { settled = true; return result; });
            if (scenario.rule === "ask") {
                // Wait for actual registration, then drain its continuation microtasks, not a timer.
                await askedPromise;
                await setImmediate();
                if (scenario.ui) assert.equal(prompts, 1, "registered ask must open its prompt");
                else assert.equal(settled, true, "headless ask must refuse instead of waiting forever");
            }
            const result = await call;
            assert.equal(result?.block === true, scenario.blocked);
            assert.equal(prompts, scenario.prompts);
            assert.equal(listeners.get("permission_asked")?.size ?? 0, 0, "readiness subscription is released");
        } finally {
            if (handlers.has("session_shutdown")) {
                await handlers.get("session_shutdown")({}, ctx);
            }
            if (call) await call;
            await rm(dir, { recursive: true });
        }
    });
}

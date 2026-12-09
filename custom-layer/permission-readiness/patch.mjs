import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const helper = `
// Managed permission-readiness delta: do not inspect pending before async admission.
async function permissionRequestIsPending(pi, service, request, resultPromise) {
    if (service.list().some(entry => entry.id === request.id)) return true;
    let registered;
    const ready = new Promise(resolve => { registered = resolve; });
    const off = pi.events.on("permission_asked", entry => {
        if (entry.id === request.id && entry.sessionID === request.sessionID) registered();
    });
    try {
        await Promise.race([ready, resultPromise]);
        return service.list().some(entry => entry.id === request.id);
    } finally {
        off();
    }
}
`;

export class PatchAnchorError extends Error {}

export function patchSource(source, flavor) {
    if (flavor === "inheritance-sdk" || flavor === "inheritance-bundle") {
        // 2026.11.19-5 ships the cross-copy decision-session registry natively through
        // @earendil-works/pi-realm-registry; the local Symbol delta is no longer needed.
        const nativeRegistry = 'realmRegistry("@code-yeongyu/senpi/decision-sessions/v1"';
        if (source.includes(nativeRegistry)) return { source, state: "already-applied" };
        const marker = 'globalThis[Symbol.for("senpi.permission-decision.liveSessions")]';
        if (source.includes(marker)) return { source, state: "already-applied" };
        const anchor = flavor === "inheritance-sdk"
            ? "const liveSessions = new Map();"
            : "var liveSessions=new Map;";
        if (source.split(anchor).length !== 2) {
            throw new PatchAnchorError(`Expected one ${flavor} registry anchor`);
        }
        const replacement = flavor === "inheritance-sdk"
            ? `const liveSessions = ${marker} ??= new Map();`
            : `var liveSessions=${marker}??=new Map;`;
        return { source: source.replace(anchor, replacement), state: "candidate" };
    }
    if (source.includes("async function permissionRequestIsPending(")) {
        return { source, state: "already-applied" };
    }
    const anchor = flavor === "sdk"
        ? "const isPending = activeService.list().some((pendingRequest) => pendingRequest.id === request.id);"
        : "if(!activeService.list().some(pendingRequest=>pendingRequest.id===request" + (flavor === "worker" ? "3" : "2") + ".id))";
    if (source.split(anchor).length !== 2) {
        throw new PatchAnchorError(`Expected one ${flavor} permission readiness anchor`);
    }
    const replacement = flavor === "sdk"
        ? "const isPending = await permissionRequestIsPending(pi, activeService, request, askResultPromise);"
        : "if(!await permissionRequestIsPending(pi,activeService,request" + (flavor === "worker" ? "3" : "2") + ",askResultPromise))";
    return { source: helper + source.replace(anchor, replacement), state: "candidate" };
}

const targets = [
    ["dist/core/extensions/builtin/permission-system/index.js", "sdk"],
    ["dist/bundle/chunks/chunk-TKWH62JR.js", "bundle"],
    ["dist/bundle/chunks/session-worker.js", "worker"],
    ["dist/core/permission-decision.js", "inheritance-sdk"],
];
const sha = value => createHash("sha256").update(value).digest("hex");

export async function main(args) {
    const rootIndex = args.indexOf("--senpi-root");
    if (rootIndex < 0 || !args[rootIndex + 1]) {
        throw new PatchAnchorError("--senpi-root <installed-or-fixture-root> is required");
    }
    const root = resolve(args[rootIndex + 1]);
    const apply = args.includes("--apply");
    // Compute every candidate before writing anything; an unfamiliar build is refused.
    const candidates = await Promise.all(targets.map(async ([relative, flavor]) => {
        const path = join(root, relative);
        const bytes = await readFile(path);
        const candidate = patchSource(bytes.toString("utf8"), flavor);
        return { path, bytes, candidate };
    }));
    for (const item of candidates) {
        if (apply && item.candidate.state !== "already-applied") {
            if (sha(await readFile(item.path)) !== sha(item.bytes)) {
                throw new PatchAnchorError(`File changed during admission: ${item.path}`);
            }
            await writeFile(item.path + ".bak-permission-readiness", item.bytes, { flag: "wx" });
            await writeFile(item.path, item.candidate.source);
        }
        console.log(JSON.stringify({
            path: item.path,
            state: item.candidate.state,
            applied: apply,
            before: sha(item.bytes),
            after: sha(item.candidate.source),
        }));
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    await main(process.argv.slice(2));
}

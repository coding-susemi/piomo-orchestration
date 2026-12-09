import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { qualification } from "./support.mjs";

export async function nativeTools(root) {
  const omoPath = join(root, "plugin/extensions/omo.js");
  await writeFile(omoPath, await readFile(join(qualification.paths.P, "plugin/extensions/omo.js")), { flag: "wx" });
  await writeFile(join(root, "plugin/extensions/assets.generated.json"),
    await readFile(join(qualification.paths.P, "plugin/extensions/assets.generated.json")), { flag: "wx" });
  const entryPath = join(root, "plugin/extensions/lsp-entry.js");
  await writeFile(entryPath,
    'import {omoSenpiComponents} from "./omo.js";\n' +
    'export default function(pi){const component=omoSenpiComponents.find(c=>c.name==="lsp");' +
    'if(!component)throw Error("Packaged LSP component absent");' +
    'component.register(pi,{config:{getFlag:name=>pi.getFlag(name)},' +
    'logger:{warn:console.error,error:console.error,info:console.error}});}\n', { flag: "wx" });
  const { loadExtensions } = await import(pathToFileURL(join(qualification.paths.S, "dist/core/extensions/loader.js")).href);
  const loaded = await loadExtensions([entryPath], root);
  if (loaded.errors.length || loaded.extensions.length !== 1) {
    throw new Error(`Native extension loader failed: ${JSON.stringify(loaded.errors)}`);
  }
  return {
    registered: [...loaded.extensions[0].tools.values()],
    sourcePath: omoPath, entryPath, loaded,
  };
}

export async function nativeRegistry(root, parsed) {
  const { createAllToolDefinitions } = await import(pathToFileURL(join(qualification.paths.S, "dist/core/tools/index.js")).href);
  const { buildToolRegistry } = await import(pathToFileURL(join(qualification.paths.S, "dist/core/runtime/bootstrap.js")).href);
  const { createMonitorTool } = await import(pathToFileURL(join(qualification.paths.S, "dist/core/extensions/builtin/terminal/tools/monitor.js")).href);
  const { createKillBashTool } = await import(pathToFileURL(join(qualification.paths.S, "dist/core/extensions/builtin/terminal/tools/kill-bash.js")).href);
  const packaged = await nativeTools(root);
  const registered = [...packaged.registered, ...[createMonitorTool({}), createKillBashTool({})]
    .map((definition) => ({ definition, sourceInfo: { source: "extension", path: packaged.sourcePath } }))];
  const base = createAllToolDefinitions(root);
  const runner = { getAllRegisteredTools: () => registered };
  const result = buildToolRegistry({
    allowedToolNames: parsed?.tools ? new Set(parsed.tools) : undefined,
    excludedToolNames: parsed?.excludeTools ? new Set(parsed.excludeTools) : undefined,
    baseToolDefinitions: new Map(Object.entries(base)),
    runner, createToolContext: () => ({ cwd: root }),
  });
  return { ...result, entryPath: packaged.entryPath,
    inventory: [...new Set([...Object.keys(base), ...registered.map((tool) => tool.definition.name)])] };
}

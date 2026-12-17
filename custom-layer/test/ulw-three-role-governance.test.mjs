// Isolated governance tests for multi-tree row.trees verification and candidate-row checks.
// All fixtures live under os.tmpdir() and are removed in finally; live H/agent is never touched.
//
//   node --test --test-isolation=none custom-layer/test/ulw-three-role-governance.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeRows, sha256File, treeHash } from "../check-patches.mjs";

const CHECKER = fileURLToPath(new URL("../check-patches.mjs", import.meta.url));
const OVERLAY = fileURLToPath(new URL("../ulw-three-role-skills/overlay.mjs", import.meta.url));
const P_WT = "C:/Users/USER/orca/projects/piomo-primary-agents-wt/three-role-atlas";
const P_WT_DIST = path.join(P_WT, "dist");
const RECEIPT_FILE = ".ulw-three-role-overlay-receipt.json";

function collectFileHashes(rootDir) {
  const hashes = Object.create(null);
  const visit = (abs, relDir) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const child = path.join(abs, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      if (fs.statSync(child).isDirectory()) visit(child, rel);
      else hashes[rel] = sha256File(child);
    }
  };
  visit(rootDir, "");
  return hashes;
}

function flipFirstByte(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length > 0, `expected non-empty file: ${filePath}`);
  buf[0] ^= 0x01;
  fs.writeFileSync(filePath, buf);
}

function runNode(scriptPath, args, env = process.env) {
  return spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8", timeout: 60000, env });
}

function stageCandidateFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ulw-three-role-gov-"));
  const builtDir = path.join(tmp, "built");
  const agentDir = path.join(tmp, "agent");
  const skillsDir = path.join(agentDir, "skills");
  const genDir = path.join(agentDir, "primary-agents", "integration", "generation-000009");
  const extDir = path.join(agentDir, "extensions");

  assert.equal(runNode(OVERLAY, ["--build", builtDir, "--json"]).status, 0);
  assert.equal(runNode(OVERLAY, ["--apply", "--target", skillsDir, "--json"]).status, 0);

  fs.mkdirSync(extDir, { recursive: true });
  fs.cpSync(P_WT_DIST, genDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "primary-agents", "integration", "current.json"),
    JSON.stringify({
      generation: "generation-000009",
      installed_at: new Date().toISOString(),
      entry: "extension.js",
      sha256: collectFileHashes(genDir),
    }),
  );
  fs.writeFileSync(
    path.join(extDir, "omo-primary-agents.js"),
    "// managed by omo-primary-agents\nexport { default } from '../primary-agents/integration/generation-000009/extension.js';\n",
  );
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [] }));

  const ledgerPath = path.join(tmp, "PATCHES.md");
  fs.writeFileSync(
    ledgerPath,
    "| name | state |\n| --- | --- |\n| `omo-primary-agents` | local-commit |\n| `ulw-three-role-skills` | local-commit |\n",
  );

  const candidateFile = path.join(tmp, "candidate-rows.json");
  fs.writeFileSync(
    candidateFile,
    JSON.stringify({
      replace: true,
      ledgerPath,
      rows: [
        {
          name: "omo-primary-agents",
          kind: "integration",
          hint: "local-commit",
          location: "piomo-primary-agents (candidate generation-000009)",
          repoPath: P_WT,
          sourcePaths: ["."],
          integration: {
            shim: "omo-primary-agents.js",
            product: "primary-agents",
            current: "primary-agents/integration/current.json",
            candidateDist: P_WT_DIST,
          },
          discover: [path.join(extDir, "omo-primary-agents.js")],
          installed: [],
        },
        {
          name: "ulw-three-role-skills",
          kind: "overlay",
          hint: "local-commit",
          location: "custom-layer/ulw-three-role-skills",
          trees: ["ulw-plan", "ulw-execute"].map((skill) => ({
            label: skill,
            src: path.join(builtDir, skill),
            dst: path.join(skillsDir, skill),
            ignore: [RECEIPT_FILE],
          })),
          installed: [],
        },
      ],
    }),
  );

  const runChecker = (...args) =>
    runNode(CHECKER, args, {
      ...process.env,
      OMO_CHECK_AGENT_DIR: agentDir,
      OMO_CHECK_CANDIDATE_ROWS_FILE: candidateFile,
    });

  return { builtDir, skillsDir, runChecker, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

test("happy multi-tree candidate check reports ok for omo-primary-agents and 25-file ulw-three-role-skills", () => {
  const fx = stageCandidateFixture();
  try {
    const res = fx.runChecker("--strict", "--json");
    assert.notEqual(res.status, 1, res.stdout || res.stderr);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.schema, "omo-check-patches/1");
    assert.deepEqual(doc.verdict.failures, []);
    assert.deepEqual(doc.discovery.unledgered, []);

    const primary = doc.rows.find((row) => row.name === "omo-primary-agents");
    const skills = doc.rows.find((row) => row.name === "ulw-three-role-skills");
    assert.equal(primary?.status, "ok");
    assert.ok(primary.installed.length >= 5 && primary.installed.every((item) => item.status === "ok"));

    assert.equal(skills?.status, "ok");
    assert.deepEqual(skills.installed.map((item) => item.label), ["ulw-plan (tree)", "ulw-execute (tree)"]);
    assert.ok(skills.installed.every((item) => item.status === "ok"));
    assert.equal(skills.installed[0].files, 25);
    assert.equal(skills.installed[0].actual, "25/25 files match");
    assert.equal(skills.installed[1].files, 1);
    assert.equal(skills.installed[1].actual, "1/1 files match");

    const builtHashes = collectFileHashes(path.join(fx.builtDir, "ulw-plan"));
    const installedHashes = collectFileHashes(path.join(fx.skillsDir, "ulw-plan"));
    delete installedHashes[RECEIPT_FILE];
    assert.equal(Object.keys(builtHashes).length, 25);
    assert.deepEqual(installedHashes, builtHashes);
  } finally {
    fx.cleanup();
  }
});

test("1-byte drift in ulw-plan/scripts/execution-plan.mjs or ambiguity.mjs fails strict check (exit 1) and names exact path", () => {
  for (const rel of ["ulw-plan/scripts/execution-plan.mjs", "ulw-plan/scripts/ambiguity.mjs"]) {
    const fx = stageCandidateFixture();
    try {
      flipFirstByte(path.join(fx.skillsDir, ...rel.split("/")));
      const res = fx.runChecker("--strict", "--json");
      assert.equal(res.status, 1, res.stdout);
      const doc = JSON.parse(res.stdout);
      assert.equal(doc.verdict.verdict, "fail");

      const primary = doc.rows.find((row) => row.name === "omo-primary-agents");
      const skills = doc.rows.find((row) => row.name === "ulw-three-role-skills");
      assert.equal(primary.status, "ok");
      assert.equal(skills.status, "drift");
      const driftItem = skills.installed.find((item) => item.status === "drift" && item.label === rel);
      assert.ok(driftItem && driftItem.actual !== driftItem.expected, `expected SHA-256 drift for ${rel}`);
      assert.ok(skills.installed.some((item) => item.status === "ok" && item.label === "ulw-execute (tree)"));
      assert.ok(doc.verdict.failures.some((line) => line.includes(rel)));
    } finally {
      fx.cleanup();
    }
  }
});

test("row.trees catches missing file and extra unmanaged file in ulw-execute alongside drift in ulw-plan", () => {
  const fx = stageCandidateFixture();
  try {
    flipFirstByte(path.join(fx.skillsDir, "ulw-plan", "SKILL.md"));
    fs.rmSync(path.join(fx.skillsDir, "ulw-execute", "SKILL.md"));
    fs.writeFileSync(path.join(fx.skillsDir, "ulw-execute", "unmanaged-extra.txt"), "stray\n");

    const res = fx.runChecker("--strict", "--json");
    assert.equal(res.status, 1, res.stdout);
    const doc = JSON.parse(res.stdout);
    const skills = doc.rows.find((row) => row.name === "ulw-three-role-skills");
    assert.equal(skills.status, "missing");

    const byLabel = new Map(skills.installed.map((item) => [item.label, item.status]));
    assert.equal(byLabel.get("ulw-plan/SKILL.md"), "drift");
    assert.equal(byLabel.get("ulw-execute/SKILL.md"), "missing");
    assert.equal(byLabel.get("ulw-execute/unmanaged-extra.txt (extra)"), "drift");
    for (const token of ["ulw-plan/SKILL.md", "ulw-execute/SKILL.md", "ulw-execute/unmanaged-extra.txt (extra)"]) {
      assert.ok(doc.verdict.failures.some((line) => line.includes(token)), `missing failure for ${token}`);
    }
  } finally {
    fx.cleanup();
  }
});

test("single row.tree remains backward-compatible and live registry rows reflect cutover while preserving 5.1.81 rows", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ulw-single-tree-"));
  try {
    const agentDir = path.join(tmp, "agent");
    const treeDir = path.join(agentDir, "extensions", "sample-tree");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.writeFileSync(path.join(treeDir, "index.js"), "export default 1;\n");
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [] }));

    const ledgerPath = path.join(tmp, "PATCHES.md");
    fs.writeFileSync(ledgerPath, "| name | state |\n| --- | --- |\n| `sample-tree` | external |\n");
    const candidateFile = path.join(tmp, "candidate.json");
    fs.writeFileSync(
      candidateFile,
      JSON.stringify({
        replace: true,
        ledgerPath,
        rows: [{
          name: "sample-tree",
          kind: "external",
          hint: "external",
          location: "agent/extensions/sample-tree",
          tree: { path: treeDir, expected: treeHash(treeDir).hash },
          discover: [treeDir],
          installed: [],
        }],
      }),
    );

    const env = { ...process.env, OMO_CHECK_AGENT_DIR: agentDir, OMO_CHECK_CANDIDATE_ROWS_FILE: candidateFile };
    const passRes = runNode(CHECKER, ["--strict", "--json"], env);
    assert.equal(passRes.status, 0, passRes.stdout);
    assert.equal(JSON.parse(passRes.stdout).rows[0].status, "ok");

    const parsedCandidate = JSON.parse(fs.readFileSync(candidateFile, "utf8"));
    parsedCandidate.rows[0].manual = ["manual check preserves exit 3"];
    fs.writeFileSync(candidateFile, JSON.stringify(parsedCandidate));
    const manualRes = runNode(CHECKER, ["--strict", "--json"], env);
    assert.equal(manualRes.status, 3, manualRes.stdout);
    assert.equal(JSON.parse(manualRes.stdout).verdict.verdict, "incomplete");

    flipFirstByte(path.join(treeDir, "index.js"));
    const failRes = runNode(CHECKER, ["--strict", "--json"], env);
    assert.equal(failRes.status, 1, failRes.stdout);
    assert.equal(JSON.parse(failRes.stdout).rows[0].status, "drift");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const liveRows = makeRows();
  const skillsRow = liveRows.find((row) => row.name === "ulw-three-role-skills");
  assert.ok(skillsRow, "expected live ulw-three-role-skills row after Todo 8 cutover");
  assert.deepEqual(skillsRow.trees.map((t) => t.label), ["ulw-plan", "ulw-execute"]);
  assert.ok(skillsRow.trees.every((t) => t.ignore.includes(RECEIPT_FILE)));
  assert.equal(skillsRow.sourceFiles.length, 27);
  assert.ok(skillsRow.sourceFiles.every((file) => fs.existsSync(file)), "all registered sourceFiles must exist");
  for (const suffix of ["pre-convergence.md", "seed-contract.md", "intent-unclear.md", "ambiguity.mjs", "seed.mjs", "retire-jsonc.mjs", "retire-legacy-ouroboros.mjs"]) {
    assert.ok(skillsRow.sourceFiles.some((file) => file.endsWith(suffix)), `missing sourceFile ${suffix}`);
  }
  const primary = liveRows.find((row) => row.name === "omo-primary-agents");
  assert.match(primary.integration.candidateDist, /piomo-primary-agents\/dist$/);
  const launcher = liveRows.find((row) => row.name === "stable-500-launcher");
  assert.ok(launcher.installed.some((item) => item.path.includes("memory-rollback-5.1.81")));
});

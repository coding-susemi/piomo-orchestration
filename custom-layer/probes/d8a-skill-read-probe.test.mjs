import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { probeSkillRead } from './d8a-skill-read-probe.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'skill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'skill');
  const sibling = root + '-extra';
  mkdirSync(join(root, 'references'), { recursive: true });
  mkdirSync(sibling);
  const path = join(root, 'references', 'ref.md');
  writeFileSync(path, 'reference');
  writeFileSync(join(sibling, 'ref.md'), 'external');
  return {
    skill: { root, installed: true, trusted: true, advertised: true },
    request: { path, tool: 'read', policy: 'default' }, sibling
  };
}

test('D8a: read installed advertised references only, preserving explicit policy', t => {
  const { skill, request, sibling } = fixture(t);
  assert.equal(probeSkillRead(skill, request).toString(), 'reference');
  for (const flag of ['trusted', 'advertised', 'installed']) {
    assert.equal(probeSkillRead({ ...skill, [flag]: false }, request), undefined);
  }
  for (const patch of [
    { path: join(sibling, 'ref.md') }, { path: request.path + ':stream' },
    { policy: 'ask' }, { policy: 'deny' }, { tool: 'edit' }, { tool: 'write' }
  ]) assert.equal(probeSkillRead(skill, { ...request, ...patch }), undefined);
});

test('edge: NTFS junction outside advertised root is refused', t => {
  const { skill, request, sibling } = fixture(t);
  const link = join(skill.root, 'redirect');
  symlinkSync(sibling, link, 'junction');
  assert.equal(probeSkillRead(skill, { ...request, path: join(link, 'ref.md') }), undefined);
});

import { closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

// Offline contract probe, not a replacement for the host's permission engine.
export function probeSkillRead(skill, request) {
  if (skill.trusted !== true || skill.installed !== true || skill.advertised !== true ||
      request.tool !== 'read' || request.policy !== 'default') return;
  const file = request.path;
  if (typeof file !== 'string' || !isAbsolute(file) || /^(?:[\\/]{2})/.test(file) ||
      file.replace(/^[a-z]:[\\/]/i, '').includes(':') || file.includes('\0')) return;

  const root = realpathSync.native(skill.root);
  const target = realpathSync.native(file);
  const child = relative(root, target);
  if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) return;
  const before = statSync(target, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) return;
  const fd = openSync(target, 'r');
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.nlink !== 1n || realpathSync.native(file) !== target) return;
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

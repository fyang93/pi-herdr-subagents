import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

type Resources = Record<string, { models?: string[] }>;
export const nativeTargets = new Set(['claude', 'codex', 'opencode', 'agy']);
type Config = { harnesses?: Resources; trustedProjects?: Record<string, string> };
const filename = 'herdr-delegation.json';
const home = homedir();
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const name = /^[a-z][a-z0-9_-]{0,63}$/;
const model = /^[\w][\w./:@+-]{0,255}$/;

function read(path: string, global: boolean): { data: Config; hash: string } {
  const invalid = () => { throw new Error(global ? 'invalid_global_config' : 'invalid_project_config'); };
  // lstat on the file alone would follow a linked .agents directory into a repository.
  const dir = lstatSync(dirname(path), { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) invalid();
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { data: {}, hash: '' };
  if (!stat.isFile() || stat.size > 65536) invalid();
  const bytes = readFileSync(path);
  let data;
  try { data = JSON.parse(bytes.toString()); } catch { return invalid(); }
  if (!object(data) || Object.keys(data).some(k => k !== 'harnesses' && !(global && k === 'trustedProjects'))) return invalid();
  const { harnesses, trustedProjects } = data;
  if (trustedProjects !== undefined && (!object(trustedProjects) ||
    Object.values(trustedProjects).some(v => typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)))) invalid();
  if (harnesses !== undefined) {
    if (!object(harnesses)) return invalid();
    for (const [kind, entry] of Object.entries(harnesses)) {
      if (!name.test(kind) || !object(entry) || Object.keys(entry).some(k => k !== 'models')) return invalid();
      const { models } = entry;
      if (models !== undefined && (!Array.isArray(models) || !models.length ||
        new Set(models).size !== models.length || models.some(id => typeof id !== 'string' || !model.test(id) ||
          (['pi', 'opencode'].includes(kind) && !/^[^/]+\/.+/.test(id))))) invalid();
    }
  }
  return { data: data as Config, hash: createHash('sha256').update(bytes).digest('hex') };
}

function projectRoot() {
  const cwd = process.cwd();
  for (let dir = cwd; dir !== home && dir !== dirname(dir); dir = dirname(dir)) {
    const git = join(dir, '.git');
    if (existsSync(join(git, 'HEAD')) || lstatSync(git, { throwIfNoEntry: false })?.isFile()) return dir;
  }
  return cwd;
}

export function configuration() {
  const root = projectRoot();
  const global = join(home, '.agents', filename);
  const project = join(root, '.agents', filename);
  const { data } = read(global, true);
  const base = data.harnesses ?? { pi: {} };
  const local = global === project ? undefined : read(project, false);
  const selected = local?.data.harnesses ?? base;
  const harnesses: Resources = Object.create(null);
  let expands = false;
  for (const [kind, entry] of Object.entries(selected)) {
    const inherited = Object.hasOwn(base, kind) ? base[kind].models : undefined;
    if (!Object.hasOwn(base, kind) || entry.models?.some(id => !inherited?.includes(id))) expands = true;
    // Omission inherits the allowlist; it never re-enables a disallowed CLI default.
    const models = entry.models ?? inherited;
    harnesses[kind] = models ? { models } : {};
  }
  const pending = expands && local && data.trustedProjects?.[root] !== local.hash
    ? { root, sha256: local.hash } : undefined;
  return { global, project, harnesses, pending };
}

export function authorize(kind: string, requested?: string) {
  const { harnesses, pending } = configuration();
  if (pending) throw new Error('project_approval_required');
  if (!Object.hasOwn(harnesses, kind)) throw new Error('target_disabled');
  const { models } = harnesses[kind];
  if (requested !== undefined && !models?.includes(requested)) throw new Error('model_not_allowed');
  if (models && !requested && models.length !== 1) throw new Error('model_required');
  return requested ?? models?.[0];
}

export function resourceHelp(resources: Resources) {
  const lines = [];
  for (const [kind, { models }] of Object.entries(resources)) {
    if (nativeTargets.has(kind)) lines.push('--kind ' + kind + ': synchronous run/batch only.');
    else if (kind !== 'pi') lines.push(kind + ': native only; see references/native.md.');
    if (models) lines.push(kind + ' allowed models (select with --model ID): ' + models.join(', '));
  }
  return lines.length ? '\n' + lines.join('\n') : '';
}

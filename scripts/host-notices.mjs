// The licence notices of what is built into `mindal-host`, for the installers: the crates as cargo
// resolves them for the target, each with the licence file that comes with it, and what cargo does
// not know, from host/licenses/: libghostty-vt with the libraries inside it, Rust's own library and,
// on Linux, the C library.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const NOTICES_FILE = 'mindal-host-licenses.txt';

const byName = (one, other) => (one < other ? -1 : 1);

/** The packages of `cargo metadata` that are built into the program: not what only runs during the build. */
export function builtIn({ packages, resolve }) {
  const byId = new Map(packages.map((found) => [found.id, found]));
  const nodes = new Map(resolve.nodes.map((node) => [node.id, node]));
  const seen = new Set();
  const visit = (id) => {
    const isMacro = byId.get(id).targets.some((target) => target.kind.includes('proc-macro'));
    if (seen.has(id) || isMacro) return;
    seen.add(id);
    for (const { pkg, dep_kinds: kinds } of nodes.get(id).deps) if (kinds.some(({ kind }) => kind === null)) visit(pkg);
  };
  visit(resolve.root);
  seen.delete(resolve.root);
  return [...seen].map((id) => byId.get(id)).sort((one, other) => byName(one.name, other.name));
}

/** The notice of a crate: of several licences to choose from the MIT one, else all that it brings. */
export function crateNotice({ name, version, license, authors, manifest_path: manifest }) {
  const folder = dirname(manifest);
  const files = readdirSync(folder).filter((file) => /^(licen[cs]e|copying|copyright|unlicense|notice)/i.test(file)).sort(byName);
  const mit = /\bAND\b/.test(license ?? '') ? [] : files.filter((file) => /mit/i.test(file));
  const chosen = mit.length > 0 ? [...mit, ...files.filter((file) => /^notice/i.test(file))] : files;
  if (chosen.length === 0) throw new Error(`the crate ${name} ${version} (${license ?? 'no licence given'}) brings no licence file: its notice is missing`);
  const by = authors.length > 0 ? `Authors: ${authors.join(', ')}\n\n` : '';
  return { title: `${name} ${version}`, text: by + chosen.map((file) => readFileSync(join(folder, file), 'utf8').trim()).join('\n\n') };
}

/** All notices as one text. `library`: the version of libghostty-vt; `target`: the Rust target. */
export function hostNotices({ host, cargo, env, target, library, version }) {
  const args = ['metadata', '--locked', '--offline', '--format-version', '1', '--filter-platform', target];
  const { status, stdout, stderr } = spawnSync(cargo, args, { cwd: host, env, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (status !== 0) throw new Error(`cargo metadata failed: ${stderr}`);
  const read = (title, ...path) => ({ title, text: readFileSync(join(host, 'licenses', ...path), 'utf8').trim() });
  // A folder for each version: another one may bring other libraries.
  const name = `libghostty-vt-${library}`;
  const inside = readdirSync(join(host, 'licenses', name)).filter((file) => file !== 'libghostty-vt.txt').sort(byName);
  const notices = [
    read(`libghostty-vt ${library}`, name, 'libghostty-vt.txt'),
    ...inside.map((file) => read(`${file.replace(/\.txt$/, '')} (in libghostty-vt)`, name, file)),
    ...builtIn(JSON.parse(stdout)).map(crateNotice),
    read("Rust's standard library", 'rust.txt'),
    ...(target.includes('musl') ? [read('musl', 'musl.txt')] : []),
  ];
  const line = '='.repeat(80);
  const intro = `mindal-host ${version} is a part of Mindal. It is built with the software below, under these licences.`;
  return `${[intro, ...notices.map(({ title, text }) => `${line}\n${title}\n${line}\n\n${text}`)].join('\n\n').replace(/\r\n/g, '\n')}\n`;
}

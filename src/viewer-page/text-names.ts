// What a file's name says about its text: whether it is a log, and the highlight.js language it is
// highlighted in. The content never decides, but for a `#!` line. No DOM.

/** What a rotated log's name ends with: `.1`, `.2026-12-29`, `-20261229`, `.old`. */
const ROTATED = String.raw`(?:[.-](?:\d[\d._T:+Z-]*|old))?`;

const LOG_NAME = new RegExp(String.raw`^(?:.+\.(?:log|out|output|err)|syslog|.+[_-]log)${ROTATED}$`, 'i');

function baseName(path: string): string {
  return path.split(/[/\\]/).pop() ?? '';
}

/**
 * Whether a file is a log, by its name: the extension `.log`, `.out`, `.output` or `.err`, or the
 * base name `syslog`, `*_log` or `*-log`; a rotated one too.
 */
export function isLogName(name: string): boolean {
  return LOG_NAME.test(baseName(name));
}

/** highlight.js's languages by file extension. */
export const BY_EXTENSION: Readonly<Record<string, string>> = byName({
  bash: 'sh bash zsh ksh fish bats',
  c: 'c',
  cmake: 'cmake',
  cpp: 'h cc cpp cxx c++ hh hpp hxx h++ inl ipp ino',
  csharp: 'cs csx',
  css: 'css',
  dart: 'dart',
  diff: 'diff patch',
  dockerfile: 'dockerfile',
  dos: 'bat cmd',
  elixir: 'ex exs',
  go: 'go',
  graphql: 'graphql gql',
  groovy: 'groovy gradle',
  haskell: 'hs',
  ini: 'ini toml cfg conf properties env desktop service',
  java: 'java',
  javascript: 'js mjs cjs jsx',
  json: 'json jsonc json5 jsonl ndjson geojson webmanifest map ipynb',
  kotlin: 'kt kts',
  latex: 'tex sty cls',
  less: 'less',
  lua: 'lua',
  makefile: 'mk mak make',
  markdown: 'md markdown mdx',
  objectivec: 'm mm',
  perl: 'pl pm t',
  php: 'php phtml',
  powershell: 'ps1 psm1 psd1',
  protobuf: 'proto',
  python: 'py pyi pyw',
  r: 'r',
  ruby: 'rb rake gemspec podspec',
  rust: 'rs',
  scala: 'scala sc sbt',
  scss: 'scss',
  sql: 'sql',
  swift: 'swift',
  typescript: 'ts mts cts tsx',
  vbnet: 'vb',
  wasm: 'wat',
  xml: 'xml html htm xhtml svg vue svelte plist xsd xsl xslt csproj fsproj vbproj props targets xaml',
  yaml: 'yaml yml',
});

/** highlight.js's languages by whole file name, lower-case. */
export const BY_NAME: Readonly<Record<string, string>> = byName({
  bash: '.bashrc .bash_profile .bash_login .bash_logout .bash_aliases .profile .zshrc .zshenv .zprofile .zlogin .envrc pkgbuild',
  cmake: 'cmakelists.txt',
  dockerfile: 'dockerfile containerfile',
  groovy: 'jenkinsfile',
  ini: '.env .editorconfig .gitconfig .gitmodules .npmrc .pylintrc .flake8 cargo.lock poetry.lock uv.lock pipfile',
  json: '.babelrc .eslintrc .prettierrc .swcrc composer.lock pipfile.lock',
  makefile: 'makefile gnumakefile bsdmakefile',
  nginx: 'nginx.conf',
  ruby: 'gemfile rakefile podfile vagrantfile brewfile fastfile',
  yaml: '.clang-format .clang-tidy',
});

/** highlight.js's languages by the program a `#!` line names, without its version. */
const BY_PROGRAM: Readonly<Record<string, string>> = byName({
  bash: 'sh bash zsh ksh dash fish bats',
  elixir: 'elixir',
  groovy: 'groovy',
  haskell: 'runhaskell',
  javascript: 'node nodejs bun',
  lua: 'lua luajit',
  makefile: 'make',
  perl: 'perl',
  php: 'php',
  powershell: 'pwsh',
  python: 'python pypy uv',
  r: 'rscript',
  ruby: 'ruby',
  swift: 'swift',
  typescript: 'deno ts-node tsx',
});

/** `{language: 'name name'}` as `{name: language}`, without a prototype (a name may be `constructor`). */
function byName(names: Record<string, string>): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  for (const [language, list] of Object.entries(names)) for (const name of list.split(' ')) result[name] = language;
  return result;
}

/** The language of a `#!` line (`#!/usr/bin/env -S python3.12 -u`); null for another line. */
function shebangLanguage(firstLine: string): string | null {
  const line = /^#!\s*(.+)$/.exec(firstLine.trimEnd());
  if (!line) return null;
  const words = line[1]!.split(/\s+/);
  let program = baseName(words.shift()!);
  // `env` runs the first word that is neither an option of its own nor a variable.
  if (program === 'env') program = baseName(words.find((word) => !word.startsWith('-') && !word.includes('=')) ?? '');
  return BY_PROGRAM[program.toLowerCase().replace(/[\d.]+$/, '')] ?? null;
}

/**
 * The highlight.js language of a file by its name, else by its first line when that is a `#!` line;
 * null for a log and for a name that says nothing (the text stays plain).
 */
export function languageOf(name: string, firstLine: string): string | null {
  if (isLogName(name)) return null;
  const base = baseName(name).toLowerCase();
  const whole = BY_NAME[base];
  if (whole) return whole;
  // `Dockerfile.dev`, `Makefile.am`, `.env.local`.
  if (/^(?:dockerfile|containerfile)\./.test(base)) return 'dockerfile';
  if (/^makefile\./.test(base)) return 'makefile';
  if (base.startsWith('.env.')) return 'ini';
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? BY_EXTENSION[base.slice(dot + 1)] : undefined) ?? shebangLanguage(firstLine);
}

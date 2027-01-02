// The languages the diff page highlights, and which of them a file is in. The page's bundle takes
// this module in place of Shiki's list of all languages (`shiki/langs`, scripts/page-script.mjs):
// a grammar named here comes with the grammars it includes, the others stay out. No DOM.
import { getFiletypeFromFileName, type SupportedLanguages } from '@pierre/diffs';

/** Shiki's grammars by name, each parsed when a file first needs it. */
export const bundledLanguages = {
  bat: () => import('@shikijs/langs/bat'),
  c: () => import('@shikijs/langs/c'),
  cmake: () => import('@shikijs/langs/cmake'),
  cpp: () => import('@shikijs/langs/cpp'),
  csharp: () => import('@shikijs/langs/csharp'),
  css: () => import('@shikijs/langs/css'),
  dart: () => import('@shikijs/langs/dart'),
  diff: () => import('@shikijs/langs/diff'),
  docker: () => import('@shikijs/langs/docker'),
  elixir: () => import('@shikijs/langs/elixir'),
  go: () => import('@shikijs/langs/go'),
  graphql: () => import('@shikijs/langs/graphql'),
  groovy: () => import('@shikijs/langs/groovy'),
  haskell: () => import('@shikijs/langs/haskell'),
  html: () => import('@shikijs/langs/html'),
  ini: () => import('@shikijs/langs/ini'),
  java: () => import('@shikijs/langs/java'),
  javascript: () => import('@shikijs/langs/javascript'),
  json: () => import('@shikijs/langs/json'),
  jsonc: () => import('@shikijs/langs/jsonc'),
  jsx: () => import('@shikijs/langs/jsx'),
  kotlin: () => import('@shikijs/langs/kotlin'),
  latex: () => import('@shikijs/langs/latex'),
  less: () => import('@shikijs/langs/less'),
  lua: () => import('@shikijs/langs/lua'),
  make: () => import('@shikijs/langs/make'),
  markdown: () => import('@shikijs/langs/markdown'),
  mdx: () => import('@shikijs/langs/mdx'),
  nginx: () => import('@shikijs/langs/nginx'),
  'objective-c': () => import('@shikijs/langs/objective-c'),
  perl: () => import('@shikijs/langs/perl'),
  php: () => import('@shikijs/langs/php'),
  powershell: () => import('@shikijs/langs/powershell'),
  proto: () => import('@shikijs/langs/proto'),
  python: () => import('@shikijs/langs/python'),
  r: () => import('@shikijs/langs/r'),
  ruby: () => import('@shikijs/langs/ruby'),
  rust: () => import('@shikijs/langs/rust'),
  scala: () => import('@shikijs/langs/scala'),
  scss: () => import('@shikijs/langs/scss'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  sql: () => import('@shikijs/langs/sql'),
  svelte: () => import('@shikijs/langs/svelte'),
  swift: () => import('@shikijs/langs/swift'),
  toml: () => import('@shikijs/langs/toml'),
  tsx: () => import('@shikijs/langs/tsx'),
  typescript: () => import('@shikijs/langs/typescript'),
  vb: () => import('@shikijs/langs/vb'),
  vue: () => import('@shikijs/langs/vue'),
  wasm: () => import('@shikijs/langs/wasm'),
  xml: () => import('@shikijs/langs/xml'),
  yaml: () => import('@shikijs/langs/yaml'),
} as const;

export type BundledLanguage = keyof typeof bundledLanguages;

/** What the library calls a file's language, where a grammar above has another name or comes near. */
const BY_LIBRARY_NAME = names({
  bat: 'cmd',
  docker: 'dockerfile',
  ini: 'desktop dotenv properties systemd',
  json: 'jsonl',
  jsonc: 'json5',
  kotlin: 'kts',
  latex: 'tex',
  make: 'makefile',
  'objective-c': 'objective-cpp',
  proto: 'protobuf',
  shellscript: 'fish zsh',
  xml: 'xsl',
  yaml: 'yml',
});

/** Languages by file extension that the library does not know or takes for a rarer language. */
const BY_EXTENSION = names({
  cpp: 'c++ h h++ hxx inl ino ipp',
  csharp: 'csx',
  groovy: 'gradle',
  ini: 'conf',
  json: 'geojson ipynb map ndjson webmanifest',
  make: 'mak make',
  'objective-c': 'm',
  perl: 'pl',
  scala: 'sbt',
  shellscript: 'bats ksh',
  xml: 'csproj fsproj plist props svg targets vbproj xaml xhtml xsd',
});

/** Languages by whole file name, lower-case. */
const BY_NAME = names({
  cmake: 'cmakelists.txt',
  docker: 'containerfile dockerfile',
  groovy: 'jenkinsfile',
  ini: '.editorconfig .flake8 .gitconfig .gitmodules .npmrc .pylintrc',
  json: 'composer.lock pipfile.lock',
  jsonc: '.babelrc .eslintrc .prettierrc .swcrc',
  make: 'bsdmakefile gnumakefile makefile',
  nginx: 'nginx.conf',
  ruby: 'brewfile fastfile gemfile podfile rakefile vagrantfile',
  shellscript: '.bash_aliases .bash_login .bash_logout .bash_profile .bashrc .envrc .profile .zlogin .zprofile .zshenv .zshrc pkgbuild',
  toml: 'cargo.lock pipfile poetry.lock uv.lock',
  yaml: '.clang-format .clang-tidy',
});

/** `{language: 'name name'}` as name → language. */
function names(lists: Partial<Record<BundledLanguage, string>>): ReadonlyMap<string, BundledLanguage> {
  return new Map(Object.entries(lists).flatMap(([language, list]) => list.split(' ').map((name) => [name, language as BundledLanguage] as const)));
}

/**
 * The language a file is highlighted in, by its name; `text` when its language is not bundled (the
 * library fails on a language it cannot load).
 */
export function languageOf(path: string): SupportedLanguages {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const lower = base.toLowerCase();
  const own = BY_NAME.get(lower) ?? BY_EXTENSION.get(lower.slice(lower.lastIndexOf('.') + 1));
  if (own) return own;
  // `Dockerfile.dev`, `Makefile.am`, `.env.local`.
  if (/^(?:dockerfile|containerfile)\./.test(lower)) return 'docker';
  if (lower.startsWith('makefile.')) return 'make';
  if (/^\.env(?:\.|$)/.test(lower)) return 'ini';
  // The library knows some names only as typed (`x.R`), most only in lower case.
  const typed = getFiletypeFromFileName(base);
  const name = typed === 'text' ? getFiletypeFromFileName(lower) : typed;
  return BY_LIBRARY_NAME.get(name) ?? (Object.hasOwn(bundledLanguages, name) ? (name as BundledLanguage) : 'text');
}

// `import text from './file?raw'`: the file's content as a string (Vite and vitest natively,
// esbuild through the plugin in scripts/build-cli.mjs).
declare module '*?raw' {
  const content: string;
  export default content;
}

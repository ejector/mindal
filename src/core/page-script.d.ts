// `import script from './page.ts?page-script'`: a page's script bundled into one string, safe
// inside an inline `<script>` (the plugins in scripts/page-script.mjs, in every build).
declare module '*?page-script' {
  const script: string;
  export default script;
}

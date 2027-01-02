// highlight.js types its main module and its languages, not `lib/common` (the core with its common
// languages registered).
declare module 'highlight.js/lib/common' {
  import hljs from 'highlight.js';
  export default hljs;
}

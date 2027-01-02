import type { Plugin as EsbuildPlugin } from 'esbuild';
import type { Plugin as VitePlugin } from 'vite';

/** `replaced`: what stands in for modules the entry's libraries import; by default the entry's own list. */
export function pageScript(
  entry: string,
  replaced?: Record<string, { file: string } | { code: string }>,
): Promise<{ text: string; files: string[] }>;
export const pageScriptEsbuild: EsbuildPlugin;
export function pageScriptVite(): VitePlugin;

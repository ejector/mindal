import type { Plugin as EsbuildPlugin } from 'esbuild';
import type { Plugin as VitePlugin } from 'vite';

export function pageScript(entry: string): Promise<{ text: string; files: string[] }>;
export const pageScriptEsbuild: EsbuildPlugin;
export function pageScriptVite(): VitePlugin;

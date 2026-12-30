export const NOTICES_FILE: string;
export interface Crate {
  id: string;
  name: string;
  version: string;
  license: string | null;
  authors: string[];
  manifest_path: string;
  targets: { kind: string[] }[];
}
export function builtIn(metadata: { packages: Crate[]; resolve: { root: string; nodes: { id: string; deps: object[] }[] } }): Crate[];
export function crateNotice(crate: Crate): { title: string; text: string };
export function hostNotices(options: { host: string; cargo: string; env: Record<string, string | undefined>; target: string; library: string; version: string }): string;

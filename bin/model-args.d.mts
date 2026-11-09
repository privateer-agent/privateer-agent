// Types for bin/model-args.mjs — plain .mjs because bin/ runs under a bare `node`.

export function modelArgs(o: {
  launchArgs: string[];
  envModel?: string;
  savedDefault?: string | null;
  signedIn: boolean;
  computed: string;
  tinfoilKey?: boolean;
}): string[];

export const DELISTED_TINFOIL: ReadonlyMap<string, string>;

// Types for the API-key vault (bin/key-vault.mjs). Same reason as the other
// bin/*.d.mts: bin/ runs under a bare `node`, but its tests are TypeScript.

export const SERVICE: string;
export const VAULT_KEY: unique symbol;

export type KeyVaultBackend =
  | { kind: "keychain"; bin: string; keychain?: string }
  | { kind: "secret-service"; bin: string }
  | { kind: "dpapi"; bin: string };

export type KeyReference =
  | { kind: "keychain"; bin: string; providerId: string; keychain?: string }
  | { kind: "secret-service"; bin: string; providerId: string }
  | { kind: "dpapi"; bin: string; blob: string };

export interface KeyVault {
  isReference(key: unknown): boolean;
  resolve(key: string): Promise<string | undefined>;
  protect(providerId: string, next: any, previous: any, authPath?: string): Promise<any>;
  release(providerId: string, previous: any, stored: any): Promise<void>;
  consumeNotice(providerId: string): string | undefined;
}

export function isStorableSecret(key: unknown): key is string;
export function selectBackend(opts?: {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  exists?: (p: string) => boolean;
  findOnPath?: (name: string, envPath: string | undefined) => string | null;
}): KeyVaultBackend | null;
/** Absolute path of Windows PowerShell 5.1, from SystemRoot (else C:\\Windows). */
export function windowsPowerShellPath(env?: Record<string, string | undefined>): string;
export function describeBackend(backend: KeyVaultBackend | null | undefined): string;
export function buildReference(backend: KeyVaultBackend, providerId: string, blob?: string): string;
export function parseReference(key: unknown): KeyReference | null;
export function isReference(key: unknown): boolean;
export function run(
  bin: string,
  args: string[],
  opts?: { input?: string; timeoutMs?: number },
): Promise<{ code: number; stdout: string; stderr: string }>;
export function storeAndVerify(backend: KeyVaultBackend | null, providerId: string, secret: string): Promise<string | null>;
export function installKeyVault(opts?: { backend?: KeyVaultBackend | null }): KeyVault;
export function loadLocker(repoRoot: string): ((file: string) => Promise<() => Promise<void>>) | null;
export function migratePlaintextKeys(
  authPath: string,
  opts?: {
    backend?: KeyVaultBackend | null;
    lock?: ((file: string) => Promise<() => Promise<void>>) | null;
    repoRoot?: string;
  },
): Promise<{ migrated: string[]; kept: string[]; reason?: "no-store" | "no-lock" }>;

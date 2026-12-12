/**
 * OS-protected encrypted local storage for Gmail OAuth tokens.
 *
 * Security invariants:
 *  - NEVER stores access tokens or refresh tokens in plaintext on disk.
 *  - Encrypts token payloads with AES-256-GCM (random 96-bit IV + 128-bit auth tag).
 *  - Protects the random 256-bit data encryption key using either:
 *      1. Windows DPAPI (`System.Security.Cryptography.ProtectedData`, `CurrentUser` scope),
 *         passing bytes strictly over stdin/stdout (never command-line arguments or temp files).
 *      2. An explicit server-side 256-bit hex key in `MAILOPS_TOKEN_ENCRYPTION_KEY`.
 *  - FAILS CLOSED if no secure key protector is available (never falls back to plaintext).
 *  - Atomic file writes (`tmp` + `renameSync`) and zero-overwrite before delete on `clear()`.
 */
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { GmailProviderError } from './errors';
import type { GmailOAuthTokenSet, GmailTokenStore } from './oauth';

export const DEFAULT_ENCRYPTED_TOKEN_PATH = path.join('.data', 'gmail-tokens.enc.json');

export type TokenProtectionMechanism = 'windows-dpapi' | 'env-key' | 'custom';

export interface TokenKeyProtector {
  readonly mechanism: TokenProtectionMechanism;
  protectKey(rawKey: Buffer): Buffer;
  unprotectKey(wrappedKey: Buffer): Buffer;
}

const EncryptedEnvelopeSchema = z
  .object({
    v: z.literal(1),
    alg: z.literal('aes-256-gcm'),
    protection: z.enum(['windows-dpapi', 'env-key', 'custom']),
    wrappedKey: z.string().min(1),
    iv: z.string().min(1),
    tag: z.string().min(1),
    ciphertext: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();

const StoredTokenSetSchema = z
  .object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1).optional(),
    tokenType: z.literal('Bearer'),
    scope: z.string().min(1),
    expiresAtIso: z.string().min(1),
    accountEmail: z.string().trim().min(1).optional(),
  })
  .strict();

/**
 * Windows DPAPI key protector using `DataProtectionScope.CurrentUser`.
 * Secrets are passed ONLY via stdin/stdout — never in command-line arguments.
 */
export class WindowsDpapiKeyProtector implements TokenKeyProtector {
  readonly mechanism = 'windows-dpapi' as const;

  private runDpapi(action: 'Protect' | 'Unprotect', inputBytes: Buffer): Buffer {
    if (process.platform !== 'win32') {
      throw new GmailProviderError({
        code: 'UNCONFIGURED',
        providerName: 'gmail-token-store',
        message: 'Windows DPAPI token protection is only available on Windows hosts.',
      });
    }

    const psScript =
      action === 'Protect'
        ? [
            'Add-Type -AssemblyName System.Security',
            '$raw = [Console]::In.ReadToEnd().Trim()',
            '$bytes = [Convert]::FromBase64String($raw)',
            '$out = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
            '[Console]::Out.Write([Convert]::ToBase64String($out))',
          ].join('; ')
        : [
            'Add-Type -AssemblyName System.Security',
            '$raw = [Console]::In.ReadToEnd().Trim()',
            '$bytes = [Convert]::FromBase64String($raw)',
            '$out = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
            '[Console]::Out.Write([Convert]::ToBase64String($out))',
          ].join('; ');

    try {
      const stdout = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          input: inputBytes.toString('base64'),
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15_000,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      const trimmed = stdout.trim();
      if (!trimmed) {
        throw new Error('Empty output from Windows DPAPI.');
      }
      return Buffer.from(trimmed, 'base64');
    } catch {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-token-store',
        message:
          action === 'Protect'
            ? 'Failed to encrypt Gmail tokens with Windows DPAPI (refusing plaintext storage).'
            : 'Failed to decrypt stored Gmail tokens with Windows DPAPI. Please reconnect your Gmail account.',
      });
    }
  }

  protectKey(rawKey: Buffer): Buffer {
    return this.runDpapi('Protect', rawKey);
  }

  unprotectKey(wrappedKey: Buffer): Buffer {
    return this.runDpapi('Unprotect', wrappedKey);
  }
}

/**
 * AES-256-GCM key-wrapping protector backed by a 256-bit (64-hex-char) key from
 * `MAILOPS_TOKEN_ENCRYPTION_KEY`. Useful on non-Windows hosts or deterministic tests.
 */
export class EnvMasterKeyProtector implements TokenKeyProtector {
  readonly mechanism = 'env-key' as const;
  private readonly masterKey: Buffer;

  constructor(hexKey: string) {
    const clean = hexKey.trim();
    if (!/^[a-f0-9]{64}$/i.test(clean)) {
      throw new GmailProviderError({
        code: 'UNCONFIGURED',
        providerName: 'gmail-token-store',
        message: 'MAILOPS_TOKEN_ENCRYPTION_KEY must be a 64-character hex string (256-bit key).',
      });
    }
    this.masterKey = Buffer.from(clean, 'hex');
  }

  protectKey(rawKey: Buffer): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv);
    const enc = Buffer.concat([cipher.update(rawKey), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]);
  }

  unprotectKey(wrappedKey: Buffer): Buffer {
    if (wrappedKey.length < 28) {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-token-store',
        message: 'Stored encrypted token key wrapper is corrupted.',
      });
    }
    const iv = wrappedKey.subarray(0, 12);
    const tag = wrappedKey.subarray(12, 28);
    const enc = wrappedKey.subarray(28);
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.masterKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]);
    } catch {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-token-store',
        message: 'Failed to decrypt stored Gmail tokens with the configured encryption key.',
      });
    }
  }
}

export function createDefaultTokenKeyProtector(env: Readonly<Record<string, string | undefined>> = process.env): TokenKeyProtector {
  const envHex = env.MAILOPS_TOKEN_ENCRYPTION_KEY?.trim();
  if (envHex) {
    return new EnvMasterKeyProtector(envHex);
  }
  if (process.platform === 'win32') {
    return new WindowsDpapiKeyProtector();
  }
  throw new GmailProviderError({
    code: 'UNCONFIGURED',
    providerName: 'gmail-token-store',
    message:
      'Secure token encryption requires Windows DPAPI or a 64-hex-char MAILOPS_TOKEN_ENCRYPTION_KEY in .env (plaintext token storage is disabled).',
  });
}

export interface EncryptedFileTokenStoreOptions {
  filePath?: string;
  protector?: TokenKeyProtector;
}

/**
 * Local file-backed `GmailTokenStore` encrypting every saved token set with AES-256-GCM
 * and OS DPAPI / master-key wrapping.
 */
export class EncryptedFileGmailTokenStore implements GmailTokenStore {
  readonly filePath: string;
  readonly protector: TokenKeyProtector;
  private cachedEnvelopeHash: string | null = null;
  private cachedTokens: GmailOAuthTokenSet | null = null;

  constructor(opts: EncryptedFileTokenStoreOptions = {}) {
    this.filePath = path.resolve(opts.filePath?.trim() || DEFAULT_ENCRYPTED_TOKEN_PATH);
    this.protector = opts.protector ?? createDefaultTokenKeyProtector();
  }

  async load(): Promise<GmailOAuthTokenSet | null> {
    if (!fs.existsSync(this.filePath)) {
      this.cachedEnvelopeHash = null;
      this.cachedTokens = null;
      return null;
    }

    const rawText = fs.readFileSync(this.filePath, 'utf8');
    const envelopeHash = createHash('sha256').update(rawText, 'utf8').digest('hex');
    if (this.cachedTokens && this.cachedEnvelopeHash === envelopeHash) {
      return { ...this.cachedTokens };
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText);
    } catch {
      this.cachedEnvelopeHash = null;
      this.cachedTokens = null;
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-token-store',
        message: 'Stored encrypted Gmail token file is corrupted. Disconnect and reconnect Gmail.',
      });
    }

    const envParsed = EncryptedEnvelopeSchema.safeParse(rawJson);
    if (!envParsed.success) {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-token-store',
        message: 'Stored Gmail token file is not in the expected encrypted format (refusing plaintext tokens).',
      });
    }

    const envelope = envParsed.data;
    const dataKey = this.protector.unprotectKey(Buffer.from(envelope.wrappedKey, 'base64'));
    if (dataKey.length !== 32) {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-token-store',
        message: 'Decrypted token key length is invalid.',
      });
    }

    let plaintext: string;
    try {
      const decipher = createDecipheriv('aes-256-gcm', dataKey, Buffer.from(envelope.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const buf = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
        decipher.final(),
      ]);
      plaintext = buf.toString('utf8');
    } catch {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-token-store',
        message: 'Failed to authenticate or decrypt stored Gmail tokens. Please reconnect Gmail.',
      });
    } finally {
      dataKey.fill(0);
    }

    let tokenObj: unknown;
    try {
      tokenObj = JSON.parse(plaintext);
    } catch {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-token-store',
        message: 'Decrypted Gmail token payload is invalid JSON.',
      });
    }

    const validated = StoredTokenSetSchema.safeParse(tokenObj);
    if (!validated.success) {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: 'gmail-token-store',
        message: 'Decrypted Gmail token payload failed schema validation.',
      });
    }

    this.cachedEnvelopeHash = envelopeHash;
    this.cachedTokens = { ...validated.data };
    return validated.data;
  }

  async save(tokens: GmailOAuthTokenSet): Promise<void> {
    const validated = StoredTokenSetSchema.safeParse(tokens);
    if (!validated.success) {
      throw new GmailProviderError({
        code: 'INVALID_RESPONSE',
        providerName: 'gmail-token-store',
        message: 'Cannot save invalid Gmail OAuth token set.',
      });
    }

    const dataKey = randomBytes(32);
    const iv = randomBytes(12);
    try {
      const wrappedKey = this.protector.protectKey(dataKey);
      const cipher = createCipheriv('aes-256-gcm', dataKey, iv);
      const plaintextBuf = Buffer.from(JSON.stringify(validated.data), 'utf8');
      const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
      const tag = cipher.getAuthTag();
      plaintextBuf.fill(0);

      const envelope = {
        v: 1 as const,
        alg: 'aes-256-gcm' as const,
        protection: this.protector.mechanism,
        wrappedKey: wrappedKey.toString('base64'),
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: ciphertext.toString('base64'),
        updatedAt: new Date().toISOString(),
      };

      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const serialized = JSON.stringify(envelope, null, 2);
      const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        /* best-effort on Windows */
      }
      fs.renameSync(tmpPath, this.filePath);
      this.cachedEnvelopeHash = createHash('sha256').update(serialized, 'utf8').digest('hex');
      this.cachedTokens = { ...validated.data };
    } finally {
      dataKey.fill(0);
    }
  }

  async clear(): Promise<void> {
    this.cachedEnvelopeHash = null;
    this.cachedTokens = null;
    if (!fs.existsSync(this.filePath)) {
      return;
    }
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.size > 0) {
        fs.writeFileSync(this.filePath, Buffer.alloc(stat.size, 0));
      }
    } catch {
      /* continue to unlink */
    }
    try {
      fs.unlinkSync(this.filePath);
    } catch {
      /* ignore if already removed */
    }
  }
}

/** Deterministic in-memory `GmailTokenStore` for unit tests. */
export class MemoryGmailTokenStore implements GmailTokenStore {
  private current: GmailOAuthTokenSet | null = null;

  async load(): Promise<GmailOAuthTokenSet | null> {
    return this.current ? { ...this.current } : null;
  }

  async save(tokens: GmailOAuthTokenSet): Promise<void> {
    this.current = { ...tokens };
  }

  async clear(): Promise<void> {
    this.current = null;
  }
}

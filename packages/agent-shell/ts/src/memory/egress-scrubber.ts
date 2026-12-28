/**
 * Mandatory Egress Scrubber for external MemoryProvider payloads (Phase 32 R6).
 *
 * Security invariant: NEVER controlled by local log-redaction toggles; every
 * string leaving the host for an external MemoryProvider passes through all
 * three scrubbing stages while local storage remains untouched.
 */

const SENSITIVE_URL_PARAM_RE =
  /^(?:api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|client[_-]?secret|password|passwd|pwd|auth|sig|signature|key|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-api-key)$/i;

const INLINE_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>()]+/gi;

function scrubUrlQueryParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_URL_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
        mutated = true;
      }
    }
    if (parsed.password) {
      parsed.password = '[REDACTED]';
      mutated = true;
    }
    return mutated ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl;
  }
}

export interface EgressScrubOptions {
  /** Active secret literals registered in the host Vault (lengths >= 8). */
  readonly vaultSecrets?: ReadonlyArray<string>;
}

/**
 * Scrub credentials, private keys, JWTs, sensitive URL query parameters, and
 * Vault-registered secret literals before any text leaves the host.
 */
export function scrubEgressText(text: string, options: EgressScrubOptions = {}): string {
  if (!text) return text;
  let out = text;

  // 1. Replace explicit Vault secret literals (longest first to avoid partial leaks)
  if (options.vaultSecrets && options.vaultSecrets.length > 0) {
    const literals = [...new Set(options.vaultSecrets)]
      .filter((s) => typeof s === 'string' && s.length >= 8)
      .sort((a, b) => b.length - a.length);
    for (const literal of literals) {
      if (out.includes(literal)) {
        out = out.split(literal).join('[REDACTED]');
      }
    }
  }

  // 2. Scrub URL credentials & sensitive query parameters (?api_key=, ?X-Amz-Signature=, etc.)
  out = out.replace(URL_IN_TEXT_RE, (matched) => scrubUrlQueryParams(matched));

  // 3. Scrub common inline token / key / private-key patterns
  for (const pattern of INLINE_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }

  return out;
}

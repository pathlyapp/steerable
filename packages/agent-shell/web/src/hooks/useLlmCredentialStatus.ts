/**
 * Reactive LLM credential readiness probe for the chat shell.
 *
 * Reads `GET /api/v2/llm/credential` so the web shell shares the exact same
 * resolution order as the CLI preflight (stored API key -> provider env var ->
 * local keyless provider such as Ollama or loopback gateway).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getLlmCredential,
  LLM_SETTINGS_CHANGED_EVENT,
  type LlmCredentialStatus,
} from '@/lib/local-api';

const SETTINGS_EVENT = LLM_SETTINGS_CHANGED_EVENT ?? 'steerable:llm-settings-changed';

/**
 * Returns true only when the host explicitly reports a missing credential on a
 * provider that requires one.
 *
 * Unknown/unloaded states (`null`) and explicit `custom` gateways (where a
 * private intranet deployment may omit an API key) return `false` so transient
 * read failures or keyless private endpoints never block sending.
 */
export function isLlmCredentialMissing(status: LlmCredentialStatus | null): boolean {
  if (!status) return false;
  if (status.ok) return false;
  if (status.vendorId === 'custom') return false;
  return true;
}

export interface UseLlmCredentialStatusResult {
  status: LlmCredentialStatus | null;
  loading: boolean;
  missing: boolean;
  refresh: () => Promise<LlmCredentialStatus | null>;
}

export function useLlmCredentialStatus(enabled: boolean, connectionId?: string): UseLlmCredentialStatusResult {
  const [probe, setProbe] = useState<{ connectionId?: string; status: LlmCredentialStatus | null } | null>(null);
  const status = enabled && probe?.connectionId === connectionId ? probe?.status ?? null : null;
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<LlmCredentialStatus | null> => {
    if (!enabled || typeof getLlmCredential !== 'function') {
      if (mountedRef.current) setProbe({ connectionId, status: null });
      return null;
    }
    const reqId = ++requestIdRef.current;
    try {
      const next = await getLlmCredential(connectionId);
      const normalized = next ?? null;
      if (mountedRef.current && reqId === requestIdRef.current) {
        setProbe({ connectionId, status: normalized });
      }
      return normalized;
    } catch {
      if (mountedRef.current && reqId === requestIdRef.current) {
        setProbe({ connectionId, status: null });
      }
      return null;
    }
  }, [enabled, connectionId]);

  useEffect(() => {
    if (!enabled) {
      setProbe(null);
      return;
    }
    void refresh();
    const onRefresh = () => {
      void refresh();
    };
    window.addEventListener('focus', onRefresh);
    window.addEventListener(SETTINGS_EVENT, onRefresh);
    return () => {
      ++requestIdRef.current;
      window.removeEventListener('focus', onRefresh);
      window.removeEventListener(SETTINGS_EVENT, onRefresh);
    };
  }, [enabled, refresh]);

  return {
    status,
    loading: enabled && (!probe || probe.connectionId !== connectionId),
    missing: enabled && isLlmCredentialMissing(status),
    refresh,
  };
}

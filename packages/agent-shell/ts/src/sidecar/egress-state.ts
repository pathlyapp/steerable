/**
 * Leaf state module holding the active local `steerable-egress-proxy`
 * `127.0.0.1:<port>` endpoint so `egress-proxy.ts`, `reverse-spawn.ts`,
 * `supervisor.ts`, and `exec-sandbox.ts` can read it without circular imports.
 */

let activeProxyEndpoint: string | null = null;

export function setActiveEgressProxyEndpoint(endpoint: string | null): void {
  activeProxyEndpoint = endpoint;
}

export function getActiveEgressProxyEndpoint(): string | null {
  return activeProxyEndpoint;
}

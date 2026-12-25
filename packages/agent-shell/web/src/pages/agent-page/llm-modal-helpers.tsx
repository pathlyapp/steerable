import { t } from "@/i18n";

export type LlmModalOpenMode = "closed" | "manual" | "onboarding" | "intercept";

export function createCredentialSetupCancelledError(): Error & { code: string } {
  const err = new Error("Credential setup cancelled") as Error & { code: string };
  err.code = "CREDENTIAL_SETUP_CANCELLED";
  return err;
}

export function renderLlmModalNotice(mode: LlmModalOpenMode, stillMissing: boolean) {
  if (stillMissing) {
    return (
      <div
        role="alert"
        data-testid="llm-intercept-notice"
        className="rounded-agent-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
      >
        {t(
          "No API key is configured yet. Paste a key below and click Save, or switch Provider to Ollama (Local).",
        )}
      </div>
    );
  }
  if (mode === "onboarding") {
    return (
      <div
        data-testid="llm-onboarding-notice"
        className="rounded-agent-md border border-agent-border bg-agent-muted/40 px-3 py-2 text-xs text-agent-foreground"
      >
        {t("Paste your model API key and click Save, or choose local Ollama to chat without a key. Your key stays on this device.")}
      </div>
    );
  }
  if (mode === "intercept") {
    return (
      <div
        data-testid="llm-intercept-notice"
        className="rounded-agent-md border border-agent-border bg-agent-muted/40 px-3 py-2 text-xs text-agent-foreground"
      >
        {t(
          "Save a model API key below (or switch Provider to local Ollama) — your message will be sent automatically.",
        )}
      </div>
    );
  }
  return undefined;
}

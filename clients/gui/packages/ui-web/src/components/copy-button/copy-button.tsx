import { useUiLabels } from "../../provider.js";
import { useState } from "react";
import { Button } from "../button/button.js";
import { useTransientFeedback } from "../../lib/delayed-visibility.js";

export function CopyButton({
  text,
  labels: suppliedLabels,
  disabled,
}: {
  text: string;
  labels?: { copy: string; copied: string; failed: string };
  disabled?: boolean;
}) {
  const defaults = useUiLabels();
  const labels = suppliedLabels ?? defaults.copyButton;
  const [pending, setPending] = useState(false);
  const [feedback, show] = useTransientFeedback<{ text: string; ok: boolean }>(2000);
  async function copy() {
    setPending(true);
    try {
      await navigator.clipboard.writeText(text);
      show({ text, ok: true });
    } catch {
      show({ text, ok: false });
    } finally {
      setPending(false);
    }
  }
  return (
    <Button variant="secondary" disabled={disabled || pending} aria-busy={pending} onClick={copy}>
      <span aria-live="polite">
        {feedback?.text === text ? (feedback.ok ? labels.copied : labels.failed) : labels.copy}
      </span>
    </Button>
  );
}

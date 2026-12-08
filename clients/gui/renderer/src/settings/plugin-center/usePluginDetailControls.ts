import type { PluginCommand, PluginDetail } from "../pluginTypes.js";
import { failure } from "../usePluginSubmission.js";
import type { UiMessage } from "../../i18n/IntlProvider.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Data } from "../../services.js";
import type { PluginConnectionFacts } from "../pluginPresentation.js";
import type { PluginPreview } from "../pluginTypes.js";

export function usePluginDetailControls({
  busy,
  selected,
  detail,
  panelActive,
  connected,
  projectId,
  api,
  revision,
}: {
  busy: boolean;
  selected: string | null;
  detail: PluginDetail | null;
  panelActive: boolean;
  connected: boolean;
  projectId?: string;
  api: PluginCommand;
  revision?: number;
}) {
  const [authRequests, setAuthRequests] = useState<Set<string>>(() => new Set());
  const authPending = authRequests.size > 0;
  const onAuthActivity = useCallback(
    (id: string, pending: boolean) =>
      setAuthRequests((previous) => {
        if (previous.has(id) === pending) return previous;
        const next = new Set(previous);
        if (pending) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );
  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const [installReview, setInstallReview] = useState(false);
  const installReviewPanel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (installReview) installReviewPanel.current?.focus();
  }, [installReview, busy]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [submissionDetails, setSubmissionDetails] = useState(false);
  const [copiedDigest, setCopiedDigest] = useState(false);
  const [metadataCopy, setMetadataCopy] = useState<{
    kind: "copied" | "failed";
    name: string;
  } | null>(null);
  const [connectionFacts, setConnectionFacts] = useState<PluginConnectionFacts | null>(null);
  const onConnectionFacts = useCallback(
    (facts: PluginConnectionFacts) => setConnectionFacts(facts),
    [],
  );
  const [connectionLoading, setConnectionLoading] = useState(false);
  const [connectionReadKey, setConnectionReadKey] = useState(0);
  const [connections, setConnections] = useState<Data[]>([]);
  const [connectionError, setConnectionError] = useState<UiMessage | string>("");
  useEffect(() => {
    setPreview((current) => (current?.id === selected ? current : null));
    setInstallReview(false);
    setDetailsOpen(false);
    setScopeOpen(false);
    setSubmissionDetails(false);
    setCopiedDigest(false);
    setMetadataCopy(null);
    setConnections([]);
  }, [selected]);
  useEffect(() => {
    setInstallReview(false);
    setDetailsOpen(false);
    setScopeOpen(false);
    setSubmissionDetails(false);
    setCopiedDigest(false);
    setMetadataCopy(null);
  }, [detail?.installedDigest]);
  useEffect(() => {
    if (!panelActive || !connected || !projectId || !detail?.installed) {
      setConnections([]);
      return;
    }
    let current = true;
    setConnectionError("");
    setConnectionLoading(true);
    void api({ projectId, operation: "pluginMcp" })
      .then((result) => {
        if (current)
          setConnections(
            (Array.isArray(result.data) ? result.data : []).filter(
              (row: Data) =>
                row.pluginId === detail.id && row.installedDigest === detail.installedDigest,
            ),
          );
      })
      .catch((cause) => {
        if (current) setConnectionError(failure(cause).message);
      })
      .finally(() => {
        if (current) setConnectionLoading(false);
      });
    return () => {
      current = false;
    };
  }, [
    panelActive,
    connected,
    projectId,
    detail?.id,
    detail?.installedDigest,
    detail?.installed,
    api,
    revision,
    busy,
    connectionReadKey,
  ]);
  const copyMetadataLink = async (url: string | undefined, name: string) => {
    if (url === undefined) return;
    try {
      await navigator.clipboard.writeText(url);
      setMetadataCopy({ kind: "copied", name });
    } catch {
      setMetadataCopy({ kind: "failed", name });
    }
  };
  return {
    authPending,
    onAuthActivity,
    preview,
    setPreview,
    installReview,
    setInstallReview,
    installReviewPanel,
    detailsOpen,
    setDetailsOpen,
    scopeOpen,
    setScopeOpen,
    submissionDetails,
    setSubmissionDetails,
    copiedDigest,
    setCopiedDigest,
    metadataCopy,
    copyMetadataLink,
    connectionFacts,
    onConnectionFacts,
    connectionLoading,
    setConnectionReadKey,
    connections,
    connectionError,
  };
}

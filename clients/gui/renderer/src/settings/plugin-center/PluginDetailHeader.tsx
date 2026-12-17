import {
  Button,
  TitleTooltip,
  Badge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from "@areal/ui-web";
import { MoreHorizontal, Package } from "lucide-react";
import { useI18n, type MessageId } from "../../i18n/IntlProvider.js";
import type { PluginPresentation } from "../pluginPresentation.js";
import type { PluginDetailPresentation } from "./pluginDetailPresentation.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginSession } from "./usePluginSession.js";
import { officialMarket } from "./pluginMetadata.js";

type Action =
  | "recover"
  | "connectProject"
  | "chooseProject"
  | "install"
  | "enable"
  | "refresh"
  | "configure"
  | "connections"
  | "components"
  | "try";

export function detailAction(
  { nextAction, state }: PluginPresentation,
  canTry: boolean,
): Action | null {
  switch (nextAction) {
    case "wait":
      return null;
    case "queryOriginal":
      return "recover";
    case "components":
    case "connections":
      return state === "partial" && canTry ? "try" : nextAction;
    case "none":
      return "try";
    default:
      return nextAction;
  }
}

function statusBadge(state: PluginPresentation["state"]): {
  tone: "neutral" | "success" | "warning" | "danger";
  label: MessageId;
} {
  switch (state) {
    case "available":
      return { tone: "success", label: "settings.pluginCenter.enabledBadge" };
    case "disabled":
      return { tone: "neutral", label: "settings.pluginCenter.disabledBadge" };
    case "notInstalled":
      return { tone: "neutral", label: "settings.pluginCenter.notInstalled" };
    case "partial":
      return { tone: "warning", label: "settings.pluginCenter.partialBadge" };
    case "working":
      return { tone: "neutral", label: "settings.pluginCenter.processing" };
    case "unknown":
    case "blocked":
      return { tone: "danger", label: "settings.pluginCenter.attentionBadge" };
    default:
      return { tone: "warning", label: "settings.pluginCenter.attentionBadge" };
  }
}

export function PluginDetailHeader({
  session,
  operations,
  presentation,
  catalogView,
  action,
  onTry,
  onChooseProject,
  onDeclarations,
  onConfiguration,
  onConnections,
  secondary,
  draftBusy,
}: {
  session: Pick<PluginSession, "navigation" | "reads" | "host" | "operationState" | "controls">;
  operations: PluginOperations;
  presentation: PluginDetailPresentation;
  catalogView: PluginCatalogView;
  action: Action | null;
  onTry: () => void;
  onChooseProject: () => void;
  onDeclarations: () => void;
  onConfiguration: () => void;
  onConnections: () => void;
  secondary: boolean;
  draftBusy: boolean;
}) {
  const { t } = useI18n();
  const { detail, loading, detailLoading, refresh } = session.reads;
  const { selected } = session.navigation;
  const { busy, disabled } = session.operationState;
  const { mutate, recoverable, pendingKind, recoverSubmission } = operations;
  const { detailContent, detailPresentation } = presentation;
  const { catalogRevision, marketFor } = catalogView;
  const market = detail && marketFor(detail);
  const badge = statusBadge(
    pendingKind === "unknown"
      ? "unknown"
      : pendingKind === "active"
        ? "working"
        : (detailPresentation?.state ?? "working"),
  );
  const actions: Record<Action, { label: MessageId; run: () => void; disabled?: boolean }> = {
    recover: {
      label:
        recoverable?.mutation === "pluginConnection"
          ? "settings.pluginCenter.checkConnectionResult"
          : "settings.pluginCenter.checkPluginSubmission",
      run: () => void recoverSubmission(),
      disabled: !recoverable || !session.host.connected,
    },
    chooseProject: { label: "settings.pluginCenter.chooseProjectToInstall", run: onChooseProject },
    connectProject: {
      label: "settings.pluginCenter.connectProjectBackend",
      run: () => void session.host.connectProject(),
    },
    refresh: { label: "settings.pluginCenter.refreshSnapshot", run: () => void refresh() },
    install: {
      label: "settings.pluginCenter.installPlugin",
      disabled,
      run: () => {
        if (!detail) return;
        session.controls.setInstallReview(true);
        void mutate({
          operation: "pluginResolve",
          id: detail.id,
          expectedRevision: catalogRevision(),
        });
      },
    },
    enable: {
      label: "settings.pluginCenter.enablePlugin",
      disabled,
      run: () => {
        if (detail)
          void mutate({
            operation: "pluginConfigure",
            id: detail.id,
            enabled: true,
            scope: "project",
            expectedRevision: catalogRevision(),
          });
      },
    },
    configure: { label: "settings.pluginCenter.viewConfiguration", run: onConfiguration },
    connections: { label: "settings.pluginCenter.viewConnections", run: onConnections },
    components: { label: "settings.pluginCenter.checkRequirements", run: onDeclarations },
    try: {
      label: "settings.pluginCenter.tryPlugin",
      run: onTry,
      disabled: disabled || draftBusy || !presentation.hostReady || !detailContent,
    },
  };
  const next = action && actions[action];
  const version = detail?.installed
    ? detail.installedVersion || detailContent?.version
    : detail?.version;
  return (
    <header className="plugin-detail-header">
      <span className="plugin-resource-icon">
        <Package size={24} aria-hidden />
      </span>
      <div className="plugin-detail-identity">
        <h1>{detailContent?.displayName || detailContent?.name || selected}</h1>
        {detailContent?.description && (
          <TitleTooltip title={detailContent.description}>
            <p className="plugin-detail-description">{detailContent.description}</p>
          </TitleTooltip>
        )}
        {detail && (
          <div className="plugin-source-label">
            <span>
              {officialMarket(market?.sourceUrl)
                ? t("settings.pluginCenter.openaiPluginMarketplace")
                : market?.name || t("settings.pluginCenter.localPluginPackage")}
            </span>
            {version && (
              <span>
                ·{" "}
                {detail.installed
                  ? t("settings.pluginCenter.installedVersionNumber", { version })
                  : version}
              </span>
            )}
            <Badge tone={badge.tone}>{t(badge.label)}</Badge>
          </div>
        )}
      </div>
      <div className="plugin-detail-actions">
        {next && (
          <Button
            variant={secondary ? "outline" : "default"}
            disabled={busy || loading || detailLoading || next.disabled}
            onClick={next.run}
          >
            {t(next.label)}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("settings.pluginCenter.morePluginActions")}
              >
                <MoreHorizontal aria-hidden />
              </Button>
            }
          />
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={() => void navigator.clipboard.writeText(detail?.id || selected || "")}
            >
              {t("settings.pluginCenter.copyPluginID")}
            </DropdownMenuItem>
            {detail?.installed && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabled={disabled || detailLoading}
                  onClick={() =>
                    void mutate({
                      operation: "pluginUninstall",
                      id: detail.id,
                      expectedRevision: detail.revision,
                    })
                  }
                >
                  {t("settings.pluginCenter.uninstallPlugin")}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}

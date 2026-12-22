import { FeedbackNotice, Textarea, Button, Input } from "@areal/ui-web";
import { feedbackProps } from "../../i18n/IntlProvider.js";
import type { PluginSession } from "./usePluginSession.js";
import { useI18n } from "../../i18n/IntlProvider.js";
import { Disclosure } from "@areal/ui-web";
import { SettingsSelect } from "../SettingsPageParts.js";
import { SettingsDialog } from "../common.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import type { PluginCenterProps } from "../PluginCenter.js";

export function PluginSourceDialogs({
  session,
  operations,
  catalogView,
  options,
}: {
  session: Pick<PluginSession, "form" | "operationState">;
  operations: PluginOperations;
  catalogView: PluginCatalogView;
  options: Pick<PluginCenterProps, "active">;
}) {
  const { form, operationState } = session;
  const {
    adding,
    setAdding,
    root,
    setRoot,
    addKind,
    setAddKind,
    gitRef,
    setGitRef,
    sparsePaths,
    setSparsePaths,
    archive,
    setArchive,
  } = form;
  const { busy, disabled, marketplaceDisabled } = operationState;
  const { mutate, recoveryButton, pendingMessage, operationError, operationMessage } = operations;
  const { catalogRevision } = catalogView;
  const { active: panelActive } = options;
  const { t } = useI18n();
  return (
    <>
      {panelActive && archive && (
        <SettingsDialog
          title={t("settings.pluginCenter.uploadPluginPackage")}
          description={t("settings.pluginCenter.importAndInspectAZIPPluginPackage")}
          busy={busy}
          onClose={() => setArchive(null)}
        >
          <p>{archive.fileName}</p>
          <FeedbackNotice
            layout="stacked"
            {...feedbackProps(t, operationError, operationMessage || pendingMessage)}
          />
          {recoveryButton}
          <div className="settings-form-actions">
            <Button variant="outline" disabled={busy} onClick={() => setArchive(null)}>
              {t("settings.pluginCenter.cancel")}
            </Button>
            <Button
              variant="default"
              disabled={disabled}
              onClick={() =>
                void mutate({
                  operation: "pluginArchiveImport",
                  selectionToken: archive.selectionToken,
                  expectedRevision: catalogRevision(),
                })
              }
            >
              {t("settings.pluginCenter.importAndPreview")}
            </Button>
          </div>
        </SettingsDialog>
      )}
      {panelActive && adding && (
        <SettingsDialog
          title={t("settings.pluginCenter.addPluginMarketplace")}
          description={t("settings.pluginCenter.chooseALocalDirectoryOrGitMarketplace")}
          busy={busy}
          onClose={() => setAdding(false)}
        >
          <form
            className="settings-form"
            onSubmit={(event) => {
              event.preventDefault();
              void mutate({
                ...(addKind === "git"
                  ? {
                      operation: "marketplaceAddGit",
                      url: root.trim(),
                      ...(gitRef.trim() ? { refName: gitRef.trim() } : {}),
                      ...(sparsePaths.trim()
                        ? {
                            sparsePaths: sparsePaths
                              .split(/\r?\n/)
                              .map((path) => path.trim())
                              .filter(Boolean),
                          }
                        : {}),
                    }
                  : { operation: "marketplaceAdd", root: root.trim() }),
                expectedRevision: catalogRevision(),
              });
            }}
          >
            <div className="settings-choice-field">
              {t("settings.pluginCenter.sourceType")}
              <SettingsSelect
                value={addKind}
                onValueChange={(selectedValue) => {
                  setAddKind(selectedValue);
                  setRoot("");
                }}
                aria-label={t("settings.pluginCenter.sourceType")}
              >
                <option value="local">{t("settings.pluginCenter.localDirectory")}</option>
                <option value="git">{t("settings.pluginCenter.gitRepository")}</option>
              </SettingsSelect>
              {addKind === "git"
                ? t("settings.pluginCenter.gitUrl")
                : t("settings.pluginCenter.marketplaceRootDirectory")}
              <Input
                autoFocus
                required
                value={root}
                disabled={busy}
                placeholder={
                  addKind === "git"
                    ? "https://github.com/owner/marketplace.git"
                    : "/path/to/marketplace"
                }
                onChange={(event) => setRoot(event.target.value)}
              />
            </div>
            {addKind === "git" && (
              <Disclosure variant="text-action" title={t("settings.pluginCenter.gitOptions")}>
                <div className="settings-form">
                  <label>
                    {t("settings.pluginCenter.branchTagOrCommitOptional")}
                    <Input
                      value={gitRef}
                      onChange={(event) => setGitRef(event.target.value)}
                      disabled={busy}
                    />
                  </label>
                  <label>
                    {t("settings.pluginCenter.sparseCheckoutPathsOptional")}
                    <Textarea
                      variant="default"
                      className="min-h-20 max-h-120"
                      rows={3}
                      value={sparsePaths}
                      onChange={(event) => setSparsePaths(event.target.value)}
                      placeholder={t("settings.pluginCenter.onePathRelativeToTheRepositoryRoot")}
                    />
                  </label>
                </div>
              </Disclosure>
            )}
            <FeedbackNotice
              layout="stacked"
              {...feedbackProps(t, operationError, operationMessage || pendingMessage)}
            />
            {recoveryButton}
            <div className="settings-form-actions">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setAdding(false)}
              >
                {t("settings.pluginCenter.cancel")}
              </Button>
              <Button
                variant="default"
                type="submit"
                disabled={marketplaceDisabled || !root.trim()}
              >
                {addKind === "git"
                  ? t("settings.pluginCenter.addGit")
                  : t("settings.pluginCenter.chooseDirectory")}
              </Button>
            </div>
          </form>
        </SettingsDialog>
      )}
    </>
  );
}

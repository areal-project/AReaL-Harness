import type { PluginSession } from "./usePluginSession.js";
import { useI18n } from "../../i18n/IntlProvider.js";
import { SettingsDisclosure } from "../SettingsDisclosure.js";
import { PluginComponentSupport } from "../PluginComponentSupport.js";
import { Button } from "../../components/ui/button.js";
import { failureText } from "../usePluginSubmission.js";
import type { PluginDetail } from "../pluginTypes.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import type { PluginDetailPresentation } from "./pluginDetailPresentation.js";
import { officialMarket } from "./pluginMetadata.js";

export function PluginTechnicalDetails({
  session,
  operations,
  catalogView,
  presentation,
  detail,
}: {
  session: Pick<PluginSession, "writes" | "controls">;
  operations: PluginOperations;
  catalogView: PluginCatalogView;
  presentation: PluginDetailPresentation;
  detail: PluginDetail;
}) {
  const { writes, controls } = session;
  const { setError } = writes;
  const { detailsOpen, setDetailsOpen, copiedDigest, setCopiedDigest } = controls;
  const { displayedError } = operations;
  const { marketFor } = catalogView;
  const { catalogInterface, catalogChanged, detailDigest, detailSupport, componentWarning } =
    presentation;
  const { t } = useI18n();
  return (
    <>
      <div className="plugin-detail-setting-row">
        <div>
          <h3>{t("settings.pluginCenter.sourceAndInstallationDetails")}</h3>
          <p>{t("settings.pluginCenter.viewThePluginSSourceInstallationInformation")}</p>
        </div>
        <Button
          variant="outline"
          aria-expanded={detailsOpen}
          aria-controls="plugin-source-details"
          onClick={() => setDetailsOpen((value) => !value)}
        >
          {detailsOpen
            ? t("settings.pluginCenter.hideDetails")
            : t("settings.pluginCenter.viewDetails")}
        </Button>
      </div>
      {detailsOpen && (
        <div id="plugin-source-details" className="plugin-source-details">
          <dl className="plugin-metadata">
            <dt>{t("settings.pluginCenter.source2")}</dt>
            <dd>
              {officialMarket(marketFor(detail)?.sourceUrl)
                ? t("settings.pluginCenter.openaiPluginMarketplace")
                : marketFor(detail)?.name ||
                  detail.sourceKind ||
                  t("settings.pluginCenter.localPluginPackage")}
            </dd>
            {detail.installedDigest && (
              <>
                <dt>{t("settings.pluginCenter.currentInstallationSnapshot")}</dt>
                <dd>
                  <code>
                    {detail.installedDigest.slice(0, 8)}…{detail.installedDigest.slice(-8)}
                  </code>{" "}
                  <Button
                    variant="link"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(detail.installedDigest!);
                        setCopiedDigest(true);
                      } catch {
                        setError({
                          message: {
                            id: "settings.pluginCenter.couldNotCopyTheContentDigest",
                          },
                        });
                      }
                    }}
                  >
                    {copiedDigest
                      ? t("settings.pluginCenter.fullDigestCopied")
                      : t("settings.pluginCenter.copyFullDigest")}
                  </Button>
                </dd>
              </>
            )}
            {detail.installed && (
              <>
                <dt>{t("settings.pluginCenter.catalogContents")}</dt>
                <dd>
                  {!catalogChanged
                    ? t("settings.pluginCenter.matchesInstalledSnapshot")
                    : t("settings.pluginCenter.differsFromInstalledSnapshot")}
                </dd>
              </>
            )}
            {detail.version && (
              <>
                <dt>{t("settings.pluginCenter.catalogVersion")}</dt>
                <dd>{detail.version}</dd>
              </>
            )}
          </dl>
          {Array.isArray(catalogInterface.capabilities) &&
            catalogInterface.capabilities.length > 0 && (
              <>
                <h3>{t("settings.pluginCenter.capabilitiesDeclaredByCatalog")}</h3>
                <ul>
                  {catalogInterface.capabilities.map((capability: string) => (
                    <li key={capability}>{capability}</li>
                  ))}
                </ul>
              </>
            )}
          {!componentWarning && (
            <PluginComponentSupport
              report={detailSupport}
              digest={detailDigest}
              installed={detail.installed}
            />
          )}
          <SettingsDisclosure title={t("settings.pluginCenter.technicalDetails")}>
            <dl className="plugin-metadata">
              <dt>{t("settings.pluginCenter.pluginID")}</dt>
              <dd>{detail.id}</dd>
              <dt>{t("settings.pluginCenter.sourceSnapshotPath")}</dt>
              <dd>{detail.source}</dd>
              <dt>{t("settings.pluginCenter.catalogComponents")}</dt>
              <dd>{detail.components.join("、") || t("settings.pluginCenter.none")}</dd>
              <dt>{t("settings.pluginCenter.catalogContentDigest")}</dt>
              <dd>{detail.sourceDigest}</dd>
              {detail.admissionDigest && (
                <>
                  <dt>{t("settings.pluginCenter.definitionReviewDigest")}</dt>
                  <dd>{detail.admissionDigest}</dd>
                </>
              )}
              {detail.installedDigest && (
                <>
                  <dt>{t("settings.pluginCenter.installedSnapshotDigest")}</dt>
                  <dd>{detail.installedDigest}</dd>
                </>
              )}
              {detail.installedSourceDigest && (
                <>
                  <dt>{t("settings.pluginCenter.installedContentDigest")}</dt>
                  <dd>{detail.installedSourceDigest}</dd>
                </>
              )}
            </dl>
            {detail.catalogSource !== undefined && (
              <pre>{JSON.stringify(detail.catalogSource, null, 2)}</pre>
            )}
            {!!detail.diagnostics.length && (
              <>
                <h3>{t("settings.pluginCenter.catalogPackageDiagnostics")}</h3>
                <ul>
                  {detail.diagnostics.map((text, index) => (
                    <li key={index}>{text}</li>
                  ))}
                </ul>
              </>
            )}
            {displayedError && <pre>{failureText(displayedError, t)}</pre>}
          </SettingsDisclosure>
          {catalogChanged && detail.skills.length > 0 && (
            <SettingsDisclosure title={t("settings.pluginCenter.catalogPackageSkills")}>
              <ul>
                {detail.skills.map((skill) => (
                  <li key={skill.id}>
                    <strong>{skill.name}</strong>
                    <p>{skill.description}</p>
                  </li>
                ))}
              </ul>
            </SettingsDisclosure>
          )}
        </div>
      )}
    </>
  );
}

import { Button } from "@areal/ui-web";
import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { useI18n } from "../i18n/IntlProvider.js";
import type { Data } from "../services.js";
import { scheduleProject } from "./scheduleClient.js";
import { formatWarningReason } from "./taskPresentation.js";

/** 将多个项目级调度告警折叠成一条安静的页内提示栏，展开后按行展示受影响项目。 */
export function ScheduleWarningsNotice({
  warnings,
  projects,
  labels,
}: {
  warnings: Data[];
  projects: Data[];
  labels?: ReadonlyMap<string, string>;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  if (!warnings.length) return null;
  const summary = t("operations.schedules.warningsSummary", { count: warnings.length });
  return (
    <section
      className="task-warnings-notice"
      data-testid="task-warnings-notice"
      data-expanded={expanded ? "true" : "false"}
      aria-label={summary}
    >
      <Button
        type="button"
        variant="row"
        align="start"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="task-warnings-trigger-content">
          <span className="task-warnings-trigger-main">
            <span className="task-warnings-dot" aria-hidden="true" />
            <span>{summary}</span>
          </span>
          <span className="task-warnings-chevron" aria-hidden="true">
            <ChevronDown size={15} />
          </span>
        </span>
      </Button>
      {expanded && (
        <ul id={panelId} className="task-warnings-list">
          {warnings.map((warning, index) => {
            const matched = scheduleProject(projects, warning.projectId);
            const name =
              (matched ? labels?.get(matched.id) : undefined) ?? matched?.name ?? warning.projectId;
            return (
              <li
                key={`${warning.projectId ?? ""}-${warning.reason ?? ""}-${index}`}
                className="task-warnings-item"
              >
                <span className="task-warnings-project">{name}</span>
                <span className="task-warnings-reason">
                  {formatWarningReason(warning.reason, t)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

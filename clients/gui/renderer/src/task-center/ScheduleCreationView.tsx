import { useI18n } from "../i18n/IntlProvider.js";
import { Button } from "../components/ui/button.js";
import { useState, type ReactNode } from "react";
import { FeedbackNotice } from "../FeedbackNotice.js";
import type { useScheduleCreation } from "./useScheduleCreation.js";
import { ScheduledWorkspace } from "../ScheduledTasks.js";
import { AutomationTemplateDialog } from "@areal/ui/compositions";
import {
  CalendarClock,
  GitPullRequest,
  ListChecks,
  Newspaper,
  FileSearch,
  BookOpen,
  Activity,
} from "lucide-react";

export type CreationViewState = ReturnType<typeof useScheduleCreation>;
export function ScheduleCreationView({
  state,
  creating,
  connected,
  detailOpen,
  setCreating,
}: {
  state: CreationViewState;
  creating: boolean;
  connected: boolean;
  detailOpen: boolean;
  setCreating: (v: boolean) => void;
}) {
  const {
    creationError,
    creationTone,
    creationRequestId,
    creationChecked,
    creatingRequest,
    beginCreate,
    retainCreation,
  } = state;
  const { t } = useI18n();
  const [previewTemplate, setPreviewTemplate] = useState<{
    title: string;
    description: string;
    icon: ReactNode;
  } | null>(null);
  return (
    <>
      {creating && (
        <main className="task-conversation" aria-label={t("operations.schedules.newLabel")}>
          <header>
            <h2>{t("operations.schedules.newTitle")}</h2>
            <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>
              {t("common.close")}
            </Button>
          </header>
          {creationError && (
            <FeedbackNotice
              transient={false}
              tone={creationTone}
              requestId={creationRequestId}
              message={creationError}
              actions={
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!connected || creatingRequest.current}
                    onClick={() => void beginCreate()}
                  >
                    {t("recovery.checkOriginal")}
                  </Button>
                  {creationChecked && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={creatingRequest.current}
                      onClick={retainCreation}
                    >
                      {t("operations.schedules.retainCreation")}
                    </Button>
                  )}
                </>
              }
            />
          )}
          {!creationError && (
            <div className="task-conversation-pending">
              <p role="status">{t("operations.schedules.opening")}</p>
            </div>
          )}
        </main>
      )}
      {!detailOpen && (
        <ScheduledWorkspace.Welcome
          icon={<CalendarClock size={32} />}
          title="安排任务"
          description={t("operations.schedules.intro")}
        >
          {(
            [
              [
                GitPullRequest,
                "检查仓库进展",
                "检查我指定仓库的公开提交与 PR，整理进展和待处理事项。",
              ],
              [ListChecks, "整理每日计划", "回顾我提供的计划，整理当天待办和需要关注的事项。"],
              [Newspaper, "跟踪行业动态", "整理最近的 AI 行业动态，附上原始来源。"],
              [FileSearch, "整理研究线索", "回顾研究资料，整理关键发现和待验证的问题。"],
              [BookOpen, "每周知识回顾", "回顾我提供的本周记录，总结结论与下一步。"],
              [Activity, "跟踪产品变化", "检查我指定产品的公开更新，列出需要关注的变化。"],
            ] as const
          ).map(([Icon, title, description]) => (
            <ScheduledWorkspace.Template
              key={title}
              icon={<Icon size={18} />}
              title={title}
              description={description}
              onClick={() => setPreviewTemplate({ title, description, icon: <Icon size={16} /> })}
              disabled={!connected}
            />
          ))}
        </ScheduledWorkspace.Welcome>
      )}
      <AutomationTemplateDialog
        open={previewTemplate !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewTemplate(null);
        }}
        title={previewTemplate?.title ?? ""}
        scheduleSummary="按需配置运行频率 · 创建后可随时暂停或修改"
        prompt={previewTemplate?.description ?? ""}
        hint="确认后将以此模板作为任务提示词进入创建流程。"
        icon={previewTemplate?.icon}
        onConfirm={() => {
          if (previewTemplate) void beginCreate(previewTemplate.description);
        }}
      />
    </>
  );
}

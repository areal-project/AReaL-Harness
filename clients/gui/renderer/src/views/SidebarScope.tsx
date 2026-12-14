import { ConfirmDialog } from "@areal/ui";
import { createContext, memo, useContext, useState, type ReactNode } from "react";
import { Button } from "../components/ui/button.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/IntlProvider.js";
import type {
  SidebarActions,
  SidebarSection,
  useSidebarNavigation,
} from "../state/useSidebarNavigation.js";

const SidebarViewContext = createContext<ReturnType<typeof useSidebarNavigation> | null>(null);
const SidebarActionsContext = createContext<SidebarActions | null>(null);
export const ArchiveConfirmContext = createContext<() => Promise<boolean>>(async () => false);

/** 仅供容器组件（SidebarContent / SidebarSearch）消费，叶子行与项目分组禁止订阅。 */
export function useSidebarContext() {
  const context = useContext(SidebarViewContext);
  if (!context) throw new Error("Sidebar context is missing");
  return context;
}

/** 供叶子行与项目分组消费的引用稳定动作上下文，流式更新期间绝不触发未变节点重渲染。 */
export function useSidebarActions() {
  const context = useContext(SidebarActionsContext);
  if (!context) throw new Error("Sidebar actions context is missing");
  return context;
}

const SidebarRename = memo(function SidebarRename({
  rename,
  setRename,
  renameText,
  setRenameText,
  action,
}: {
  rename: ReturnType<typeof useSidebarNavigation>["rename"];
  setRename: ReturnType<typeof useSidebarNavigation>["setRename"];
  renameText: string;
  setRenameText: ReturnType<typeof useSidebarNavigation>["setRenameText"];
  action: ReturnType<typeof useSidebarNavigation>["action"];
}) {
  const { t } = useI18n();
  if (!rename) return null;
  return (
    <Dialog open onOpenChange={(open) => !open && setRename(null)}>
      <DialogContent className="max-w-[min(calc(var(--reading-width)/2),calc(100%-var(--spacing-field)*2))]">
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            if (!renameText.trim()) return;
            void action("library", { ...rename, title: renameText.trim() })
              .then(() => setRename(null))
              .catch(() => {});
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("common.navigation.rename")}</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            aria-label={t("common.navigation.name")}
            maxLength={200}
            value={renameText}
            onChange={(e) => setRenameText(e.target.value)}
          />
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              {t("common.navigation.cancel")}
            </DialogClose>
            <Button type="submit" disabled={!renameText.trim()}>
              {t("common.navigation.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
});

const SidebarCreateSection = memo(function SidebarCreateSection({
  open,
  setOpen,
  title,
  setTitle,
  organize,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  title: string;
  setTitle: (title: string) => void;
  organize: ReturnType<typeof useSidebarNavigation>["organize"];
}) {
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState(false);
  if (!open) return null;
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !submitting) setOpen(false);
      }}
    >
      <DialogContent className="max-w-[min(calc(var(--reading-width)/2),calc(100%-var(--spacing-field)*2))]">
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = title.trim();
            if (!trimmed || submitting) return;
            setSubmitting(true);
            void organize({ operation: "createSection", title: trimmed })
              .then((ok) => {
                if (ok) {
                  setTitle("");
                  setOpen(false);
                }
              })
              .finally(() => setSubmitting(false));
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("common.navigation.newSection")}</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            aria-label={t("common.navigation.newSectionPlaceholder")}
            placeholder={t("common.navigation.newSectionPlaceholder")}
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={submitting} />}>
              {t("common.navigation.cancel")}
            </DialogClose>
            <Button type="submit" disabled={!title.trim() || submitting}>
              {t("common.navigation.createSectionAction")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
});

const SidebarDeleteSection = memo(function SidebarDeleteSection({
  deletingSection,
  setDeletingSection,
  pending,
  onConfirm,
}: {
  deletingSection: SidebarSection | null;
  setDeletingSection: (section: SidebarSection | null) => void;
  pending: boolean;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useI18n();
  if (!deletingSection) return null;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) setDeletingSection(null);
      }}
      title={t("common.navigation.deleteSectionQuestion", {
        section: deletingSection.title,
      })}
      description={t("common.navigation.deleteSectionDetail")}
      confirmLabel={t("common.navigation.deleteSection")}
      cancelLabel={t("common.navigation.keepSection")}
      tone="destructive"
      pending={pending}
      onConfirm={() => void onConfirm()}
    />
  );
});

/** 侧栏状态与归档确认的提供者，重命名与分组对话框按需挂载且不订阅高频流式上下文。 */
export function SidebarScope(props: {
  model: ReturnType<typeof useSidebarNavigation>;
  confirmArchive: () => Promise<boolean>;
  children: ReactNode;
}) {
  const { model } = props;
  return (
    <SidebarActionsContext.Provider value={model.actions}>
      <SidebarViewContext.Provider value={model}>
        <ArchiveConfirmContext.Provider value={props.confirmArchive}>
          {props.children}
          <SidebarRename
            rename={model.rename}
            setRename={model.setRename}
            renameText={model.renameText}
            setRenameText={model.setRenameText}
            action={model.action}
          />
          <SidebarCreateSection
            open={model.createSectionOpen}
            setOpen={model.setCreateSectionOpen}
            title={model.createSectionTitle}
            setTitle={model.setCreateSectionTitle}
            organize={model.organize}
          />
          <SidebarDeleteSection
            deletingSection={model.deletingSection}
            setDeletingSection={model.setDeletingSection}
            pending={model.deletingSectionPending}
            onConfirm={model.confirmDeleteSection}
          />
        </ArchiveConfirmContext.Provider>
      </SidebarViewContext.Provider>
    </SidebarActionsContext.Provider>
  );
}

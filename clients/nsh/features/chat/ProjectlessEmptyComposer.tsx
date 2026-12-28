import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { windowState } from "nsh/desktop";
import { Icon } from "nsh-icon";
import {
  ArrowUp,
  Check,
  ChevronDown,
  FolderPlus,
  Plus,
  ShieldCheck,
  X,
} from "nsh-icon-lucide";
import {
  Button,
  DropdownMenu,
  DropdownMenuItem,
  Spinner,
} from "nsh-longbridge";
import { statusText, tr } from "../../shared/i18n";
import {
  BREAKPOINTS,
  composerSurfaceColors,
  iconClassFor,
  transcriptHorizontalPadding,
} from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { ContextMeterTrigger } from "./ComposerControls";
import type { ShellHostAdapter } from "./types";

type ProjectlessModelItem = {
  providerId?: string;
  modelId?: string;
  name?: string;
  available?: boolean;
};

/**
 * 无项目工作台就绪态（1:1 对齐 Electron ProjectlessDraft）：
 * - 居中单行欢迎标题 + 底部圆角输入卡 + 贴合顶部的 "Work outside a project" 环境条；
 * - 真实接入 Host `projectless.command`（catalog 读取可用模型，提交时 prepare 申请真实项目外目录），绝不伪造输入。
 */
export function ProjectlessEmptyComposer(props: {
  host: ShellHostAdapter;
  canAddProject: boolean;
  busy: boolean;
  onAddProject: () => void;
  onPreparedSend: (projectId: string, initialText: string) => Promise<void>;
  onOpenModelsSettings?: () => void;
}) {
  const text = signal("");
  const preparing = signal(false);
  const error = signal("");
  const modelLabel = signal("");
  let disposed = false;
  let requestId = "";

  cleanup(() => {
    disposed = true;
  });

  if (props.host.projectlessCatalog) {
    void props.host
      .projectlessCatalog()
      .then((raw) => {
        if (disposed || !raw) return;
        const last = (raw as { lastAcceptedModel?: { model?: { modelId?: string } } })
          .lastAcceptedModel?.model?.modelId;
        const list = Array.isArray((raw as { models?: ProjectlessModelItem[] }).models)
          ? ((raw as { models: ProjectlessModelItem[] }).models)
          : [];
        const chosen =
          (last && list.find((m) => m.modelId === last && m.available !== false)) ||
          list.find((m) => m.available !== false) ||
          list[0];
        if (chosen) {
          modelLabel.set(chosen.name?.trim() || chosen.modelId?.trim() || "");
        }
      })
      .catch(() => {
        // 目录加载失败保持静默，由提交路径给出明确错误提示。
      });
  }

  const handleSubmit = async () => {
    const trimmed = text().trim();
    if (!trimmed || preparing() || props.busy || !props.host.prepareProjectless) return;
    preparing.set(true);
    error.set("");
    try {
      if (!requestId) {
        requestId = crypto.randomUUID();
      }
      const prepared = await props.host.prepareProjectless(requestId);
      if (disposed) return;
      requestId = "";
      const draft = trimmed;
      text.set("");
      await props.onPreparedSend(prepared.projectId, draft);
    } catch (e) {
      if (!disposed) error.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) preparing.set(false);
    }
  };

  const horizontalPadding = () =>
    transcriptHorizontalPadding(windowState()?.contentBounds.size.width ?? 1120);

  return (
    <View
      testID="workspace.empty"
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
        justifyContent: "space-between",
      }}
    >
      {/* 居中欢迎标题 */}
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingLeft: horizontalPadding(),
          paddingRight: horizontalPadding(),
        }}
      >
        <Text
          style={{
            fontSize: 26,
            fontWeight: "500",
            color: surfacePalette(colorScheme()).text,
            textAlign: "center",
          }}
        >
          {tr("What would you like to build?")}
        </Text>
      </View>

      {/* 底部居中贴合式 "Work outside a project" 环境条 + 圆角 20pt 输入卡 */}
      <View
        style={{
          width: "100%",
          maxWidth: BREAKPOINTS.chatTrackWidth,
          alignSelf: "center",
          paddingLeft: horizontalPadding(),
          paddingRight: horizontalPadding(),
          paddingTop: 6,
          paddingBottom: 20,
          gap: 0,
        }}
      >
        {() =>
          error() ? (
            <View style={{ paddingBottom: tokens.spacing.xs }}>
              <Text
                testID="projectless.error"
                role="alert"
                style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).warningText }}
              >
                {statusText(error())}
              </Text>
            </View>
          ) : null
        }

        {/* 贴合在输入卡顶部的项目外环境条 */}
        <View
          testID="projectless.envStrip"
          style={{
            marginLeft: 12,
            marginRight: 12,
            height: 34,
            paddingLeft: 10,
            paddingRight: 10,
            borderTopLeftRadius: 12,
            borderTopRightRadius: 12,
            borderWidth: 1,
            borderBottomWidth: 0,
            borderColor: composerSurfaceColors(colorScheme()).border,
            backgroundColor: surfacePalette(colorScheme()).surface,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <DropdownMenu
            placement="top"
            align="start"
            contentStyle={{
              backgroundColor: surfacePalette(colorScheme()).surfaceElevated,
              borderColor: surfacePalette(colorScheme()).borderStrong,
              borderWidth: 1,
            }}
            trigger={
              <Button
                variant="ghost"
                size="xs"
                testID="projectless.envTrigger"
                accessibilityLabel={tr("Work outside a project")}
                labelStyle={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}
              >
                <Icon icon={X} size={12} class={iconClassFor(colorScheme(), "muted")} />
                {tr("Work outside a project")}
              </Button>
            }
          >
            <DropdownMenuItem
              testID="empty.addProject"
              disabled={!props.canAddProject || props.busy}
              labelStyle={{ color: surfacePalette(colorScheme()).text }}
              onSelect={props.onAddProject}
            >
              <Icon icon={FolderPlus} size={13} class={iconClassFor(colorScheme(), "muted")} />
              {tr("Open project")}
            </DropdownMenuItem>
            <DropdownMenuItem
              testID="projectless.stayProjectless"
              labelStyle={{ color: surfacePalette(colorScheme()).text }}
              onSelect={() => {}}
            >
              <Icon icon={Check} size={13} class={iconClassFor(colorScheme(), "default")} />
              {tr("Work outside a project")}
            </DropdownMenuItem>
          </DropdownMenu>
          {() =>
            preparing() ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Spinner size="sm" />
                <Text style={{ fontSize: tokens.typography.micro, color: surfacePalette(colorScheme()).muted }}>
                  {tr("Preparing workspace…")}
                </Text>
              </View>
            ) : null
          }
        </View>

        {/* 圆角 20pt 输入卡 */}
        <View
          testID="projectless.composer.card"
          style={{
            borderRadius: 20,
            borderWidth: 1,
            borderColor: composerSurfaceColors(colorScheme()).border,
            backgroundColor: composerSurfaceColors(colorScheme()).bg,
            paddingLeft: 12,
            paddingRight: 8,
            paddingTop: 12,
            paddingBottom: 8,
            gap: 0,
          }}
        >
          <Input
            testID="projectless.composer.input"
            role="textbox"
            accessibilityLabel={tr("New conversation message")}
            multiline
            submitBehavior="submit"
            placeholder={tr("Describe the task, @ to reference files, / for commands")}
            value={text()}
            onChange={(e) => text.set(e.value)}
            onSubmit={() => void handleSubmit()}
            style={{
              minHeight: 44,
              paddingTop: 4,
              paddingBottom: 4,
              fontSize: tokens.typography.body,
              color: surfacePalette(colorScheme()).text,
            }}
          />

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Button
                variant="ghost"
                size="xs"
                iconOnly
                testID="projectless.addProjectAction"
                accessibilityLabel={tr("Open project")}
                disabled={!props.canAddProject || props.busy}
                onPress={props.onAddProject}
              >
                <Icon icon={Plus} size={15} class={iconClassFor(colorScheme(), "muted")} />
              </Button>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingLeft: 6,
                  paddingRight: 6,
                  height: 26,
                }}
              >
                <Icon icon={ShieldCheck} size={14} class={iconClassFor(colorScheme(), "muted")} />
                <Text style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}>
                  {tr("Review for me")}
                </Text>
              </View>
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 2 }}>
              {() =>
                modelLabel() ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    testID="projectless.modelLabel"
                    disabled={!props.onOpenModelsSettings}
                    onPress={() => props.onOpenModelsSettings?.()}
                    labelStyle={{ fontSize: tokens.typography.meta, fontWeight: "500", color: surfacePalette(colorScheme()).text }}
                  >
                    {modelLabel()}
                    <Icon icon={ChevronDown} size={12} class={iconClassFor(colorScheme(), "muted")} />
                  </Button>
                ) : null
              }
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  paddingLeft: 6,
                  paddingRight: 6,
                  height: 26,
                }}
              >
                <Text style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}>
                  {tr("Default")}
                </Text>
                <Icon icon={ChevronDown} size={12} class={iconClassFor(colorScheme(), "muted")} />
              </View>
              <ContextMeterTrigger
                usage={() => ({ kind: "idle" })}
                open={() => false}
                disabled={() => true}
                onToggle={() => {}}
              />
            </View>

            {() => {
              const scheme = colorScheme();
              const palette = surfacePalette(scheme);
              const disabled = !text().trim() || preparing() || props.busy;
              return (
                <BaseButton
                  testID="projectless.composer.send"
                  accessibilityLabel={tr("Send")}
                  disabled={disabled}
                  onPress={() => void handleSubmit()}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 999,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: palette.accent,
                    opacity: disabled ? 0.38 : 1,
                  }}
                >
                  <Icon icon={ArrowUp} size={16} class={iconClassFor(scheme, "inverted")} />
                </BaseButton>
              );
            }}
          </View>
        </View>
      </View>
    </View>
  );
}

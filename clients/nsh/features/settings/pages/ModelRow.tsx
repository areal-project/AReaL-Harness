import { Text, View, colorScheme, signal } from "nsh";
import { Icon } from "nsh-icon";
import { ChevronDown, ChevronUp, Pencil, Trash2 } from "nsh-icon-lucide";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  ScrollArea,
  Select,
  Separator,
} from "nsh-longbridge";
import { SettingsNotice, SettingsSwitch } from "../../../components/settings-kit";
import { statusText, tr } from "../../../shared/i18n";
import { iconClassFor } from "../../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import { effortLabel } from "../../chat/composer/uiHelpers";
import { editModel, reasoningLevels, type EditableModel } from "../settingsController";

type ReasoningLevel = (typeof reasoningLevels)[number];

function errMsg(error: unknown): string {
  return statusText(error instanceof Error ? error.message : String(error));
}

function parseOptionalInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : Number.NaN;
}

export function formatModelMeta(model: EditableModel): string {
  const title = model.displayName?.trim();
  const parts: string[] = [];
  if (title && title !== model.id) parts.push(model.id);
  if (model.parameters?.contextWindowTokens) {
    parts.push(`${Math.round(model.parameters.contextWindowTokens / 1000)}k`);
  }
  if (model.capabilities?.reasoning) parts.push(tr("Reasoning"));
  if (model.capabilities?.vision) parts.push(tr("Vision"));
  if (model.capabilities?.tools) parts.push(tr("Tools"));
  return parts.join(" · ");
}

export function ModelRow(props: {
  model: EditableModel;
  divider?: boolean;
  disabled?: boolean;
  onToggle: () => void;
  onEdit: () => void;
}) {
  const scheme = () => colorScheme();
  const palette = () => surfacePalette(scheme());
  const title = () => props.model.displayName?.trim() || props.model.id;
  const meta = () => formatModelMeta(props.model);

  return (
    <View testID={`settings.models.modelRow.${props.model.id}`}>
      {() =>
        props.divider ? (
          <Separator
            style={{
              height: hairlineTokens(scheme()).width,
              backgroundColor: hairlineTokens(scheme()).resting,
            }}
          />
        ) : null
      }
      <View
        class={
          props.disabled
            ? "flex-row items-center justify-between gap-3 py-2.5 opacity-55"
            : "flex-row items-center justify-between gap-3 py-2.5"
        }
      >
        <View class="flex-1 min-w-0 gap-0.5">
          <Text
            style={{
              fontSize: tokens.typography.meta,
              fontWeight: "500",
              color: props.model.enabled === false ? palette().muted : palette().text,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {title()}
          </Text>
          {() =>
            meta() ? (
              <Text
                style={{
                  fontSize: tokens.typography.micro,
                  color: palette().muted,
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {meta()}
              </Text>
            ) : null
          }
        </View>
        <View class="flex-row items-center gap-2 shrink-0">
          <SettingsSwitch
            testID={`settings.models.modelToggle.${props.model.id}`}
            size="sm"
            checked={props.model.enabled !== false}
            disabled={props.disabled}
            accessibilityLabel={title()}
            onChange={() => props.onToggle()}
          />
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            testID={`settings.models.modelEdit.${props.model.id}`}
            accessibilityLabel={tr("Edit model")}
            disabled={props.disabled}
            onPress={() => props.onEdit()}
          >
            <Icon icon={Pencil} size={13} class={iconClassFor(scheme(), "muted")} />
          </Button>
        </View>
      </View>
    </View>
  );
}

export function ModelEditorDialog(props: {
  open: () => boolean;
  initial: () => { model: EditableModel; previousId?: string } | null;
  others: () => EditableModel[];
  canMoveUp?: () => boolean;
  canMoveDown?: () => boolean;
  onMoveUp?: (id: string) => void;
  onMoveDown?: (id: string) => void;
  onRemove?: (id: string) => void;
  onSave: (model: EditableModel, previousId?: string) => void;
  onClose: () => void;
}) {
  const idDraft = signal("");
  const displayNameDraft = signal("");
  const enabledDraft = signal(true);
  const ctxWindowDraft = signal("");
  const maxOutputDraft = signal("");
  const toolsDraft = signal(true);
  const visionDraft = signal(false);
  const reasoningDraft = signal(false);
  const effortOptionsDraft = signal<ReasoningLevel[]>([]);
  const defaultEffortDraft = signal<string>("none");
  const validationError = signal("");
  let loadedSig = "";

  const syncFromInitial = () => {
    const entry = props.initial();
    if (!entry) return;
    const sig = `${entry.previousId ?? "new"}:${entry.model.id}:${entry.model.displayName ?? ""}:${String(entry.model.enabled)}`;
    if (sig === loadedSig) return;
    loadedSig = sig;
    const m = entry.model;
    const hasReasoning = m.capabilities?.reasoning === true;
    const opts = (m.capabilities?.reasoningEffortOptions ?? []).filter((lvl): lvl is ReasoningLevel =>
      reasoningLevels.some((v) => v === lvl),
    );
    queueMicrotask(() => {
      idDraft.set(m.id ?? "");
      displayNameDraft.set(m.displayName ?? "");
      enabledDraft.set(m.enabled !== false);
      ctxWindowDraft.set(
        m.parameters?.contextWindowTokens != null ? String(m.parameters.contextWindowTokens) : "",
      );
      maxOutputDraft.set(
        m.parameters?.maxOutputTokens != null ? String(m.parameters.maxOutputTokens) : "",
      );
      toolsDraft.set(m.capabilities?.tools !== false);
      visionDraft.set(m.capabilities?.vision === true);
      reasoningDraft.set(hasReasoning);
      effortOptionsDraft.set(hasReasoning ? opts : []);
      defaultEffortDraft.set(hasReasoning ? (m.parameters?.reasoningEffort ?? "none") : "none");
      validationError.set("");
    });
  };

  const handleConfirm = () => {
    const entry = props.initial();
    if (!entry) return;
    validationError.set("");
    try {
      const ctxTokens = parseOptionalInt(ctxWindowDraft());
      const outTokens = parseOptionalInt(maxOutputDraft());
      const reasoningOn = reasoningDraft();
      const chosenEfforts = reasoningOn ? effortOptionsDraft() : undefined;
      const chosenDefaultEffort =
        reasoningOn && defaultEffortDraft() !== "none"
          ? (defaultEffortDraft() as ReasoningLevel)
          : undefined;
      const candidate: EditableModel = {
        ...entry.model,
        id: idDraft(),
        ...(displayNameDraft().trim()
          ? { displayName: displayNameDraft().trim() }
          : { displayName: undefined }),
        enabled: enabledDraft(),
        parameters: {
          ...entry.model.parameters,
          contextWindowTokens: ctxTokens,
          maxOutputTokens: outTokens,
          reasoningEffort: chosenDefaultEffort,
          ...(reasoningOn ? {} : { reasoningSummary: undefined }),
        },
        capabilities: {
          tools: toolsDraft(),
          vision: visionDraft(),
          reasoning: reasoningOn,
          ...(reasoningOn && chosenEfforts && chosenEfforts.length > 0
            ? { reasoningEffortOptions: chosenEfforts }
            : {}),
        },
      };
      const others = props
        .others()
        .filter((o) => o.id !== (entry.previousId ?? entry.model.id));
      const validated = editModel(candidate, others, entry.previousId);
      loadedSig = "";
      props.onSave(validated, entry.previousId);
    } catch (error) {
      validationError.set(errMsg(error));
    }
  };

  return (
    <View>
      {() => {
        if (!props.open()) {
          loadedSig = "";
          return null;
        }
        syncFromInitial();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const entry = props.initial();
        const isNew = !entry?.previousId;
        const targetId = entry?.previousId;

        return (
          <Dialog
            open={true}
            onOpenChange={(ev) => {
              if (!ev.open) {
                loadedSig = "";
                props.onClose();
              }
            }}
          >
            <DialogContent testID="settings.models.modelEditor">
              <DialogHeader>
                <DialogTitle>{isNew ? tr("Add Model") : tr("Edit Model")}</DialogTitle>
                <DialogDescription>
                  {tr("Configure model identifier, token limits, and reasoning capabilities.")}
                </DialogDescription>
              </DialogHeader>

              <ScrollArea class="max-h-[420px]">
                <View class="gap-2.5 pr-1">
                  {validationError() ? (
                    <SettingsNotice
                      testID="settings.models.modelEditor.error"
                      tone="error"
                      compact
                      message={validationError()}
                    />
                  ) : null}

                  <View class="gap-1">
                    <Text class="text-xs font-semibold text-foreground">
                      {tr("Model ID")}
                    </Text>
                    <Input
                      testID="settings.models.modelEditor.id"
                      size="sm"
                      placeholder={tr("e.g. gpt-5.4")}
                      value={idDraft()}
                      onChange={(e) => idDraft.set(e.value)}
                    />
                  </View>

                  <View class="gap-1">
                    <Text class="text-xs font-semibold text-foreground">
                      {tr("Display Name")}
                    </Text>
                    <Input
                      testID="settings.models.modelEditor.displayName"
                      size="sm"
                      placeholder={tr("Optional friendly label")}
                      value={displayNameDraft()}
                      onChange={(e) => displayNameDraft.set(e.value)}
                    />
                  </View>

                  <View class="flex-row gap-2.5">
                    <View class="flex-1 gap-1">
                      <Text class="text-xs font-semibold text-foreground">
                        {tr("Context Window (max 2,000,000)")}
                      </Text>
                      <Input
                        testID="settings.models.modelEditor.contextWindow"
                        size="sm"
                        placeholder={tr("e.g. 200000")}
                        value={ctxWindowDraft()}
                        onChange={(e) => ctxWindowDraft.set(e.value)}
                      />
                    </View>
                    <View class="flex-1 gap-1">
                      <Text class="text-xs font-semibold text-foreground">
                        {tr("Max Output Tokens")}
                      </Text>
                      <Input
                        testID="settings.models.modelEditor.maxOutput"
                        size="sm"
                        placeholder={tr("e.g. 16384")}
                        value={maxOutputDraft()}
                        onChange={(e) => maxOutputDraft.set(e.value)}
                      />
                    </View>
                  </View>

                  <Separator />

                  <View class="gap-1.5">
                    <Text class="text-xs font-semibold text-foreground">
                      {tr("Capabilities")}
                    </Text>
                    <View class="flex-row flex-wrap gap-3">
                      <View class="flex-row items-center gap-1.5">
                        <SettingsSwitch
                          testID="settings.models.modelEditor.enabled"
                          size="sm"
                          checked={enabledDraft()}
                          onChange={(e) => enabledDraft.set(e.checked)}
                        />
                        <Text class="text-xs text-foreground">
                          {tr("Enabled")}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1.5">
                        <SettingsSwitch
                          testID="settings.models.modelEditor.tools"
                          size="sm"
                          checked={toolsDraft()}
                          onChange={(e) => toolsDraft.set(e.checked)}
                        />
                        <Text class="text-xs text-foreground">
                          {tr("Tools")}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1.5">
                        <SettingsSwitch
                          testID="settings.models.modelEditor.vision"
                          size="sm"
                          checked={visionDraft()}
                          onChange={(e) => visionDraft.set(e.checked)}
                        />
                        <Text class="text-xs text-foreground">
                          {tr("Vision")}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1.5">
                        <SettingsSwitch
                          testID="settings.models.modelEditor.reasoning"
                          size="sm"
                          checked={reasoningDraft()}
                          onChange={(e) => {
                            reasoningDraft.set(e.checked);
                            if (!e.checked) {
                              effortOptionsDraft.set([]);
                              defaultEffortDraft.set("none");
                            }
                          }}
                        />
                        <Text class="text-xs text-foreground">
                          {tr("Reasoning")}
                        </Text>
                      </View>
                    </View>
                  </View>

                  {reasoningDraft() ? (
                    <View class="gap-1.5">
                      <Text class="text-[11px] font-semibold text-muted-foreground">
                        {tr("Supported Reasoning Effort Levels")}
                      </Text>
                      <View class="flex-row flex-wrap gap-2">
                        {reasoningLevels.map((lvl) => {
                          const checked = effortOptionsDraft().includes(lvl);
                          return (
                            <View class="flex-row items-center gap-1">
                              <Checkbox
                                testID={`settings.models.modelEditor.effort.${lvl}`}
                                checked={checked}
                                onChange={(e) => {
                                  const next = e.checked
                                    ? [...effortOptionsDraft(), lvl]
                                    : effortOptionsDraft().filter((x) => x !== lvl);
                                  effortOptionsDraft.set(next);
                                }}
                              />
                              <Text class="text-[11px] text-foreground">
                                {effortLabel(lvl)}
                              </Text>
                            </View>
                          );
                        })}
                      </View>
                      <View class="gap-1">
                        <Text class="text-[11px] font-semibold text-muted-foreground">
                          {tr("Default Effort")}
                        </Text>
                        <Select
                          testID="settings.models.modelEditor.defaultEffort"
                          size="sm"
                          value={defaultEffortDraft()}
                          items={[
                            { value: "none", title: tr("None / Provider Default") },
                            ...reasoningLevels.map((lvl) => ({
                              value: lvl,
                              title: effortLabel(lvl),
                            })),
                          ]}
                          onChange={(e) => {
                            if (e.value) defaultEffortDraft.set(e.value);
                          }}
                        />
                      </View>
                    </View>
                  ) : null}

                  {targetId ? (
                    <View class="gap-2 pt-1">
                      <Separator />
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="xs"
                            testID="settings.models.modelEditor.moveUp"
                            disabled={!props.canMoveUp?.()}
                            onPress={() => {
                              loadedSig = "";
                              props.onMoveUp?.(targetId);
                            }}
                          >
                            <Icon icon={ChevronUp} size={13} class={iconClassFor(scheme, "default")} />
                            {tr("Move up")}
                          </Button>
                          <Button
                            variant="outline"
                            size="xs"
                            testID="settings.models.modelEditor.moveDown"
                            disabled={!props.canMoveDown?.()}
                            onPress={() => {
                              loadedSig = "";
                              props.onMoveDown?.(targetId);
                            }}
                          >
                            <Icon icon={ChevronDown} size={13} class={iconClassFor(scheme, "default")} />
                            {tr("Move down")}
                          </Button>
                        </View>
                        <Button
                          variant="destructive"
                          size="xs"
                          testID="settings.models.modelEditor.remove"
                          onPress={() => {
                            loadedSig = "";
                            props.onRemove?.(targetId);
                          }}
                        >
                          <Icon icon={Trash2} size={12} class={iconClassFor(scheme, "inverted")} />
                          {tr("Remove model")}
                        </Button>
                      </View>
                    </View>
                  ) : null}
                </View>
              </ScrollArea>

              <DialogFooter>
                <Button
                  variant="ghost"
                  size="sm"
                  testID="settings.models.modelEditor.cancel"
                  onPress={() => {
                    loadedSig = "";
                    props.onClose();
                  }}
                >
                  {tr("Cancel")}
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  testID="settings.models.modelEditor.save"
                  onPress={handleConfirm}
                >
                  {tr("Apply Model")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      }}
    </View>
  );
}

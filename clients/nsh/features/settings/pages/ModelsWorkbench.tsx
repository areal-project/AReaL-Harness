import { effortLabel } from "../../chat/composer/uiHelpers";
import { statusText, tr } from "../../../shared/i18n";
import { Image, Text, View, cleanup, colorScheme, signal } from "nsh";
import { openExternalUrl, validateHttpUrl } from "../../surfaces/launch";
import { Icon } from "nsh-icon";
import {
  Bot,
  Boxes,
  Check,
  ChevronDown,
  ChevronUp,
  Cloud,
  Eye,
  EyeOff,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  Wifi,
  Zap,
} from "nsh-icon-lucide";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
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
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
} from "nsh-longbridge";
import type {
  MutationReceipt,
  SubscriptionNetwork,
  SubscriptionSnapshot,
  WorkbenchProviderCommandParams,
  WorkbenchProviderConfig,
  WorkbenchProviderDefinition,
  WorkbenchProviderStatus,
} from "../../../../client-ts/generated/host-protocol";
import {
  SettingsGroup,
  SettingsNotice,
  SettingsRow,
  SettingsSearchInput,
  SettingsSwitch,
} from "../../../components/settings-kit";
import { iconClassFor, navSelectedFill } from "../../../ui-kit/design";
import { hairlineTokens, surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import {
  ModelsController,
  ProviderEditor,
  SettingsReader,
  SubscriptionController,
  isFirstSignIn,
  editModel,
  providerDraft,
  providerGroups,
  providerApplyNotice,
  reasoningLevels,
  type EditableModel,
  type NativeSettingsProjectItem,
  type SettingsTarget,
} from "../settingsController";
import {
  PendingUnknownBannerList,
  type SharedSettingsPageContext,
} from "./GeneralAndAppearancePages";

// NSH 不打包应用目录以外的图片，内嵌 Electron 的 provider-icons/model-provider-openai.png 原图。
const openaiMark = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAFAAAABQCAIAAAABc2X6AAAACXBIWXMAAAsTAAALEwEAmpwYAAANLElEQVR42u2bd6xU1RbGhypNeq/SERNKRAIEiHQhFCmh94B0FQgdlAAhtNAhoTfp1UR6kC5dpT0pAVSQrvT+0PfL/fJWds7cO8zMHRB0zh8nZ+a0/e3VvrX2Or6//mWbLwo4CjgKOAo4CjgK+N8F+M8///yv38af/zTAhjPw2VeM3PfyoBqS27dvHzt2bPPmzcuXL1+xYsXWrVtPnDhx//59nX3+/Hlck/JmADYADx48WLNmTePGjd95553EiRP7nC1p0qQFCxZs06YNs/D06VMu5hZufPMAS7BsX331VZEiRcCWIEEC9gkTJnzr/xto+WngP/jgg40bN3ow6yGvO2AJ9sqVK3Xr1hVUBAs8X2wbZwGfKFEi/ezQocO9e/e4/cmTJzZrHCD/Z8+eMRGRwu+LLFqMM3/+/AAAapIkSQTm7bffrlSpUpcuXQYPHjxo0KCOHTuWKVMmWbJkgs1lUvhy5coxWRJvXJYSf9i+SNkt+1OnTuXOnZuhg0Giy5s374QJEy5duuSBwfGZM2e++OKLDBkymC5IvYcOHdq0adOaNWt+9NFHTZo06dOnz+LFiy9evGgviqep+yLik9nfuXPn/fffl2xlol27duVPM0g082nMZhrLqVu3brVo0UJGziaD999SpEhRp06dTZs2CW18vLovUsrcs2dPoU0Qs02dOlUC8bdAgdfQz58/jxuXkKXeGDZ7/59Cjth/+uknbuQJfw9gjfvQoUOMjAFJk0ePHs2fCNNf/cwV37x5s2/fvohOaM17WdxyvR0X8FPXpEmTBiUPW86++ECVC+W4bdu2GiV7XLTFp1jjM7fMmTMnV65c0mQEKBNInTp1gwYNZs6cuW/fvv/EbPv37589ezYqAEhdLA3ieNKkSeFh9oVNpMx6T548mTZtWokC3/v999+b5P0d7I4dO3DR5p8lNGYKH37hwgV/F62fv/zyy6effiq3zy2aoPnz54eB2ReGxZpOTps2rXLlyky/6SQicgfhmit48E+6zA1a1apVO3LkiCfHkDf2ZBrffvttjhw5dLui3Y8//uiZ3AgDFpKHDx9ipZkzZzZnY4AhWC5gDeXu3bvDhg1DYyUfY1qFCxdevXq1wBiwWDmmzIcDPJYinzAzWaFGZl8Y1KJUqVKmk4xegKWZx48fd6ecg2XLluXLl08WaI4nffr0o0aNgmy7KuNCjRW2MO/cuVOkRY/i+SEpti8ktNu3bxdVSByzmQuVxNC3a9euCacmvlu3buaZdD37du3aYZMWtLjS/BmQ9u7dq1nzpFwuZuia6A17OJxr7ZEBrNHs2bNH3tKoBaJesmQJyZCQI0m01yT8+++/I0kLzhxUrFjxu+++c21bBxorPpnRC0n79u1//fVX/+RRV16+fDlbtmxG0UKyZF+QROq3334zkqz98OHDn8Vs+p+NAyUAevf169dlt+KYixYt0tClrq4/gzlCsBXVbDZRpTFjxpjaG2wddOrUyQIh7DV4KuILklq0atXKtAiOgbPRqUePHgUArHBVoUIF/W/jtgPwjB07NmPGjJZImrUL9rvvvrt27VrXsHUjmbaNB+cfvBn7glHmbdu2ubYKbVAeJ6MKAFgm0Lx5c13vmivb119/XbRoUSFkX6hQoXnz5rVu3VpPc90EuYTprcyY3MMCMpYSvBn7ghGv8lvpDy5H+qOnBwCMA5NKk/3oFvO9R48eBYNJlXkhbsn+5RpLly7tYZSoVY8ePa5evaprMLFMmTLpvcWLF3/8+HEEAGtwUDwxXo2MqXX9cDCAmzVrZhqB2D/77DPFFalu586df/75Z3Pa5q7hmNmzZ/doeJYsWUhLeDXPERFgK1asWGQA693Tp0/XBJt4XV4ZPGDMlUdlzZrVpSspU6acNWuWBSHNo0vmevfurekWOZNGQE7h2Nyr95YvXz4yKi1gWKC5h5UrV4YBmCccOHCgRIkSZq5cWaBAAftZsmRJqnlu7HWDMFSHZNhj2EKuY+oEkXFaep/MiS158uTnzp0zPMEAlhAwBO7VNalSperXrx+FW1J/DnSBpN2wYUPluv6EhG39+vWorjE8zZTMG9IWgbAkPFSPcZ4aK7FeeHQqeMCSBvv69evjEdxKDT/JN4yccv2AAQP++OMPl3JYDIPDE3Llq4Bqd0k74ith4UEUcAYjD7wyDMBSWgo0rq26OSMj5gKTGOkB8cnDUsywoVmyMlWFFJbcgcULMA9SeZmNqbUaVZCAyeCU0+gf/xKciZGnVa9eXcFPcqOIuXv3bo9hGzkbOXKkMGuO+vfvH6SQXxyWeLGFRPyHx4YZgdyPAGOZsTotIx6xzqyCisgcEUsRQQLnTxUGbLJAJXP98ssvTSnwEf6FhzC9NCVyYx1z584192ASZtHEI2GRIU9YCjD9OtWyZUulXPinevXqmfHzEKMlplwCJvbiMqIIAF64cKE9lHF4JGwqoDhJRiFz0hKEK+EAgDWDkjDUQlVo6DpE2o1kpGv2dj3t4MGDVusjM7MEK14qzVOUAwsVFTZ7ny4gg3WDKqNctWqVv0oHCRhmomxZHmTEiBFWD/IQDD0Qz2/yUJUrcHwKiku7RUlci8zJdV3oG7JVqiA9hH7je9OlSxeqSgNYEhYVxU1avk2moUVWFzBFJRvbJ5988kLXFRTgH374QcxBHoKCgyUDrjvBu5DrWIWZWzQOSRjPFNhpKU8ywHo4MdkAoztKj/UcvRQ/aqxGKhA4OPmCLHfg990SKZpmhQsPE9y1a5fr2DmoUqWKW6nzPNz+qVGjhmvD+t+VsAewLdbkzJnTSi4e/xJ+xQNz+vDDD93QR30cDuDGUpcbYU558uQxpYBIu8RDbtZyTE6JeLBRDAgJMJqvIqE8/AsZSAg1rQ0bNhjvFQwGN378eL3Dv5rB3KMXLluGRRpblij4KWppPi9UwLgPFW7ZuNJNbMIHLL8HR7cExV0iee+997755pu4UrzTp0+TFRjvJdcjZ7gVs3FgmTYHqgcFD1jPJz8Xn9Nqa2Sqlno0hQsPa3erMGRwxsNMac2wt2zZIqXVHBHGlJPoJyUL8kdaPvydVgDAumDdunXmpQls8YrDnqy6bNmyejGimDFjhuuZjN/16tXrxo0b/oath1AM4xrL/rmFmgZVAcGwOBwSYAiWAWbpJ75x2DUY8R6NiQoLSKZMmaL6sKvheA6mw3pzzDNRx6EuD1XWZRywPqYalUJuSIAlxrNnz9o6HkZBC0LEJMxeFUZFDmpoOgudokZli8NWhcGcqHXqGq0taWQ6W6tWLep4Jn/JxEM8YgVsxEO3uOL9+OOPg2n/CUGlCevGKFgiVZKgs9RQxeNVDLKVQcyS+MSimZkrs0Z11rP4EIB4uIBJVCVhaQQ5sx6rSdT8vjBDDMFpSeU0nRq0Wxl368yuYZtUIeTU3OOKYSAhjw9MPADMT00x1TWVPjW5wbirkMMS5RUDzPq1Z1nUqjDjxo3TSoJRFG5hJUVWECtLYRXGUFF8DSxhboS32zqzfL4oUAQK8R5GbbkY3tXzDrccQZ8SWbQMm/UxQk5cFUkyLQnWOpdQaXVrCTA1JgNMJFuwYIEWa9X+oAohD4nYUounEZD1ftOigQMH+scAFwwNpWSwnlZKmxScNkmYLc2Zt+vevbtLxQgHqtq5HU0W/1El2gJe4vowvbBGjxEga9NW34i1UuVRXWHA00LatJLqNgSQ4i9dutTYvw7wjgZVBVo3EMh3htTm4Qup+4x91apVTciQWJVdTW7+mZCna5ragDWdup1IVsRxmwDYU1QyV2x0Bcfm+r+X1fKgoVArUx1DSgXNYO3LlFmNdlaFVc6sycIF0Fbm6a8ECdmy1ffdJX+9TgUNXcx7yTShU0bmwmhDDKepRVUucxsICs4k1xpr0xHmShuifJhniUhG4fYBuC86fPiwuUmimhTY4/Zeep+WhjJx4kRPrxVqSXbByhhNDWdjNg5YASRtVjbj0k9Sdni1HJ5//4r1gdWuXdsCIbREtuOZmlfRmKbR0N1hum3Vc1vCd1vALcey9JD2D9fIPYajiVCp3Rwk3Y3xbCuNV+uhxkT6LrM0JyQ/JMDywNYpyjWNGjWim9RdLvOHKmlPnjzZtZrPP/88Imjj1WtphIkCDcmwZeH+ne9Gd0kPtFBmdui23lmNChpnJqBeIXeJ5+9sEHfjDSVLlJx8GL9K6GI9idrNkCFDtNpqnUuwCFrAsXBPQ7F6eSgYWSVMsiXyWVXor79ej08A4vogRTDgiSoVuMkjlsxEQD+ZEfriESmpmJW1LWhBklVFieB3Pr7Ifr0jL2rHImEwCi1QCTYeKK7Od06ZLuCiRdcj+1XTS/8Uz6gl3+pABt31cTW8uz3v2pM/0wIuO4/4x0yv4ttDl06z/kKZgkqyrYlaCzwt40RyOs5odnt5n269uq9L3ZBLiYMOUmS+ImZjfRTiqWpGXG2lb+TntKKQAWwy1vj8T/h+2JZabIvgt2fRD6ajgKOAo4CjgKOAo4BfV8D/A4mbnJtQKQ7yAAAAAElFTkSuQmCC";

type ReasoningLevel = (typeof reasoningLevels)[number];

function errMsg(error: unknown): string {
  return statusText(error instanceof Error ? error.message : String(error));
}

function protocolLabel(protocol: string | undefined): string {
  if (protocol === "responses") return "Responses API";
  if (protocol === "chatCompletions") return "Chat Completions";
  return protocol ? protocol : tr("Standard");
}

function parseOptionalInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : Number.NaN;
}

function ModelEditorDialog(props: {
  open: () => boolean;
  initial: () => { model: EditableModel; previousId?: string } | null;
  others: () => EditableModel[];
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
        ...(displayNameDraft().trim() ? { displayName: displayNameDraft().trim() } : { displayName: undefined }),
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

              <ScrollArea style={{ maxHeight: 420 }}>
                <View style={{ gap: tokens.spacing.sm, paddingRight: 4 }}>
                  {validationError() ? (
                    <SettingsNotice
                      testID="settings.models.modelEditor.error"
                      tone="error"
                      compact
                      message={validationError()}
                    />
                  ) : null}

                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>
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

                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>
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

                  <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>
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
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>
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

                  <View style={{ gap: tokens.spacing.xs }}>
                    <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>
                      {tr("Capabilities")}
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.md }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <SettingsSwitch
                          testID="settings.models.modelEditor.enabled"
                          size="sm"
                          checked={enabledDraft()}
                          onChange={(e) => enabledDraft.set(e.checked)}
                        />
                        <Text style={{ fontSize: tokens.typography.meta, color: palette.text }}>{tr("Enabled")}</Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <SettingsSwitch
                          testID="settings.models.modelEditor.tools"
                          size="sm"
                          checked={toolsDraft()}
                          onChange={(e) => toolsDraft.set(e.checked)}
                        />
                        <Text style={{ fontSize: tokens.typography.meta, color: palette.text }}>{tr("Tools")}</Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <SettingsSwitch
                          testID="settings.models.modelEditor.vision"
                          size="sm"
                          checked={visionDraft()}
                          onChange={(e) => visionDraft.set(e.checked)}
                        />
                        <Text style={{ fontSize: tokens.typography.meta, color: palette.text }}>{tr("Vision")}</Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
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
                        <Text style={{ fontSize: tokens.typography.meta, color: palette.text }}>{tr("Reasoning")}</Text>
                      </View>
                    </View>
                  </View>

                  {reasoningDraft() ? (
                    <View style={{ gap: tokens.spacing.xs }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Supported Reasoning Effort Levels")}
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        {reasoningLevels.map((lvl) => {
                          const checked = effortOptionsDraft().includes(lvl);
                          return (
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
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
                              <Text style={{ fontSize: tokens.typography.micro, color: palette.text }}>
                                {effortLabel(lvl)}
                              </Text>
                            </View>
                          );
                        })}
                      </View>
                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                          {tr("Default Effort")}
                        </Text>
                        <Select
                          testID="settings.models.modelEditor.defaultEffort"
                          size="sm"
                          value={defaultEffortDraft()}
                          items={[
                            { value: "none", title: tr("None / Provider Default") },
                            ...reasoningLevels.map((lvl) => ({ value: lvl, title: effortLabel(lvl) })),
                          ]}
                          onChange={(e) => {
                            if (e.value) defaultEffortDraft.set(e.value);
                          }}
                        />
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

function providerCopy(locale: SharedSettingsPageContext["locale"]) {
  const zh = locale() === "zh-CN";
  return {
    alibaba: zh ? "阿里云百炼（国际）" : "Alibaba Cloud Model Studio (International)",
    custom: zh ? "连接兼容 OpenAI 的服务或本地代理" : "Connect an OpenAI-compatible service or local proxy",
    vault: zh ? "凭据存储" : "Credential storage",
    setup: zh ? "需配置" : "Needs setup",
    saved: zh ? "已存密钥" : "Key saved",
    configured: zh ? "已配置" : "Configured",
    replace: zh ? "替换密钥…" : "Replace key…",
  };
}

function templateIcon(tpl: WorkbenchProviderDefinition) {
  if (tpl.id === "custom-compatible") return Plus;
  if (tpl.id === "chatgpt-siwc") return Boxes;
  switch (tpl.icon) {
    case "model-provider-alibaba-cloud.png": return Cloud;
    case "model-provider-openai.png": return Bot;
    case "model-provider-xai.png": return Zap;
    default: return Server;
  }
}

function ProviderTemplatePicker(props: {
  copy: SharedSettingsPageContext["copy"];
  locale: SharedSettingsPageContext["locale"];
  templates: () => WorkbenchProviderDefinition[];
  onPick: (tpl: WorkbenchProviderDefinition) => void;
  onClose: () => void;
}) {
  const query = signal("");
  return (
    <View testID="settings.models.templatePicker" style={{ gap: tokens.spacing.sm }}>
      {() => {
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const copy = props.copy().models;
        const labels = providerCopy(props.locale);
        const list = props.templates().map(t => {
          if (t.id === "custom-compatible") return { ...t, name: copy.customName };
          if (t.id === "alibaba-intl") return { ...t, name: labels.alibaba };
          return t;
        });
        const sections = [
          { title: copy.customGroup, items: list.filter(t => t.id === "custom-compatible") },
          { title: tr("Subscription"), items: list.filter(t => t.id === "chatgpt-siwc") },
          { title: copy.apiGroup, items: list.filter(t => t.id !== "custom-compatible" && t.id !== "chatgpt-siwc") },
        ];
        const matches = (tpl: WorkbenchProviderDefinition) =>
          [tpl.name, tpl.id, tpl.baseUrl].some(value => value.toLowerCase().includes(query().trim().toLowerCase()));

        return (
          <View style={{ gap: tokens.spacing.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text role="header" style={{ fontSize: tokens.typography.subtitle, fontWeight: "600", color: palette.text }}>
                  {tr("Add Provider")}
                </Text>
                <Button variant="ghost" size="sm" testID="settings.models.templatePicker.cancel" onPress={props.onClose}>
                  {tr("Cancel")}
                </Button>
              </View>
              <Input
                testID="settings.models.templatePicker.search"
                accessibilityLabel={tr("Search templates…")}
                size="sm"
                placeholder={tr("Search templates…")}
                value={query()}
                onChange={(e) => query.set(e.value)}
              />

                <View style={{ gap: tokens.spacing.xs }}>
                  {() => !list.some(matches) ? (
                    <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                      {tr("No matching provider templates.")}
                    </Text>
                  ) : (
                    sections.flatMap(({ title, items }) => items.some(matches) ? [
                      <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>{title}</Text>,
                      ...items.filter(matches).map((tpl) => (
                      <Button
                        variant="outline"
                        size="md"
                        testID={`settings.models.template.${tpl.id}`}
                        accessibilityLabel={tpl.name}
                        onPress={() => props.onPick(tpl)}
                        style={{
                          width: "100%",
                          justifyContent: "space-between",
                          height: 52,
                          paddingLeft: 10,
                          paddingRight: 10,
                        }}
                      >
                        <Icon icon={templateIcon(tpl)} size={16} class={iconClassFor(scheme, "default")} />
                        <View style={{ flex: 1, alignItems: "flex-start", gap: 2 }}>
                          <Text
                            style={{
                              fontSize: tokens.typography.meta,
                              fontWeight: "600",
                              color: palette.text,
                              numberOfLines: 1, textOverflow: "ellipsis",
                            }}
                          >
                            {tpl.name}
                          </Text>
                          <Text
                            style={{
                              fontSize: tokens.typography.micro,
                              color: palette.muted,
                              numberOfLines: 1,
                              textOverflow: "ellipsis",
                            }}
                          >
                            {tpl.id === "chatgpt-siwc"
                              ? tr("Sign in with ChatGPT account subscription")
                              : tpl.id === "custom-compatible"
                                ? labels.custom
                                : `${protocolLabel(tpl.protocol)} · ${tpl.baseUrl || tr("Custom URL")}`}
                          </Text>
                        </View>
                        {tpl.kind === "api" && tpl.models.length > 0 ? (
                          <Badge variant="secondary">{copy.modelCount(tpl.models.length)}</Badge>
                        ) : null}
                      </Button>
                      )),
                    ] : [])
                  )}
                </View>
          </View>
        );
      }}
    </View>
  );
}

function ChatGPTSubscriptionPanel(props: {
  title: string;
  ctx: SharedSettingsPageContext;
  target: () => SettingsTarget;
  canWrite: () => boolean;
  onChanged: () => void;
}) {
  const ctrl = new SubscriptionController(props.ctx.host, props.target());
  const reader = new SettingsReader<SubscriptionSnapshot>();
  const tick = signal(0);
  const bump = () => tick.set(tick() + 1);
  const actionError = signal<string | { message: string; requestId: string }>("");
  const actionNotice = signal("");
  const confirmAuthUrl = signal<string | null>(null);
  let stagedAuthUrl: string | null = null;
  const migrationIdDraft = signal("");
  const proxyUrlDraft = signal("");

  let disposed = false;
  const unsubMain = ctrl.subscribe(() => {
    if (!disposed) bump();
  });
  const unsubCancel = ctrl.cancellation.subscribe(() => {
    if (!disposed) bump();
  });
  cleanup(() => {
    disposed = true;
    reader.invalidate();
    unsubMain();
    unsubCancel();
  });

  const refresh = async (preserveFeedback = false) => {
    if (disposed || !props.ctx.host.localSettings) return;
    if (!preserveFeedback) actionError.set("");
    await reader.load(() => ctrl.readAccount());
    if (!disposed) bump();
  };

  queueMicrotask(() => {
    if (!disposed) void refresh();
  });

  const runAction = async (label: string, fn: () => Promise<MutationReceipt>) => {
    actionError.set("");
    actionNotice.set("");
    try {
      const receipt = await fn();
      if (disposed) return;
      if (receipt.state === "blocked") {
        actionError.set({ message: tr("The subscription change was blocked. Check your account settings."), requestId: receipt.requestId });
        await refresh(true);
        return;
      }
      if (receipt.state === "acceptedPending") {
        actionNotice.set(tr("Operation accepted and awaiting Host completion."));
        await refresh(true);
        props.onChanged();
        return;
      }
      if (receipt.state === "outcomeUnknown") {
        actionError.set({ message: tr("We could not confirm the change. Check credential storage access and the operation status before trying again."), requestId: receipt.requestId });
        return;
      }
      actionNotice.set(label);
      await refresh(true);
      props.onChanged();
    } catch (error) {
      if (!disposed) actionError.set(errMsg(error));
    } finally {
      if (!disposed) bump();
    }
  };

  const checkPending = async (isCancel: boolean) => {
    actionError.set("");
    actionNotice.set("");
    try {
      const outcome = isCancel ? await ctrl.cancellation.check() : await ctrl.check();
      if (disposed) return;
      if (outcome === "accepted") {
        actionNotice.set(tr("Operation confirmed by Host."));
        await refresh();
        props.onChanged();
      } else if (outcome === "rejected") {
        actionError.set(tr("Original subscription operation was rejected."));
      } else {
        actionNotice.set(tr("Subscription operation is still awaiting confirmation."));
      }
    } catch (error) {
      if (!disposed) actionError.set(errMsg(error));
    } finally {
      if (!disposed) bump();
    }
  };

  return (
    <View testID="settings.models.chatgptPanel" style={{ gap: tokens.spacing.md }}>
      {() => {
        void tick();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const state = reader.state;
        const snap = state.kind === "ready" ? state.value : null;
        const mainPending = ctrl.pending;
        const cancelPending = ctrl.cancellation.pending;
        const failure = actionError();
        const reference = typeof failure === "string" ? cancelPending?.id ?? mainPending?.id : failure.requestId;
        const locked = Boolean(mainPending || cancelPending);
        const writable = props.canWrite() && Boolean(props.ctx.host.localSettings);

        return (
          <View style={{ gap: tokens.spacing.sm }}>
            {failure ? (
              <SettingsNotice
                testID="settings.models.chatgpt.error"
                tone="error"
                message={typeof failure === "string" ? failure : failure.message}
                action={
                  <Button size="xs" variant="ghost" testID="settings.models.chatgpt.dismiss"
                    onPress={() => actionError.set("")}>{tr("Dismiss")}</Button>
                }
              />
            ) : null}
            {reference ? (
              <Text style={{ color: palette.muted, fontSize: tokens.typography.micro }}>
                {tr("Reference: {0}", reference)}
              </Text>
            ) : null}
            {actionNotice() ? (
              <SettingsNotice
                testID="settings.models.chatgpt.notice"
                tone="success"
                compact
                message={actionNotice()}
              />
            ) : null}

            {mainPending ? (
              <SettingsNotice
                testID="settings.models.chatgpt.pendingLock"
                tone="warning"
                title={tr("Subscription action awaiting confirmation")}
                message={tr("Check the status before starting another action.")}
                action={
                  <Button
                    variant="outline"
                    size="xs"
                    testID="settings.models.chatgpt.checkPending"
                    disabled={mainPending.sending}
                    onPress={() => void checkPending(false)}
                  >
                    {mainPending.sending ? tr("Working…") : tr("Check status")}
                  </Button>
                }
              />
            ) : null}

            {cancelPending ? (
              <SettingsNotice
                testID="settings.models.chatgpt.cancelLock"
                tone="warning"
                title={tr("Sign-in cancellation unconfirmed")}
                message={tr("Check the original cancel request status before retrying.")}
                action={
                  <Button
                    variant="outline"
                    size="xs"
                    testID="settings.models.chatgpt.checkCancel"
                    disabled={cancelPending.sending}
                    onPress={() => void checkPending(true)}
                  >
                    {cancelPending.sending ? tr("Cancelling…") : tr("Check cancel")}
                  </Button>
                }
              />
            ) : null}

            <SettingsGroup
              title={props.title}
              subtitle={tr("Sign in with your ChatGPT account to access subscription models.")}
              action={
                <Button
                  variant="outline"
                  size="xs"
                  testID="settings.models.chatgpt.refresh"
                  disabled={state.kind === "loading"}
                  onPress={() => void refresh()}
                >
                  <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "default")} />
                  {tr("Refresh")}
                </Button>
              }
            >
              {!props.ctx.host.localSettings ? (
                <SettingsRow
                  title={tr("Local Host subscription bridge unavailable")}
                  description={tr("Connect through the local desktop Host to manage ChatGPT subscription sign-in.")}
                />
              ) : state.kind === "loading" ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 12 }}>
                  <Spinner size="sm" />
                  <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                    {tr("Checking subscription account…")}
                  </Text>
                </View>
              ) : state.kind === "error" ? (
                <SettingsNotice
                  testID="settings.models.chatgpt.loadError"
                  tone="error"
                  message={errMsg(state.error)}
                  action={
                    <Button variant="outline" size="xs" onPress={() => void refresh()}>
                      {tr("Retry")}
                    </Button>
                  }
                />
              ) : snap ? (
                <View>
                  <SettingsRow
                    testID="settings.models.chatgpt.statusRow"
                    title={tr("Account Status")}
                    description={
                      snap.authenticated
                        ? `${snap.email ?? snap.activeAccountId ?? tr("ChatGPT Account")} · ${snap.planType ?? tr("Active")}`
                        : snap.login?.loginId
                          ? tr("Sign-in in progress")
                          : tr("Not signed in")
                    }
                    control={
                      <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                        {isFirstSignIn(snap) ? null : <Badge variant={snap.owner === "nativeV1" ? "info" : "warning"}>
                          {/* 过渡：到 0.2.0 删。跟随订阅迁移移除旧所有权。 */}
                          {snap.owner === "nativeV1" ? tr("Managed V1") : tr("Legacy ownership")}
                        </Badge>}
                        <Badge variant={snap.authenticated ? "success" : "secondary"}>
                          {snap.authenticated ? tr("Signed in") : tr("Signed out")}
                        </Badge>
                      </View>
                    }
                  />

                  {/* 过渡：到 0.2.0 删。跟随订阅迁移移除旧所有权。 */}
                  {snap.owner === "legacy" && !isFirstSignIn(snap) ? (
                    <SettingsRow
                      divider
                      testID="settings.models.chatgpt.handoffRow"
                      // 过渡：到 0.2.0 删。跟随订阅迁移移除旧所有权。
                      title={tr("Migrate legacy subscription ownership")}
                      description={tr("Complete handoff to Native V1 before signing in or refreshing models.")}
                      detail={
                        <View style={{ gap: tokens.spacing.xs }}>
                          <View style={{ gap: tokens.spacing.sm }}>
                            <View>
                              <Input
                                testID="settings.models.chatgpt.migrationId"
                                size="sm"
                                placeholder={tr("Confirmed migration ID")}
                                value={migrationIdDraft()}
                                onChange={(e) => migrationIdDraft.set(e.value)}
                              />
                            </View>
                            <View>
                              <Input
                                testID="settings.models.chatgpt.proxyUrl"
                                size="sm"
                                placeholder={tr("Optional HTTPS proxy URL")}
                                value={proxyUrlDraft()}
                                onChange={(e) => proxyUrlDraft.set(e.value)}
                              />
                            </View>
                            <Button
                              variant="default"
                              size="sm"
                              testID="settings.models.chatgpt.handoff"
                              disabled={!writable || locked || !migrationIdDraft().trim()}
                              onPress={() => {
                                const proxy = proxyUrlDraft().trim();
                                const network: SubscriptionNetwork = proxy
                                  ? { proxies: { https: proxy } }
                                  : {};
                                void runAction(tr("Ownership migrated."), () =>
                                  ctrl.handoff(snap, migrationIdDraft().trim(), network),
                                );
                              }}
                            >
                              {tr("Complete handoff")}
                            </Button>
                          </View>
                        </View>
                      }
                    />
                  ) : (
                    <SettingsRow
                      divider
                      testID="settings.models.chatgpt.actionsRow"
                      title={tr("Session Controls")}
                      description={
                        snap.login?.authUrl
                          ? tr("Authorization link ready. Confirm explicitly before opening in your browser.")
                          : tr("Start sign-in, refresh available subscription models, or sign out.")
                      }
                      detail={
                        <View style={{ gap: tokens.spacing.xs }}>
                          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
                            {!snap.authenticated && !snap.login?.loginId ? (
                              <Button
                                variant="default"
                                size="sm"
                                testID="settings.models.chatgpt.beginLogin"
                                disabled={!writable || locked}
                                onPress={() =>
                                  void runAction(tr("Sign-in started."), () =>
                                    ctrl.action(snap, { kind: "begin" }),
                                  )
                                }
                              >
                                {tr("Sign in with ChatGPT")}
                              </Button>
                            ) : null}

                            {snap.login?.authUrl ? (
                              <Button
                                variant="default"
                                size="sm"
                                testID="settings.models.chatgpt.openAuthUrl"
                                onPress={() => {
                                  stagedAuthUrl = snap.login?.authUrl ?? null;
                                  confirmAuthUrl.set(stagedAuthUrl);
                                }}
                              >
                                {tr("Open sign-in link…")}
                              </Button>
                            ) : null}

                            {snap.login?.loginId ? (
                              <Button
                                variant="outline"
                                size="sm"
                                testID="settings.models.chatgpt.cancelLogin"
                                disabled={!writable || Boolean(cancelPending)}
                                onPress={() =>
                                  void runAction(tr("Sign-in cancelled."), () =>
                                    ctrl.cancellation.cancel(snap),
                                  )
                                }
                              >
                                {tr("Cancel sign-in")}
                              </Button>
                            ) : null}

                            {snap.authenticated ? (
                              <Button
                                variant="outline"
                                size="sm"
                                testID="settings.models.chatgpt.refreshCatalog"
                                disabled={!writable || locked}
                                onPress={() =>
                                  void runAction(tr("Subscription catalog refreshed."), () =>
                                    ctrl.action(snap, { kind: "refreshCatalog" }),
                                  )
                                }
                              >
                                {tr("Refresh models")}
                              </Button>
                            ) : null}

                            {snap.authenticated ? (
                              <Button
                                variant="destructive"
                                size="sm"
                                testID="settings.models.chatgpt.logout"
                                disabled={!writable || locked}
                                onPress={() =>
                                  void runAction(tr("Signed out of ChatGPT subscription."), () =>
                                    ctrl.action(snap, { kind: "logout" }),
                                  )
                                }
                              >
                                {tr("Sign out")}
                              </Button>
                            ) : null}
                          </View>
                        </View>
                      }
                    />
                  )}

                  <SettingsRow
                    divider
                    testID="settings.models.chatgpt.modelsRow"
                    title={tr("Available Models ({0})", snap.models?.length ?? 0)}
                    description={
                      snap.models && snap.models.length > 0
                        ? snap.models.map((m) => m.name || m.id).join(" · ")
                        : tr("Sign in to load subscription models.")
                    }
                  />
                </View>
              ) : null}
            </SettingsGroup>

            <AlertDialog
              open={confirmAuthUrl() !== null}
              onOpenChange={(ev) => {
                // NSH AlertDialog 在触发 AlertDialogAction.onPress 前先回调 onOpenChange(false)，此处仅关闭弹窗，保留 stagedAuthUrl 给 Action/Cancel 消费或清空。
                if (!ev.open) {
                  confirmAuthUrl.set(null);
                }
              }}
            >
              <AlertDialogContent testID="settings.models.chatgpt.authConfirm">
                <AlertDialogHeader>
                  <AlertDialogTitle>{tr("Open external sign-in URL?")}</AlertDialogTitle>
                  <AlertDialogDescription>
                    {tr("You are about to open the ChatGPT sign-in page in your browser: {0}", confirmAuthUrl() ?? "")}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel
                    testID="settings.models.chatgpt.authConfirmCancel"
                    onPress={() => {
                      stagedAuthUrl = null;
                      confirmAuthUrl.set(null);
                    }}
                  >
                    {tr("Cancel")}
                  </AlertDialogCancel>
                  <AlertDialogAction
                    testID="settings.models.chatgpt.authConfirmOk"
                    onPress={() => {
                      const url = confirmAuthUrl() ?? stagedAuthUrl;
                      stagedAuthUrl = null;
                      confirmAuthUrl.set(null);
                      if (!url) return;
                      const checked = validateHttpUrl(url);
                      if (!checked.ok) {
                        actionError.set(checked.reason);
                        return;
                      }
                      void openExternalUrl(checked.url, props.ctx.externalOpener).then((opened) => {
                        if (disposed) return;
                        if (opened) {
                          actionNotice.set(tr("Opened ChatGPT sign-in page in your browser."));
                        } else {
                          actionError.set(tr("Failed to open sign-in link in system browser."));
                        }
                      });
                    }}
                  >
                    {tr("Open in Browser")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </View>
        );
      }}
    </View>
  );
}

export function ModelsPage(props: {
  ctx: SharedSettingsPageContext;
  projects: () => readonly NativeSettingsProjectItem[];
  activeProjectId?: () => string | undefined;
  initialView?: "provider" | "modelEditor" | "chatgpt";
}) {
  const scopeProject = () => props.projects().find(p => p.projectId === props.activeProjectId?.()) ?? props.projects()[0];
  const resolveTarget = (): SettingsTarget => {
    const project = scopeProject();
    const sourceId = props.ctx.sourceId?.() ?? project?.alias?.sourceId ?? "local";
    return {
      sourceId,
      projectId: project?.alias?.projectId ?? project?.projectId,
    };
  };

  let controller = new ModelsController(props.ctx.host, resolveTarget());
  const listReader = new SettingsReader<WorkbenchProviderStatus>();
  const tick = signal(0);
  const bump = () => tick.set(tick() + 1);

  const providerQuery = signal("");
  const modelSearch = signal("");
  const activeSelection = signal<
    { kind: "provider"; id: string } | { kind: "new"; templateName: string } | { kind: "chatgpt" } | null
  >(props.initialView === "chatgpt" ? { kind: "chatgpt" } : null);

  let editor: ProviderEditor | null = null;
  const editorVersion = signal(0);
  // 输入时仅刷新标题、字段和保存状态，重建整个编辑器会让输入框在首字符后失焦。
  const fieldVersion = signal(0);
  const bumpEditor = () => editorVersion.set(editorVersion() + 1);

  // 临时凭据输入（绝不写持久化 Store 或日志，切页/失焦/卸载自动清空并调用 controller.hide()）
  const secretInput = signal("");
  const revealedKey = signal("");
  const revealingKey = signal(false);

  const templatePickerOpen = signal(false);
  const compact = signal(false);
  type SavedSelection = { kind: "provider"; id: string } | { kind: "chatgpt" };
  type SwitchTarget = SavedSelection | { kind: "template"; tpl: WorkbenchProviderDefinition } | { kind: "empty" };
  let previous: SavedSelection | null = null;
  const modelEditorTarget = signal<{ model: EditableModel; previousId?: string } | null>(null);
  const pendingSwitchTarget = signal<SwitchTarget | null>(null);
  let stagedSwitchTarget: SwitchTarget | null = null;
  const confirmResetStorageOpen = signal(false);
  const confirmDeleteMode = signal<"remove" | "removeAndApply" | null>(null);
  let stagedDeleteMode: "remove" | "removeAndApply" | null = null;

  const probeStatus = signal<string>("");
  const probing = signal(false);
  const discovering = signal(false);
  const discoveredResult = signal<{
    models: string[];
    modelParameters?: { [key: string]: NonNullable<EditableModel["parameters"]> };
  } | null>(null);
  const selectedDiscovered = signal<string[]>([]);
  const discoverySearch = signal("");
  let discoveryEpoch = 0;
  const invalidateDiscovery = () => {
    discoveryEpoch++;
    discovering.set(false);
    discoverySearch.set("");
    discoveredResult.set(null);
    selectedDiscovered.set([]);
  };

  const saving = signal(false);
  const draftKeyVisible = signal(false);
  const errorText = signal("");
  const editorError = signal("");
  const savedNotice = signal<string | ReturnType<typeof providerApplyNotice>>("");
  const projectModelsWarning = signal("");

  let disposed = false;
  let uiRevealEpoch = 0;
  let unsubscribeCtrl = controller.subscribe(() => {
    if (!disposed) bump();
  });

  const hidePreview = () => {
    uiRevealEpoch += 1;
    controller.hide();
    revealedKey.set("");
    revealingKey.set(false);
    draftKeyVisible.set(false);
  };
  const clearTransientSecret = () => {
    hidePreview();
    if (editor) editor.credentialsChanged = false;
    secretInput.set("");
  };

  const unsubWindowBlur = props.ctx.onWindowBlur?.(() => {
    if (!disposed) clearTransientSecret();
  });

  cleanup(() => {
    disposed = true;
    clearTransientSecret();
    listReader.invalidate();
    unsubscribeCtrl();
    unsubWindowBlur?.();
  });

  const l = (en: string, zh: string) => (props.ctx.locale() === "zh-CN" ? zh : en);
  const canFullCrud = () =>
    !props.ctx.caps().readOnly &&
    !props.ctx.caps().olderHost &&
    props.ctx.caps().canWriteProvidersDefault &&
    props.ctx.caps().canWriteProvidersApply;

  const currentStatus = (): WorkbenchProviderStatus | null => {
    void tick();
    return listReader.state.kind === "ready" ? listReader.state.value : null;
  };

  const openProviderEditor = (
    item: WorkbenchProviderConfig | WorkbenchProviderDefinition,
    rev: string,
    isNew: boolean,
  ) => {
    clearTransientSecret();
    probeStatus.set("");
    editorError.set("");
    invalidateDiscovery();
    modelSearch.set("");
    try {
      const draft = providerDraft(item);
      editor = new ProviderEditor(
        draft,
        rev,
        "connection" in item && item.connection?.authentication === "none" ? "none" : "apiKey",
      );
      activeSelection.set(
        isNew ? { kind: "new", templateName: item.name } : { kind: "provider", id: item.id },
      );
      bumpEditor();
    } catch (error) {
      errorText.set(errMsg(error));
    }
  };

  const load = async (recheck = false) => {
    hidePreview();
    if (disposed || !props.ctx.host.workbenchRead) return;
    errorText.set("");
    editorError.set("");
    projectModelsWarning.set("");
    const nextTarget = resolveTarget();
    if (
      nextTarget.sourceId !== controller.target.sourceId ||
      nextTarget.projectId !== controller.target.projectId
    ) {
      clearTransientSecret();
      invalidateDiscovery();
      unsubscribeCtrl();
      savedNotice.set("");
      controller = new ModelsController(props.ctx.host, nextTarget);
      unsubscribeCtrl = controller.subscribe(() => {
        if (!disposed) bump();
      });
    }

    const res = await listReader.load(() => controller.list(recheck));
    if (disposed) return;
    if (res.kind === "ready") {
      const st = res.value;
      const curSel = activeSelection();
      if (!curSel && st.data.length > 0) {
        const preferred =
          st.data.find((p) => p.enabled !== false) ?? st.data[0];
        if (preferred) {
          if (preferred.id === "chatgpt-siwc") {
            activeSelection.set({ kind: "chatgpt" });
          } else {
            openProviderEditor(preferred, st.revision, false);
            if (props.initialView === "modelEditor" && preferred.models[0]) {
              modelEditorTarget.set({
                model: { ...preferred.models[0] },
                previousId: preferred.models[0].id,
              });
            }
          }
        }
      } else if (curSel?.kind === "provider") {
        const refreshed = st.data.find((p) => p.id === curSel.id);
        if (refreshed && (!editor || !editor.dirty)) {
          openProviderEditor(refreshed, st.revision, false);
        }
      }
    } else if (res.kind === "error") {
      errorText.set(errMsg(res.error));
    }
    bump();

    // 补充检查当前项目完整模型目录：按本体 projectId + serviceGeneration 查询，绝不静默清空当前默认模型。
    const activeId = props.activeProjectId?.();
    const project =
      (activeId ? props.projects().find((p) => p.projectId === activeId) : undefined) ??
      props.projects()[0];
    if (project) {
      try {
        if (props.ctx.host.composerModels && project.serviceGeneration) {
          await props.ctx.host.composerModels(project.projectId, project.serviceGeneration);
        } else if (props.ctx.host.workbenchRead) {
          await props.ctx.host.workbenchRead("project.models", {}, { projectId: project.projectId });
        }
      } catch (error) {
        if (!disposed) {
          projectModelsWarning.set(`${props.ctx.copy().models.projectCheckFailed} (${errMsg(error)})`);
        }
      }
    }
  };

  queueMicrotask(() => {
    if (!disposed) void load(false);
  });

  const isControllerLocked = () => {
    void tick();
    return Boolean(controller.pending);
  };

  const providerFieldsDisabled = (ed: ProviderEditor) =>
    ed !== editor || !canFullCrud() || isControllerLocked() || ed.draft.enabled === false;

  const runProviderCommand = async <C extends WorkbenchProviderCommandParams>(
    input: C,
    successMessage: string,
    afterSuccess?: (res: unknown) => void,
  ) => {
    if (saving() || isControllerLocked()) return;
    const owner = editor;
    saving.set(true);
    editorError.set("");
    errorText.set("");
    savedNotice.set("");
    try {
      const result = await controller.command(input);
      if (disposed) return;
      if (afterSuccess) {
        await afterSuccess(result);
      } else {
        savedNotice.set(successMessage);
        await load(false);
        props.ctx.onModelsChanged?.();
        if (props.ctx.onRefreshShell) {
        try {
          await props.ctx.onRefreshShell();
        } catch (refreshError) {
          errorText.set(errMsg(refreshError));
        }
      }
      }
    } catch (error) {
      if (disposed) return;
      if (owner === editor && (input.operation === "save" || input.operation === "saveAndApply")) {
        editorError.set(errMsg(error));
      } else errorText.set(errMsg(error));
    } finally {
      if (!disposed) {
        saving.set(false);
        bump();
      }
    }
  };

  const conflictsWithDefault = (ed: ProviderEditor, st: WorkbenchProviderStatus | null) => {
    const ref = st?.defaultModel;
    return ref && ref.providerId === ed.draft.id &&
      (ed.draft.enabled === false || !ed.draft.models.some(m => m.id === ref.modelId && m.enabled !== false))
      ? ref : null;
  };

  const clearConflictingDefault = async (ed: ProviderEditor) => {
    const st = currentStatus();
    if (ed !== editor || !canFullCrud() || !conflictsWithDefault(ed, st) || st?.revision !== ed.expectedRevision) return;
    const owner = controller;
    hidePreview();
    await runProviderCommand({ operation: "default", model: null, expectedRevision: ed.expectedRevision }, "", async result => {
      const receipt = result as WorkbenchProviderStatus;
      if (owner !== controller || editor !== ed) return;
      await load();
      if (disposed || owner !== controller || editor !== ed) return;
      const fresh = currentStatus();
      const baseline = fresh?.data.find(p => p.id === ed.draft.id);
      // 仅承接这次清除默认项产生的版本，不能把旧草稿覆盖到并发编辑后的配置上。
      if (!baseline || !fresh || fresh.revision !== receipt.revision || fresh.defaultModel || receipt.defaultModel) {
        editorError.set(l("Settings changed. Review the saved configuration before editing again.", "配置已变化，请重新核对已保存的设置。"));
        return;
      }
      editor = new ProviderEditor(providerDraft(baseline), fresh.revision,
        baseline.connection?.authentication === "none" ? "none" : "apiKey");
      editor.draft = ed.draft;
      editor.authentication = ed.authentication;
      editor.credentialsChanged = ed.credentialsChanged;
      bumpEditor();
      savedNotice.set(l("Default cleared. Save to apply your provider edits.", "已清除默认模型。请保存供应商更改。"));
      props.ctx.onModelsChanged?.();
    });
  };

  const saveCurrentProvider = async () => {
    hidePreview();
    const st = currentStatus();
    if (!editor || !st?.revision || !canFullCrud() || conflictsWithDefault(editor, st)) return;
    const auth = editor.authentication;
    const rawKey = secretInput().trim();
    const payload: Extract<WorkbenchProviderCommandParams, { operation: "save" | "saveAndApply" }> = {
      operation: "save",
      expectedRevision: editor.expectedRevision,
      provider: editor.draft,
      authentication: auth,
      ...(auth === "apiKey" && rawKey ? { apiKey: rawKey } : {}),
    };
    const target = controller.target;
    await runProviderCommand(payload, tr("Provider saved."), async (res) => {
      const updated = res as WorkbenchProviderStatus;
      clearTransientSecret();
      if (target !== controller.target) return;
      savedNotice.set(providerApplyNotice(updated, target.projectId));
      const targetId =
        editor?.draft.id ??
        updated.data.find((p) => p.name === editor?.draft.name)?.id;
      editor = null;
      await load(false);
      if (targetId && currentStatus()) {
        const found = currentStatus()!.data.find((p) => p.id === targetId);
        if (found) openProviderEditor(found, currentStatus()!.revision, false);
      }
      props.ctx.onModelsChanged?.();
      if (props.ctx.onRefreshShell) {
        try {
          await props.ctx.onRefreshShell();
        } catch (refreshError) {
          errorText.set(errMsg(refreshError));
        }
      }
    });
  };

  const handleProbe = async () => {
    if (!editor || editor.dirty || probing() || isControllerLocked()) return;
    const owner = editor;
    const sel = activeSelection();
    if (!sel || sel.kind !== "provider") {
      editorError.set(tr("Save the provider first before running a connection probe."));
      return;
    }
    const probeModel =
      editor.draft.models.find((m) => m.enabled !== false)?.id ?? editor.draft.models[0]?.id;
    if (!probeModel) {
      editorError.set(tr("Add at least one model to test connection."));
      return;
    }
    probing.set(true);
    editorError.set("");
    probeStatus.set("");
    errorText.set("");
    try {
      const res = await controller.command({
        operation: "probe",
        id: sel.id,
        model: probeModel,
      });
      if (!disposed && owner === editor && !owner.dirty) {
        const route = res.networkRoute === "proxy" ? tr("via proxy") : tr("direct");
        probeStatus.set(tr("Connected ({0}) · {1}", route, probeModel));
      }
    } catch (error) {
      if (!disposed && owner === editor && !owner.dirty) editorError.set(errMsg(error));
    } finally {
      if (!disposed) probing.set(false);
    }
  };

  const handleDiscover = async () => {
    if (!editor || discovering() || providerFieldsDisabled(editor)) return;
    const owner = editor;
    const epoch = ++discoveryEpoch;
    const current = () => !disposed && epoch === discoveryEpoch && owner === editor;
    discovering.set(true);
    editorError.set("");
    discoverySearch.set("");
    errorText.set("");
    discoveredResult.set(null);
    selectedDiscovered.set([]);
    try {
      const sel = activeSelection();
      const rawKey = secretInput().trim();
      const auth = editor.authentication;
      const params: Extract<WorkbenchProviderCommandParams, { operation: "discover" }> =
        sel?.kind === "provider" && !editor.dirty && !rawKey
          ? { operation: "discover", id: sel.id }
          : {
              operation: "discover",
              connection: {
                protocol: editor.draft.protocol,
                baseUrl: editor.draft.baseUrl,
                credential:
                  auth === "none"
                    ? { kind: "none" }
                    : rawKey
                      ? { kind: "draft", value: rawKey }
                      : sel?.kind === "provider"
                        ? {
                            kind: "saved",
                            providerId: sel.id,
                            expectedRevision: editor.expectedRevision,
                          }
                        : { kind: "none" },
              },
            };
      const res = await controller.command(params);
      if (current() && !providerFieldsDisabled(owner)) {
        discoveredResult.set(res);
        const existing = new Set(owner.draft.models.map((m) => m.id));
        selectedDiscovered.set(res.models.filter((id) => !existing.has(id)));
      }
    } catch (error) {
      if (current()) editorError.set(errMsg(error));
    } finally {
      if (current()) discovering.set(false);
    }
  };

  const subscriptionName = () => currentStatus()?.definitions.find(entry => entry.id === "chatgpt-siwc")?.name || tr("Subscription");
  const handleToggleReveal = async () => {
    if (!editor) return;
    if (secretInput().length > 0) {
      draftKeyVisible.set(!draftKeyVisible());
      return;
    }
    const sel = activeSelection();
    const nativeDesktop = props.ctx.nativeDesktop?.();
    if (!sel || sel.kind !== "provider") return;
    if (revealedKey()) {
      hidePreview();
      return;
    }
    if (!nativeDesktop) return;
    const myEpoch = ++uiRevealEpoch;
    revealingKey.set(true);
    editorError.set("");
    errorText.set("");
    try {
      await controller.reveal(sel.id, editor.expectedRevision, (apiKey) => {
        if (disposed || myEpoch !== uiRevealEpoch) return;
        revealedKey.set(apiKey);
      });
    } catch (error) {
      if (!disposed && myEpoch === uiRevealEpoch) editorError.set(errMsg(error));
    } finally {
      if (!disposed && myEpoch === uiRevealEpoch) revealingKey.set(false);
    }
  };

  const requestSwitch = (next: SwitchTarget) => {
    if (editor?.dirty) {
      hidePreview();
      stagedSwitchTarget = next;
      pendingSwitchTarget.set(next);
      return;
    }
    applySwitch(next);
  };

  const applySwitch = (next: SwitchTarget) => {
    const st = currentStatus();
    templatePickerOpen.set(false);
    clearTransientSecret();
    errorText.set("");
    savedNotice.set("");
    invalidateDiscovery();
    if (next.kind === "chatgpt" || next.kind === "empty") {
      editor = null;
      activeSelection.set(next.kind === "empty" ? null : next);
      bumpEditor();
      return;
    }
    if (next.kind === "template") {
      const selection = activeSelection();
      if (selection?.kind !== "new") previous = selection;
      if (next.tpl.id === "chatgpt-siwc") {
        editor = null;
        activeSelection.set({ kind: "chatgpt" });
        bumpEditor();
        return;
      }
      if (st) openProviderEditor(next.tpl, st.revision, true);
      return;
    }
    const found = st?.data.find((p) => p.id === next.id);
    if (found && st) {
      if (found.id === "chatgpt-siwc") {
        editor = null;
        activeSelection.set({ kind: "chatgpt" });
        bumpEditor();
      } else {
        openProviderEditor(found, st.revision, false);
      }
    }
  };

  const handleCheckControllerPending = async () => {
    if (!controller.pending || controller.pending.sending) return;
    errorText.set("");
    savedNotice.set("");
    try {
      const outcome = await controller.check();
      if (disposed) return;
      if (outcome === "accepted") {
        savedNotice.set(props.ctx.copy().unknownConfirmed);
        await load(false);
        if (props.ctx.onRefreshShell) {
        try {
          await props.ctx.onRefreshShell();
        } catch (refreshError) {
          errorText.set(errMsg(refreshError));
        }
      }
      } else if (outcome === "rejected") {
        errorText.set(props.ctx.copy().unknownRejected);
      } else {
        savedNotice.set(props.ctx.copy().unknownStillPending);
      }
    } catch (error) {
      if (!disposed) errorText.set(errMsg(error));
    } finally {
      if (!disposed) bump();
    }
  };

  const providerUnknowns = () =>
    Object.values(props.ctx.pendingUnknowns()).filter(
      (entry) => entry.method === "providers.command",
    );

  return (
    <View testID="settings.page.models" style={{ gap: tokens.spacing.md }}>
      {() => {
        void tick();
        const msg = props.ctx.reconcileMessage();
        const pending = controller.pending;
        const saved = savedNotice();
        const st = currentStatus();
        const groups = st ? providerGroups(st, providerQuery()) : null;

        return (
          <View style={{ gap: tokens.spacing.sm }}>
            {msg ? <SettingsNotice tone={msg.tone} message={msg.text} compact /> : null}
            {providerUnknowns().length > 0 ? (
              <PendingUnknownBannerList
                entries={providerUnknowns()}
                copy={props.ctx.copy()}
                onReconcile={(k) => void props.ctx.reconcileControl(k)}
              />
            ) : null}

            {pending ? (
              <SettingsNotice
                testID="settings.models.pendingLock"
                tone="warning"
                title={props.ctx.copy().unknownPendingTitle}
                message={tr("Pending {0} ({1}). Check original command receipt before making another change.", pending.operation, pending.method)}
                action={
                  <Button
                    testID="settings.models.checkPending"
                    variant="outline"
                    size="xs"
                    disabled={pending.sending}
                    onPress={() => void handleCheckControllerPending()}
                  >
                    {pending.sending ? props.ctx.copy().checkingStatus : props.ctx.copy().checkStatus}
                  </Button>
                }
              />
            ) : null}

            {projectModelsWarning() ? (
              <SettingsNotice
                testID="settings.models.projectDiagnostic"
                tone="warning"
                title={props.ctx.copy().models.projectCheckTitle}
                message={projectModelsWarning()}
              />
            ) : null}

            {groups && groups.overrides.length > 0 ? (
              <SettingsNotice
                testID="settings.models.overridesNotice"
                tone="info"
                compact
                title={tr("CLI / Environment Overrides Active")}
                message={groups.overrides.map((o) => `${o.field} (${o.source})`).join(" · ")}
              />
            ) : null}

            {groups && groups.diagnostics.length > 0 ? (
              <SettingsNotice
                testID="settings.models.credentialDiagnostics"
                tone="warning"
                title={compact() ? providerCopy(props.ctx.locale).vault : tr("Credential Storage Diagnostic")}
                message={groups.diagnostics.map((d) => `${statusText(d.id)}: ${statusText(d.message)}`).join(" ")}
                action={
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    <Button
                      variant="outline"
                      size="xs"
                      testID="settings.models.authorizeStorage"
                      disabled={!canFullCrud() || isControllerLocked() || saving()}
                      onPress={() =>
                        void runProviderCommand(
                          { operation: "authorizeStorage" },
                          tr("Credential storage authorization requested."),
                        )
                      }
                    >
                      {tr("Authorize")}
                    </Button>
                    <Button
                      variant="outline"
                      size="xs"
                      testID="settings.models.retryCredentialCheck"
                      disabled={listReader.state.kind === "loading"}
                      onPress={() => void load(true)}
                    >
                      {tr("Retry check")}
                    </Button>
                    <Button
                      variant="destructive"
                      size="xs"
                      testID="settings.models.resetStorage"
                      disabled={!canFullCrud() || isControllerLocked() || saving() || !st?.revision}
                      onPress={() => {
                        hidePreview();
                        confirmResetStorageOpen.set(true);
                      }}
                    >
                      {tr("Reset storage…")}
                    </Button>
                  </View>
                }
              />
            ) : null}

            {errorText() ? (
              <SettingsNotice testID="settings.models.error" tone="error" message={errorText()} />
            ) : null}

            {saved ? (
              <SettingsNotice
                testID="settings.models.saved"
                tone={typeof saved === "string" ? "success" : saved.tone}
                message={typeof saved === "string" ? saved : saved.message}
                compact
              />
            ) : null}
          </View>
        );
      }}

      <Text testID="settings.models.scope" style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}>
        {scopeProject() ? l("Project", "项目") + " · " + scopeProject()?.name : l("No project selected", "未选择项目")}
      </Text>
      {/* 双栏 Provider / Model CRUD 工作台 */}
      <View
        testID="settings.models.workbench"
        onLayout={e => compact.set(e.bounds.size.width < 640)}
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: tokens.spacing.lg,
        }}
      >
        {/* 左栏：搜索、分组、添加模板、ChatGPT 订阅入口 */}
        <View
          testID="settings.models.leftRail"
          style={{
            width: compact() ? 164 : 204,
            flexShrink: 0,
            paddingRight: tokens.spacing.md,
            borderRightWidth: hairlineTokens(colorScheme()).width,
            borderRightColor: hairlineTokens(colorScheme()).resting,
          }}
        >
          <View style={{ gap: tokens.spacing.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: surfacePalette(colorScheme()).text }}>
                {l("Provider", "供应商")}
              </Text>
              <Button testID="settings.models.refresh" variant="ghost" size="xs" iconOnly
                accessibilityLabel={props.ctx.copy().refresh}
                disabled={listReader.state.kind === "loading" || saving()} onPress={() => void load(true)}>
                <Icon icon={RefreshCw} size={13} class={iconClassFor(colorScheme(), "muted")} />
              </Button>
            </View>
            <SettingsSearchInput
              testID="settings.models.search"
              size="sm"
              accessibilityLabel={l("Search providers", "搜索供应商")}
              placeholder={l("Search providers", "搜索供应商")}
              value={providerQuery()}
              onChange={(e) => providerQuery.set(e.value)}
            />

            <Button
              variant="outline"
              size="sm"
              testID="settings.models.addProvider"
              disabled={!canFullCrud() || isControllerLocked() || saving() || templatePickerOpen() || !currentStatus()}
              onPress={() => {
                hidePreview();
                templatePickerOpen.set(true);
              }}
              style={{ width: "100%" }}
            >
              {l("Add provider", "添加供应商")}
            </Button>

            <Separator />

            {() => {
              void tick();
              const scheme = colorScheme();
              const palette = surfacePalette(scheme);
              const st = currentStatus();
              const groups = st ? providerGroups(st, providerQuery()) : null;
              const sel = templatePickerOpen() ? null : activeSelection();
              const labels = providerCopy(props.ctx.locale);
              const row = (p: WorkbenchProviderConfig) => {
                const active = sel?.kind === "provider" && sel.id === p.id;
                const main = st?.defaultModel?.providerId === p.id;
                const state = st?.credentialStates?.[p.id];
                const needsSetup = st?.credentialErrors?.[p.id] || (p.connection?.authentication !== "none" &&
                  state !== "available" && state !== "checking");
                const status = needsSetup ? labels.setup
                  : state === "checking" ? tr("Checking…")
                  : state === "available" && st?.credentialSources?.[p.id] === "stored" ? labels.saved
                  : tr("Available");
                return (
                  <Button variant="ghost" size="sm" selected={active}
                    testID={`settings.models.provider.${p.id}`}
                    accessibilityLabel={[p.name || p.id, status].filter(Boolean).join(", ")}
                    onPress={() => requestSwitch({ kind: "provider", id: p.id })}
                    style={{ width: "100%", height: 44, backgroundColor: active ? navSelectedFill(scheme) : "transparent" }}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ fontSize: tokens.typography.meta, fontWeight: active ? "600" : "500",
                        color: palette.text, numberOfLines: 1, textOverflow: "ellipsis" }}>{p.name || p.id}</Text>
                      <Text style={{ fontSize: tokens.typography.micro, color: needsSetup ? palette.warningText : palette.muted }}>
                        {status}
                      </Text>
                    </View>
                    {active ? <Icon icon={Check} size={13} class={iconClassFor(scheme)} /> : null}
                  </Button>
                );
              };

              return (
                <View style={{ gap: tokens.spacing.sm }}>
                  {listReader.state.kind === "loading" && !st ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 6 }}>
                      <Spinner size="sm" />
                      <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                        {props.ctx.copy().loading}
                      </Text>
                    </View>
                  ) : groups ? (
                    <View style={{ gap: tokens.spacing.sm }}>
                      <View style={{ gap: 2 }}>
                        <Text
                          style={{
                            fontSize: tokens.typography.micro,
                            fontWeight: "600",
                            color: palette.muted,
                            paddingLeft: 4,
                          }}
                        >
                          {tr("Enabled ({0})", groups.enabled.length)}
                        </Text>
                        {groups.enabled.length === 0 ? (
                          <Text
                            style={{
                              fontSize: tokens.typography.micro,
                              color: palette.muted,
                              paddingLeft: 4,
                            }}
                          >
                            {tr("None")}
                          </Text>
                        ) : (
                          groups.enabled.map(row)
                        )}
                      </View>

                      {groups.disabled.length > 0 ? (
                        <View style={{ gap: 2 }}>
                          <Text
                            style={{
                              fontSize: tokens.typography.micro,
                              fontWeight: "600",
                              color: palette.muted,
                              paddingLeft: 4,
                            }}
                          >
                            {tr("Disabled ({0})", groups.disabled.length)}
                          </Text>
                          {groups.disabled.map(row)}
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  <Separator />
                  <Text role="header" style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted, paddingLeft: 4 }}>
                    {l("Subscriptions", "订阅")}
                  </Text>
                  <Button
                    selected={sel?.kind === "chatgpt"}
                    variant={sel?.kind === "chatgpt" ? "secondary" : "ghost"}
                    size="sm"
                    testID="settings.models.chatgptEntry"
                    onPress={() => requestSwitch({ kind: "chatgpt" })}
                    style={{
                      width: "100%",
                      justifyContent: "space-between",
                      backgroundColor:
                        sel?.kind === "chatgpt" ? navSelectedFill(scheme) : "transparent",
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Image testID="settings.models.openaiMark" src={openaiMark} style={{ width: 16, height: 16, borderRadius: tokens.radius.sm }} />
                      <Text
                        style={{
                          fontSize: tokens.typography.meta,
                          fontWeight: sel?.kind === "chatgpt" ? "600" : "500",
                          color: palette.text,
                        }}
                      >
                        {subscriptionName()}
                      </Text>
                    </View>
                  </Button>
                </View>
              );
            }}
          </View>
        </View>

        {/* 右栏：Provider 详情编辑 或 ChatGPT 订阅面板 */}
        <View testID="settings.models.detailPane" style={{ flex: 1, minWidth: 0, gap: tokens.spacing.md }}>
          {() =>
            templatePickerOpen() ? (
              <ProviderTemplatePicker copy={props.ctx.copy} locale={props.ctx.locale}
                templates={() => {
                  const st = currentStatus();
                  return st ? providerGroups(st).templates : [];
                }}
                onPick={tpl => requestSwitch({ kind: "template", tpl })}
                onClose={() => templatePickerOpen.set(false)}
              />
            ) : activeSelection()?.kind === "chatgpt" ? (
              <ChatGPTSubscriptionPanel
                title={subscriptionName()}
                ctx={props.ctx}
                target={resolveTarget}
                canWrite={canFullCrud}
                onChanged={() => {
                  props.ctx.onModelsChanged?.();
                  void load(false);
                }}
              />
            ) : (
              <View style={{ gap: tokens.spacing.md }}>
                {() => {
                  void tick();
                  void editorVersion();
                  const scheme = colorScheme();
                  const palette = surfacePalette(scheme);
                  const st = currentStatus();
                  const sel = activeSelection();
                  const locked = isControllerLocked();
                  const writable = canFullCrud();
                  const nativeDesktop = props.ctx.nativeDesktop?.();
                  const canRevealStored = Boolean(
                    nativeDesktop &&
                      sel?.kind === "provider" &&
                      editor?.authentication === "apiKey" &&
                      props.ctx.host.localSettings,
                  );
                  const canReveal = () =>
                    Boolean(editor?.authentication === "apiKey" && (secretInput().length > 0 || canRevealStored));
                  const isKeyShown = () =>
                    Boolean(revealedKey() || (secretInput().length > 0 && draftKeyVisible()));

                  if (!editor) {
                    return (
                      <SettingsNotice
                        tone="info"
                        message={tr("Select a provider on the left or click Add Provider to configure models.")}
                      />
                    );
                  }
                  const ed = editor;
                  const filteredModels = () => ed.search(modelSearch());
                  const matches = () => {
                    const filter = discoverySearch().trim().toLowerCase();
                    return discoveredResult()?.models.filter(id => id.toLowerCase().includes(filter)) ?? [];
                  };
                  const configured = new Set(ed.draft.models.map(m => m.id));
                  const candidates = () => matches().filter(id => !configured.has(id));
                  const selected = new Set(selectedDiscovered());
                  const allSelected = () => candidates().length > 0 && candidates().every(id => selected.has(id));
                  const field = (key: "name" | "baseUrl") => {
                    void fieldVersion();
                    return ed.draft[key];
                  };
                  const isDirty = () => {
                    void fieldVersion();
                    return secretInput().length > 0 || ed.dirty;
                  };
                  const copy = props.ctx.copy().models;
                  const conflict = conflictsWithDefault(ed, st);
                  const providerDisabled = ed.draft.enabled === false;
                  const fieldsDisabled = providerFieldsDisabled(ed);
                  const existingProvider =
                    sel?.kind === "provider"
                      ? st?.data.find((p) => p.id === sel.id)
                      : undefined;
                  const storedKey = existingProvider && !st?.credentialErrors?.[existingProvider.id] && st?.credentialStates?.[existingProvider.id] === "available" &&
                    (st.credentialSources?.[existingProvider.id] ?? existingProvider.connection?.credentialSource) === "stored";

                  return (
                    <View style={{ gap: tokens.spacing.md }}>
                      <View testID="settings.models.providerEditorCard">
                        <View style={{ gap: tokens.spacing.sm }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: tokens.spacing.xs,
                            }}
                          >
                            <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: tokens.spacing.xs }}>
                              <Text
                                style={{
                                  fontSize: tokens.typography.subtitle,
                                  numberOfLines: 1, textOverflow: "ellipsis", maxWidth: "100%",
                                  fontWeight: "600",
                                  color: providerDisabled ? palette.muted : palette.text,
                                }}
                              >
                                {field("name") || tr("New Provider")}
                              </Text>
                              {storedKey ? <Badge variant="secondary" testID="settings.models.storedKey">{copy.storedKey}</Badge> : null}
                              {sel?.kind === "new" ? (
                                <Button testID="settings.models.cancelSetup" variant="ghost" size="xs" disabled={saving()}
                                  onPress={() => requestSwitch(previous ?? { kind: "empty" })}>
                                  {tr("Cancel")}
                                </Button>
                              ) : null}
                              {providerDisabled ? (
                                <Badge variant="secondary" testID="settings.models.disabledBadge">
                                  {tr("Disabled")}
                                </Badge>
                              ) : null}
                              {() => isDirty() ? (
                                <Badge variant="warning" testID="settings.models.dirtyBadge">
                                  {tr("Unsaved")}
                                </Badge>
                              ) : null}
                            </View>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                              <SettingsSwitch
                                testID="settings.models.editor.enabled"
                                accessibilityLabel={l("Enable provider", "启用供应商")}
                                size="sm"
                                checked={ed.draft.enabled !== false}
                                disabled={!writable || locked}
                                onChange={(e) => {
                                  if (!e.checked) {
                                    hidePreview();
                                    invalidateDiscovery();
                                  }
                                  ed.draft.enabled = e.checked;
                                  bumpEditor();
                                }}
                              />
                              <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                                {ed.draft.enabled !== false ? tr("Enabled") : tr("Disabled")}
                              </Text>
                            </View>
                          </View>

                          {providerDisabled ? (
                            <SettingsNotice
                              testID="settings.models.disabledNotice"
                              tone="info"
                              compact
                              message={tr(
                                "This provider is disabled. Enable it to edit settings or test connections.",
                              )}
                            />
                          ) : null}

                          <View
                            testID="settings.models.editorFields"
                            style={{
                              gap: tokens.spacing.sm,
                              opacity: providerDisabled ? 0.56 : 1,
                            }}
                          >
                            <View style={{ flexDirection: compact() ? "column" : "row", gap: tokens.spacing.sm }}>
                              <View style={{ flex: compact() ? undefined : 1, gap: 4 }}>
                                <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                                  {tr("Provider Name")}
                                </Text>
                                <Input
                                  testID="settings.models.editor.name"
                                  accessibilityLabel={l("Provider name", "供应商名称")}
                                  size="sm"
                                  disabled={fieldsDisabled}
                                  value={field("name")}
                                  onChange={(e) => {
                                    ed.draft.name = e.value;
                                    fieldVersion.update(v => v + 1);
                                  }}
                                />
                              </View>
                              <View style={{ width: compact() ? undefined : 216, gap: 4 }}>
                                <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                                  {l("API format", "API 格式")}
                                </Text>
                                <ToggleGroup
                                  testID="settings.models.editor.protocol"
                                  variant="outline"
                                  size="xs"
                                  disabled={fieldsDisabled}
                                  value={[ed.draft.protocol]}
                                  onChange={(e) => {
                                    const next = e.value?.[0];
                                    if (next === "responses" || next === "chatCompletions") {
                                      ed.draft.protocol = next;
                                      bumpEditor();
                                    }
                                  }}
                                >
                                  <ToggleGroupItem value="chatCompletions"
                                    style={ed.draft.protocol === "chatCompletions" ? { backgroundColor: palette.userBubble } : undefined}>
                                    Chat Completions
                                  </ToggleGroupItem>
                                  <ToggleGroupItem value="responses"
                                    style={ed.draft.protocol === "responses" ? { backgroundColor: palette.userBubble } : undefined}>
                                    Responses
                                  </ToggleGroupItem>
                                </ToggleGroup>
                              </View>
                            </View>

                            <View style={{ gap: 4 }}>
                              <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                                {tr("Base URL")}
                              </Text>
                              <Input
                                testID="settings.models.editor.baseUrl"
                                accessibilityLabel={tr("Base URL")}
                                size="sm"
                                disabled={fieldsDisabled}
                                placeholder="https://api.openai.com/v1"
                                value={field("baseUrl")}
                                onChange={(e) => {
                                  ed.draft.baseUrl = e.value;
                                  fieldVersion.update(v => v + 1);
                                }}
                              />
                            </View>

                            {/* 认证模式与独立临时密钥控件 */}
                            <View style={{ gap: 6 }}>
                              <View
                                style={{
                                  flexWrap: "wrap", gap: tokens.spacing.xs,
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                }}
                              >
                                <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                                  {tr("Authentication")}
                                </Text>
                                <ToggleGroup
                                  testID="settings.models.editor.authMode"
                                  variant="outline"
                                  size="xs"
                                  disabled={fieldsDisabled}
                                  value={[ed.authentication]}
                                  onChange={(e) => {
                                    const next = e.value?.[0] === "none" ? "none" : "apiKey";
                                    ed.authentication = next;
                                    if (next === "none") clearTransientSecret();
                                    bumpEditor();
                                  }}
                                >
                                  <ToggleGroupItem value="apiKey" testID="settings.models.editor.auth.apiKey"
                                    style={ed.authentication === "apiKey" ? { backgroundColor: palette.userBubble } : undefined}>
                                    {tr("API Key")}
                                  </ToggleGroupItem>
                                  <ToggleGroupItem value="none" testID="settings.models.editor.auth.none"
                                    style={ed.authentication === "none" ? { backgroundColor: palette.userBubble } : undefined}>
                                    {l("No authentication", "无需认证")}
                                  </ToggleGroupItem>
                                </ToggleGroup>
                              </View>

                              {ed.authentication === "apiKey" ? (
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                  <Icon icon={KeyRound} size={13} class={iconClassFor(scheme, "muted")} />
                                  <View style={{ flex: 1 }}>
                                    <Input
                                      testID="settings.models.editor.apiKey"
                                      size="sm"
                                      masked={!draftKeyVisible()}
                                      disabled={fieldsDisabled}
                                      placeholder={
                                        storedKey
                                          ? compact() ? providerCopy(props.ctx.locale).replace : tr("Saved in credential store (replace…)")
                                          : tr("Enter API key…")
                                      }
                                      value={secretInput()}
                                      onChange={(e) => {
                                        if (revealedKey() || revealingKey()) hidePreview();
                                        if (e.value.length === 0 && draftKeyVisible()) draftKeyVisible.set(false);
                                        ed.credentialsChanged = e.value.length > 0;
                                        secretInput.set(e.value);
                                      }}
                                      onBlur={() => {
                                        if (revealedKey() || revealingKey() || draftKeyVisible()) hidePreview();
                                      }}
                                    />
                                  </View>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    testID="settings.models.editor.revealKey"
                                    disabled={!canReveal() || revealingKey() || providerDisabled}
                                    onBlur={() => {
                                      if (revealedKey() || revealingKey() || draftKeyVisible()) hidePreview();
                                    }}
                                    onPress={() => void handleToggleReveal()}
                                  >
                                    <Icon
                                      icon={isKeyShown() ? EyeOff : Eye}
                                      size={13}
                                      class={iconClassFor(scheme, "default")}
                                    />
                                    {isKeyShown() ? tr("Hide") : tr("Reveal")}
                                  </Button>
                                </View>
                              ) : null}
                            </View>
                          </View>

                          {!providerDisabled && revealedKey() ? (
                            <View style={{ padding: tokens.spacing.sm, backgroundColor: palette.surfaceElevated, borderRadius: tokens.radius.sm }}>
                              <Text testID="settings.models.keyPreview" style={{ color: palette.text, fontSize: tokens.typography.meta }}>
                                {revealedKey()}
                              </Text>
                            </View>
                          ) : null}
                          {conflict ? (
                            <SettingsNotice tone="warning" compact
                              message={l(`Clear the saved default ${conflict.modelId} before saving this change.`,
                                `请先清除已保存的默认模型 ${conflict.modelId}，再保存本次更改。`)}
                              action={
                                <Button variant="outline" size="xs" testID="settings.models.clearDefault"
                                  disabled={!writable || locked || saving() || st?.revision !== ed.expectedRevision}
                                  onPress={() => void clearConflictingDefault(ed)}>
                                  {l("Clear default", "清除默认模型")}
                                </Button>
                              }
                            />
                          ) : null}
                          {() => editorError() ? (
                            <SettingsNotice testID="settings.models.error" tone="error" compact message={editorError()} />
                          ) : !isDirty() && probeStatus() ? (
                            <SettingsNotice
                              testID="settings.models.probeResult"
                              tone="success"
                              compact
                              message={probeStatus()}
                            />
                          ) : null}

                          <Separator />

                          {/* 操作按钮分组：左侧轻量工具操作，右侧主保存操作（破坏性删除隔离至独立危险区） */}
                          <View
                            testID="settings.models.editorActions"
                            style={{
                              flexDirection: "row",
                              flexWrap: "wrap",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: tokens.spacing.sm,
                              paddingTop: 2,
                            }}
                          >
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                              <Button
                                variant="outline"
                                size="xs"
                                testID="settings.models.probe"
                                disabled={isDirty() || probing() || locked || providerDisabled || sel?.kind !== "provider"}
                                onPress={() => void handleProbe()}
                              >
                                <Icon icon={Wifi} size={12} class={iconClassFor(scheme, "default")} />
                                {isDirty() ? copy.saveToTest : probing() ? tr("Testing…") : tr("Test connection")}
                              </Button>
                              <Button
                                variant="outline"
                                size="xs"
                                testID="settings.models.discover"
                                disabled={discovering() || fieldsDisabled}
                                onPress={() => void handleDiscover()}
                              >
                                <Icon icon={RefreshCw} size={12} class={iconClassFor(scheme, "default")} />
                                {discovering() ? l("Fetching…", "获取中…") : l("Fetch models", "发现模型")}
                              </Button>
                            </View>

                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                              {() => isDirty() ? (
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  testID="settings.models.discard"
                                  disabled={saving()}
                                  onPress={() => {
                                    invalidateDiscovery();
                                    ed.discard();
                                    editorError.set("");
                                    clearTransientSecret();
                                    bumpEditor();
                                  }}
                                >
                                  {tr("Discard")}
                                </Button>
                              ) : null}
                              <Button
                                variant={isDirty() ? "default" : "outline"}
                                size="xs"
                                testID="settings.models.saveProvider"
                                disabled={!writable || locked || saving() || Boolean(conflict) || (!isDirty() && sel?.kind === "provider")}
                                onPress={() => void saveCurrentProvider()}
                              >
                                {tr("Save")}
                              </Button>
                            </View>
                          </View>

                          {/* 发现模型批量添加面板 */}
                          {discoveredResult() ? (
                            <View
                              testID="settings.models.discoveredPanel"
                              style={{
                                gap: tokens.spacing.xs,
                                padding: tokens.spacing.sm,
                                borderRadius: tokens.radius.sm,
                                borderWidth: 1,
                                borderColor: palette.borderStrong,
                                backgroundColor: palette.surfaceElevated,
                              }}
                            >
                              <View
                                style={{
                                  flexWrap: "wrap", gap: tokens.spacing.xs,
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                }}
                              >
                                <Text
                                  style={{
                                    fontSize: tokens.typography.meta,
                                    fontWeight: "600",
                                    color: palette.text,
                                  }}
                                >
                                  {tr("Discovered Models ({0})", discoveredResult()!.models.length)}
                                </Text>
                                <View style={{ flexDirection: "row", gap: 6 }}>
                                  <Button
                                    variant="default"
                                    size="xs"
                                    testID="settings.models.addDiscovered"
                                    disabled={fieldsDisabled || selectedDiscovered().length === 0}
                                    onPress={() => {
                                      const result = discoveredResult();
                                      if (!result || providerFieldsDisabled(ed)) return;
                                      try {
                                        ed.addDiscovered(result, selectedDiscovered());
                                        invalidateDiscovery();
                                        bumpEditor();
                                      } catch (error) {
                                        errorText.set("");
                                        editorError.set(errMsg(error));
                                      }
                                    }}
                                  >
                                    {tr("Add Selected ({0})", selectedDiscovered().length)}
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    onPress={invalidateDiscovery}
                                  >
                                    {tr("Dismiss")}
                                  </Button>
                                </View>
                              </View>

                              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.sm }}>
                                <View style={{ flex: 1 }}>
                                  <Input testID="settings.models.discoverySearch" size="sm" placeholder={tr("Filter models…")}
                                    value={discoverySearch()} onChange={e => discoverySearch.set(e.value)} />
                                </View>
                                <Button testID="settings.models.toggleDiscovered" variant="outline" size="xs"
                                  disabled={fieldsDisabled || !candidates().length}
                                  onPress={() => {
                                    if (providerFieldsDisabled(ed)) return;
                                    const next = new Set(selectedDiscovered());
                                    const clear = allSelected();
                                    for (const id of candidates()) clear ? next.delete(id) : next.add(id);
                                    selectedDiscovered.set([...next]);
                                  }}
                                >
                                  {allSelected() ? copy.clear : copy.selectAll}
                                </Button>
                              </View>
                              <ScrollArea style={{ maxHeight: 150 }}>
                                <View style={{ gap: 4 }}>
                                  {() => !matches().length ? <Text style={{ color: palette.muted }}>{copy.noMatches}</Text> : null}
                                  {() => matches().map((mid) => {
                                    const checked = selected.has(mid);
                                    const exists = configured.has(mid);
                                    return (
                                      <View
                                        style={{
                                          flexDirection: "row",
                                          alignItems: "center",
                                          justifyContent: "space-between",
                                          gap: 8,
                                        }}
                                      >
                                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                          <Checkbox
                                            testID={`settings.models.discovered.${mid}`}
                                            checked={checked}
                                            disabled={fieldsDisabled || exists}
                                            onChange={(e) => {
                                              if (providerFieldsDisabled(ed)) return;
                                              const next = e.checked
                                                ? [...selectedDiscovered(), mid]
                                                : selectedDiscovered().filter((x) => x !== mid);
                                              selectedDiscovered.set(next);
                                            }}
                                          />
                                          <Text
                                            style={{
                                              fontSize: tokens.typography.meta,
                                              color: exists ? palette.muted : palette.text,
                                            }}
                                          >
                                            {mid}
                                          </Text>
                                        </View>
                                        {exists ? <Badge variant="secondary">{tr("Added")}</Badge> : null}
                                      </View>
                                    );
                                  })}
                                </View>
                              </ScrollArea>
                            </View>
                          ) : null}
                        </View>
                      </View>

                      {/* Provider 下模型列表与 CRUD */}
                      <View style={{ opacity: providerDisabled ? 0.56 : 1, gap: tokens.spacing.xs }}>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: tokens.spacing.sm }}>
                          <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>
                            {`${l("Models", "模型")} · ${ed.draft.models.length}`}
                          </Text>
                          <Button variant="outline" size="xs" testID="settings.models.addModel" disabled={fieldsDisabled}
                            onPress={() => {
                              hidePreview();
                              modelEditorTarget.set({
                                model: { id: "", enabled: true, capabilities: { tools: true, vision: false, reasoning: false }, parameters: {} },
                              });
                            }}>
                            {l("Add model", "添加模型")}
                          </Button>
                        </View>
                        <View style={{ gap: tokens.spacing.xs }}>
                          <SettingsSearchInput testID="settings.models.modelSearch" size="sm" disabled={providerDisabled}
                            accessibilityLabel={l("Search model name or ID", "搜索模型名称或 ID")}
                            placeholder={l("Search model name or ID", "搜索模型名称或 ID")} value={modelSearch()} onChange={e => modelSearch.set(e.value)} />
                            {() => filteredModels().length === 0 ? (
                              <Text
                                style={{
                                  fontSize: tokens.typography.meta,
                                  color: palette.muted,
                                  padding: tokens.spacing.xs,
                                }}
                              >
                                {modelSearch() ? copy.noMatches : tr("No models configured for this provider.")}
                              </Text>
                            ) : (
                              filteredModels().map((m, idx) => (
                                <SettingsRow
                                  testID={`settings.models.modelRow.${m.id}`}
                                  divider={idx > 0}
                                  disabled={providerDisabled}
                                  title={m.displayName?.trim() && m.displayName.trim() !== m.id ? `${m.displayName.trim()} (${m.id})` : m.id}
                                  detail={
                                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: tokens.spacing.xs }}>
                                      {[
                                        m.parameters?.contextWindowTokens && tr("{0}k ctx", Math.round(m.parameters.contextWindowTokens / 1000)),
                                        m.capabilities?.reasoning && tr("Reasoning"),
                                        m.capabilities?.vision && tr("Vision"),
                                        m.capabilities?.tools && tr("Tools"),
                                      ].filter(Boolean).map(label => <Badge variant="secondary">{label}</Badge>)}
                                    </View>
                                  }
                                  control={
                                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                                      {ed.draft.models.length > 1 && !modelSearch() ? (["up", "down"] as const).map(direction => (
                                        <Button variant="ghost" size="xs" iconOnly
                                          testID={`settings.models.model${direction === "up" ? "Up" : "Down"}.${m.id}`}
                                          accessibilityLabel={`${direction === "up" ? tr("Move up") : tr("Move down")} · ${m.id}`}
                                          disabled={fieldsDisabled || (direction === "up" ? idx === 0 : idx === ed.draft.models.length - 1)}
                                          onPress={() => {
                                            ed.changeModel(m.id, direction);
                                            bumpEditor();
                                          }}>
                                          <Icon icon={direction === "up" ? ChevronUp : ChevronDown} size={15} class={iconClassFor(scheme, "default")} />
                                        </Button>
                                      )) : null}
                                      <SettingsSwitch
                                        testID={`settings.models.modelToggle.${m.id}`}
                                        size="sm"
                                        checked={m.enabled !== false}
                                        disabled={fieldsDisabled}
                                        onChange={() => {
                                          ed.changeModel(m.id, "toggle");
                                          bumpEditor();
                                        }}
                                      />
                                      <Button
                                        variant="ghost"
                                        size="xs"
                                        iconOnly
                                        testID={`settings.models.modelEdit.${m.id}`}
                                        accessibilityLabel={tr("Edit model")}
                                        disabled={fieldsDisabled}
                                        onPress={() => {
                                          hidePreview();
                                          modelEditorTarget.set({ model: { ...m }, previousId: m.id });
                                        }}
                                      >
                                        <Icon icon={Pencil} size={12} class={iconClassFor(scheme, "muted")} />
                                      </Button>
                                      <Button
                                        variant="ghost"
                                        size="xs"
                                        iconOnly
                                        testID={`settings.models.modelDelete.${m.id}`}
                                        accessibilityLabel={tr("Remove model")}
                                        disabled={fieldsDisabled}
                                        onPress={() => {
                                          ed.changeModel(m.id, "remove");
                                          bumpEditor();
                                        }}
                                      >
                                        <Icon icon={Trash2} size={12} class={iconClassFor(scheme, "muted")} />
                                      </Button>
                                    </View>
                                  }
                                />
                              ))
                            )}
                        </View>
                      </View>

                      {/* 破坏性删除隔离区：与常规工具及保存操作物理分离，避免误点 */}
                      {sel?.kind === "provider" ? (
                        <View
                          testID="settings.models.dangerZone"
                          style={{ borderTopWidth: hairlineTokens(scheme).width, borderTopColor: hairlineTokens(scheme).resting }}
                        >
                          <SettingsRow
                            title={tr("Delete provider")}
                            control={
                              <Button
                                variant="destructive"
                                size="xs"
                                testID="settings.models.deleteProvider"
                                disabled={!writable || locked || saving()}
                                onPress={() => {
                                  hidePreview();
                                  stagedDeleteMode = "remove";
                                  confirmDeleteMode.set("remove");
                                }}
                              >
                                <Icon icon={Trash2} size={12} class={iconClassFor(scheme, "inverted")} />
                                {tr("Delete")}
                              </Button>
                            }
                          />
                        </View>
                      ) : null}
                    </View>
                  );
                }}
              </View>
            )
          }
        </View>
      </View>

      {/* 模型编辑弹框 */}
      <ModelEditorDialog
        open={() => modelEditorTarget() !== null}
        initial={modelEditorTarget}
        others={() => editor?.draft.models ?? []}
        onSave={(validated, previousId) => {
          if (editor) {
            editor.put(validated, previousId);
            bumpEditor();
          }
          modelEditorTarget.set(null);
        }}
        onClose={() => modelEditorTarget.set(null)}
      />

      {/* 脏草稿切换确认 */}
      <AlertDialog
        open={pendingSwitchTarget() !== null}
        onOpenChange={(ev) => {
          if (!ev.open) pendingSwitchTarget.set(null);
        }}
      >
        <AlertDialogContent testID="settings.models.dirtySwitchDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Discard unsaved provider changes?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("You have unsaved changes in the current provider editor. Discard them to switch?")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => pendingSwitchTarget.set(null)}>
              {tr("Stay")}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.models.dirtySwitchConfirm"
              onPress={() => {
                const next = pendingSwitchTarget() ?? stagedSwitchTarget;
                stagedSwitchTarget = null;
                pendingSwitchTarget.set(null);
                if (next) applySwitch(next);
              }}
            >
              {tr("Discard & Switch")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 删除 Provider 二次确认 */}
      <AlertDialog
        open={confirmDeleteMode() !== null}
        onOpenChange={(ev) => {
          if (!ev.open) confirmDeleteMode.set(null);
        }}
      >
        <AlertDialogContent testID="settings.models.deleteConfirmDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Delete Provider?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("This removes the provider configuration and saved credentials from Host storage.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => confirmDeleteMode.set(null)}>
              {tr("Cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.models.deleteConfirm"
              onPress={() => {
                const mode = confirmDeleteMode() ?? stagedDeleteMode;
                stagedDeleteMode = null;
                const sel = activeSelection();
                const st = currentStatus();
                confirmDeleteMode.set(null);
                if (!mode || sel?.kind !== "provider" || !st?.revision) return;
                void runProviderCommand(
                  { operation: mode, id: sel.id, expectedRevision: st.revision },
                  tr("Provider deleted."),
                  async () => {
                    editor = null;
                    activeSelection.set(null);
                    clearTransientSecret();
                    savedNotice.set(tr("Provider deleted."));
                    await load(false);
                    props.ctx.onModelsChanged?.();
                    if (props.ctx.onRefreshShell) {
        try {
          await props.ctx.onRefreshShell();
        } catch (refreshError) {
          errorText.set(errMsg(refreshError));
        }
      }
                  },
                );
              }}
            >
              {tr("Delete Provider")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 重置凭据存储二次确认 */}
      <AlertDialog
        open={confirmResetStorageOpen()}
        onOpenChange={(ev) => {
          if (!ev.open) confirmResetStorageOpen.set(false);
        }}
      >
        <AlertDialogContent testID="settings.models.resetStorageDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Reset Credential Storage?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("All stored provider API keys will be cleared and must be re-entered.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => confirmResetStorageOpen.set(false)}>
              {tr("Cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              testID="settings.models.resetStorageConfirm"
              onPress={() => {
                hidePreview();
                const st = currentStatus();
                confirmResetStorageOpen.set(false);
                if (!st?.revision) return;
                void runProviderCommand(
                  { operation: "resetStorage", expectedRevision: st.revision },
                  tr("Credential storage reset."),
                );
              }}
            >
              {tr("Confirm Reset")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </View>
  );
}

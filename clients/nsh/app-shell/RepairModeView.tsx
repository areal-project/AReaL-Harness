// 零双写恢复界面：在检测到损坏二进制或缺失运行时后呈现克制的 Stage 2 原生修复卡片，绝不写入用户态或触发 Host 重连循环。
import { Clipboard, Text, View, colorScheme, signal } from "nsh";
import { SurfaceButton } from "../ui-kit/SurfacePrimitives";
import {
  elevationLadder,
  hairlineTokens,
  surfacePalette,
  surfaceShadows,
  tokens,
} from "../ui-kit/desktopTokens";
import { tr } from "../shared/i18n";
import {
  formatRepairDiagnosticSummary,
  type RepairDiagnosticReport,
  type RepairFailureCode,
} from "./repairMode";

export type RepairModeViewProps = {
  report: RepairDiagnosticReport;
  onRetry: () => void;
  onReverify: () => void;
  onCopyDiagnostic?: (text: string) => void;
};

function localizedReason(code: RepairFailureCode): string {
  switch (code) {
    case "broken_binary":
      return tr("The application binary could not be verified. Reinstall or retry verification.");
    case "missing_runtime":
      return tr("Required native runtime components are missing from this installation.");
    case "invalid_signature":
      return tr("The application bundle signature check failed. Reinstall a signed copy.");
    case "corrupted_bundle":
      return tr("The application bundle appears incomplete or corrupted.");
    case "bridge_unavailable":
      return tr("Native runtime bindings are unavailable in this installation.");
  }
}

export function RepairModeView(props: RepairModeViewProps) {
  const copied = signal(false);
  const handleCopy = () => {
    const summary = formatRepairDiagnosticSummary(props.report);
    if (props.onCopyDiagnostic) {
      props.onCopyDiagnostic(summary);
    } else {
      void Promise.resolve(Clipboard.writeText(summary)).catch(() => {
        // 剪贴板不可用时保持只读，不产生额外写入。
      });
    }
    copied.set(true);
  };

  return () => {
    const scheme = colorScheme() === "dark" ? "dark" : "light";
    const palette = surfacePalette(scheme);
    const ladder = elevationLadder(scheme);
    const hairline = hairlineTokens(scheme);
    const shadows = surfaceShadows(scheme);

    return (
      <View
        testID="repair.mode.root"
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: ladder.L0,
          padding: 32,
        }}
      >
        <View
          testID="repair.mode.card"
          style={{
            width: 480,
            maxWidth: "100%",
            backgroundColor: ladder.L2,
            borderRadius: tokens.radius.lg,
            borderCurve: "continuous",
            borderWidth: hairline.width,
            borderColor: hairline.strong,
            boxShadow: [...shadows.card],
            padding: 24,
            gap: 16,
          }}
        >
          <View style={{ gap: 6 }}>
            <Text
              testID="repair.mode.title"
              style={{
                fontSize: tokens.typography.title,
                fontWeight: "600",
                color: palette.text,
              }}
            >
              {tr("Safe Recovery Mode")}
            </Text>
            <Text
              testID="repair.mode.reason"
              style={{
                fontSize: tokens.typography.body,
                color: palette.muted,
              }}
            >
              {localizedReason(props.report.code)}
            </Text>
          </View>

          <View
            style={{
              backgroundColor: ladder.L1,
              borderRadius: tokens.radius.sm,
              borderCurve: "continuous",
              borderWidth: hairline.width,
              borderColor: hairline.resting,
              padding: 12,
              gap: 4,
            }}
          >
            <Text
              testID="repair.mode.readonly"
              style={{
                fontSize: tokens.typography.meta,
                color: palette.muted,
              }}
            >
              {tr("No local workspace files or Host state were modified.")}
            </Text>
            <Text
              testID="repair.mode.code"
              style={{
                fontSize: tokens.typography.micro,
                color: palette.faint,
              }}
            >
              {tr("Diagnostic code: {0}", props.report.code)}
            </Text>
          </View>

          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <SurfaceButton
              testID="repair.copy"
              label={copied() ? tr("Copied summary") : tr("Copy diagnostic summary")}
              variant="ghost"
              onPress={handleCopy}
            />
            <SurfaceButton
              testID="repair.reverify"
              label={tr("Re-verify")}
              variant="secondary"
              onPress={props.onReverify}
            />
            <SurfaceButton
              testID="repair.retry"
              label={tr("Retry")}
              variant="primary"
              onPress={props.onRetry}
            />
          </View>
        </View>
      </View>
    );
  };
}

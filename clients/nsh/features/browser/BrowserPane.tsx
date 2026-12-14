import { Image, Text, View, cleanup, signal, colorScheme } from "nsh";
import { Input } from "nsh/base";
import { ActionButton, StatusPill } from "../../ui-kit/SurfacePrimitives";
import { tokens, surfacePalette } from "../../ui-kit/tokens";
import type { WorkbenchHost } from "../../app-shell/contracts";
import { fit, point, viewport, type Preview } from "./viewport";

export function BrowserPane(props: {
  host: WorkbenchHost;
  target: { projectId: string; threadId: string };
  close: () => void;
}) {
  const { projectId, threadId } = props.target;
  const browser = props.host.browser?.(projectId, threadId);
  if (!browser)
    return (
      <View>
        <Text>Browser unavailable for this thread</Text>
        <ActionButton label="Hide browser" onPress={props.close} />
      </View>
    );
  const view = signal<Preview>(browser.view),
    busy = signal(false),
    error = signal("");
  const size = signal({ width: 0, height: 0 });
  let address = "";
  browser.onChange = (v) => view.set(v);
  cleanup(() => {
    browser.onChange = undefined;
    void browser.hide().catch(() => {});
  });
  async function run(action: () => Promise<unknown>) {
    if (busy()) return;
    busy.set(true);
    error.set("");
    try {
      await action();
    } catch (e) {
      error.set(String(e));
    } finally {
      busy.set(false);
    }
  }
  void run(() => browser.show());
  const command = (method: string, params: Record<string, unknown>) =>
    void run(() => browser.command(method, params));
  const page = (op: string, fields = {}) => command("browser.page.command", { op, ...fields });
  const state = () => view().state;
  const human = () => state()?.owner === "human";
  const row = { flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs } as const;
  return (
    <View style={{ flex: 1, gap: tokens.spacing.sm, padding: tokens.spacing.sm }}>
      <View style={row}>
        <StatusPill label={state() ? (human() ? "Human control" : "Agent control") : "Browser"} />
        <ActionButton label="Hide browser" onPress={props.close} />
      </View>
      <Input
        testID="browser.address"
        placeholder="https://"
        onChange={(e) => {
          address = e.value.trim();
        }}
      />
      {() =>
        !state() ? (
          <ActionButton
            label="Open page"
            disabled={busy()}
            onPress={() => void run(() => browser.open(address))}
          />
        ) : (
          <View style={row}>
            <ActionButton
              label={human() ? "Return to agent" : "Take over"}
              disabled={busy()}
              onPress={() =>
                command(human() ? "browser.control.release" : "browser.control.take", {
                  userIntent: true,
                })
              }
            />
            <ActionButton
              label="Close page"
              disabled={busy()}
              onPress={() => command("browser.close", { scope: "page", userIntent: true })}
            />
            <ActionButton
              label="Refresh preview"
              disabled={busy()}
              onPress={() => void run(() => browser.show())}
            />
          </View>
        )
      }
      {() =>
        human() && !view().picture?.captureId ? (
          <View style={row}>
            <ActionButton label="Go" onPress={() => page("navigate", { url: address })} />
            <ActionButton label="Back" onPress={() => page("back")} />
            <ActionButton label="Forward" onPress={() => page("forward")} />
            <ActionButton label="Reload" onPress={() => page("reload")} />
            <ActionButton label="New tab" onPress={() => page("createTab")} />
            <ActionButton
              label="Close tab"
              onPress={() => page("closeTab", { pageId: state()?.fence.page.pageId })}
            />
            {view().pages.map((p, i) => (
              <ActionButton
                label={String(i + 1)}
                active={p.pageId === state()?.fence.page.pageId}
                onPress={() => page("selectPage", { pageId: p.pageId })}
              />
            ))}
            <ActionButton
              label="Freeze"
              onPress={() => command("browser.capture", { mode: "viewport" })}
            />
          </View>
        ) : null
      }
      {() =>
        view().picture?.captureId ? (
          <ActionButton
            label="End selection"
            onPress={() =>
              command("browser.annotation.command", {
                op: "endRegion",
                captureId: view().picture?.captureId,
              })
            }
          />
        ) : null
      }
      <Text style={{ color: surfacePalette(colorScheme()).muted }}>
        {error() ||
          view().error ||
          (view().picture?.captureId
            ? "Select an element in the capture"
            : human()
              ? "Type in the Chromium window"
              : "Read-only preview")}
      </Text>
      <View
        testID="browser.viewport"
        style={{ flex: 1, overflow: "hidden" }}
        onLayout={(e) => size.set(e.bounds.size)}
        onPress={(e) => {
          const pic = view().picture;
          if (!pic?.captureId) return;
          const p = point(size(), pic, e.position.x, e.position.y);
          if (p)
            command("browser.select", {
              op: "pick",
              captureId: pic.captureId,
              point: p,
            });
        }}
      >
        {() => {
          const pic = view().picture;
          if (!pic) return null;
          const b = fit(size(), pic),
            r = pic.rect;
          return (
            <View style={{ flex: 1 }}>
              <Image src={pic.src} fadeDuration={0} style={{ flex: 1, objectFit: "contain" }} />
              {r && (
                <View
                  style={{
                    position: "absolute",
                    left: b.left + (r.x * b.width) / viewport.width,
                    top: b.top + (r.y * b.height) / viewport.height,
                    width: (r.width * b.width) / viewport.width,
                    height: (r.height * b.height) / viewport.height,
                    borderWidth: 2,
                    borderColor: surfacePalette(colorScheme()).accent,
                  }}
                />
              )}
            </View>
          );
        }}
      </View>
    </View>
  );
}

import { Image, Text, View, cleanup, signal, colorScheme } from "nsh";
import { Input } from "nsh/base";
import { ActionButton, StatusPill } from "../../ui-kit/SurfacePrimitives";
import { tokens, surfacePalette } from "../../ui-kit/tokens";
import { fit, point, viewport, type Preview, type Viewport } from "./viewport";

export function BrowserPane(props: { browser?: Viewport; close: () => void }) {
  const { browser } = props;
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
  const runtime = signal<Awaited<ReturnType<Viewport["runtime"]>> | undefined>(undefined);
  let alive = true;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let archive = "",
    descriptor = "";
  const size = signal({ width: 0, height: 0 });
  let address = "";
  browser.onChange = (v) => view.set(v);
  cleanup(() => {
    alive = false;
    clearTimeout(refresh);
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
  const manage = (
    action: Parameters<Viewport["runtime"]>[0],
    params: Record<string, unknown> = {},
  ) =>
    void run(async () => {
      clearTimeout(refresh);
      const next = await browser.runtime(action, params);
      if (!alive) return;
      runtime.set(next);
      if (next.phase === "ready") await browser.show();
      else if (next.operationId) refresh = setTimeout(() => manage("status"), 600);
    });
  if (browser.runtimeAvailable) manage("status");
  else void run(() => browser.show());
  const command = (method: string, params: Record<string, unknown>) =>
    void run(() => browser.command(method, params));
  const page = (op: string, fields = {}) => command("browser.page.command", { op, ...fields });
  const state = () => view().state;
  const human = () => state()?.owner === "human";
  const row = { flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs } as const;
  return (
    <View style={{ flex: 1, gap: tokens.spacing.sm, padding: tokens.spacing.sm }}>
      <View style={row}>
        <StatusPill
          label={state() ? (human() ? "Human control" : "Agent control") : "Browser"}
        />
        <ActionButton label="Hide browser" onPress={props.close} />
      </View>
      {() => {
        const value = runtime();
        if (!browser.runtimeAvailable) return null;
        return (
          <View style={{ gap: tokens.spacing.xs }}>
            <Text>
              {value
                ? "Browser runtime · " +
                 value.phase +
                 (value.version ? " · " + value.version : "") +
                 (value.digest ? " · " + value.digest.slice(0, 12) : "")
                : "Checking browser runtime…"}
            </Text>
            {value?.schedulePreflight ? (
              <Text>Install before scheduled tasks need the browser.</Text>
            ) : null}
            {value?.reason ? (
              <Text>
                {value.restartRequired
                  ? "Restart the desktop app."
                  : "Check the media or connection and retry."}
              </Text>
            ) : null}
            {value?.phase === "missing" && value.canManage ? (
              <View style={{ gap: tokens.spacing.xs }}>
                <Text>About 193 MiB to download, 466 MiB installed.</Text>
                <ActionButton
                  label="Download and install"
                  disabled={busy()}
                  onPress={() => manage("install")}
                />
                <Input
                  placeholder="Full archive path"
                  onChange={(e) => {
                    archive = e.value.trim();
                  }}
                />
                <Input
                  placeholder="Full signed descriptor path"
                  onChange={(e) => {
                    descriptor = e.value.trim();
                  }}
                />
                <ActionButton
                  label="Import signed media"
                  disabled={busy()}
                  onPress={() => manage("import", { archive, descriptor })}
                />
              </View>
            ) : null}
            {value?.phase === "missing" && !value.canManage ? (
              <Text>Ask the local administrator to install the browser.</Text>
            ) : null}
            {value?.operationId ? (
              <View>
                <Text>{Math.floor(value.received / 1048576)} MiB received</Text>
                {value.canManage ? (
                  <ActionButton
                    label="Cancel installation"
                    disabled={busy()}
                    onPress={() =>
                      manage("cancel", { operationId: value.operationId })
                    }
                  />
                ) : null}
              </View>
            ) : null}
            {value?.canManage &&
            value.installedVersions.some((v) => v.digest !== value.digest) ? (
              <ActionButton
                label="Remove unused older versions"
                disabled={busy()}
                onPress={() => manage("prune")}
              />
            ) : null}
            {value?.phase !== "ready" ? (
              <ActionButton
                label="Refresh status"
                disabled={busy()}
                onPress={() => manage("status")}
              />
            ) : null}
          </View>
        );
      }}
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
            disabled={
              busy() || (browser.runtimeAvailable && runtime()?.phase !== "ready")
            }
            onPress={() => void run(() => browser.open(address))}
          />
        ) : (
          <View style={row}>
            <ActionButton
              label={human() ? "Return to agent" : "Take over"}
              disabled={busy()}
              onPress={() =>
                command(
                  human() ? "browser.control.release" : "browser.control.take",
                  {
                    userIntent: true,
                  },
                )
              }
            />
            <ActionButton
              label="Close page"
              disabled={busy()}
              onPress={() =>
                command("browser.close", { scope: "page", userIntent: true })
              }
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
            <ActionButton
              label="Go"
              onPress={() => page("navigate", { url: address })}
            />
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
              <Image
                src={pic.src}
                fadeDuration={0}
                style={{ flex: 1, objectFit: "contain" }}
              />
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

import { cleanup, context, signal, View, WebView, type JSX, type WebViewRef } from "nsh";
import mermaidUrl from "../../assets/mermaid/mermaid.min.js.gz?url";
import { rendererHtml } from "./mermaidHtml";
import { MermaidPool, type Renderer } from "./mermaidPool";

export const MermaidContext = context<MermaidPool | null>(null);
export const offlineWebView = { incognito: true, allowNavigation: [] as string[] };

export async function loadRendererHtml() {
  if (!mermaidUrl.startsWith("asset:/")) throw Error("Missing Mermaid asset");
  const response = await fetch(mermaidUrl);
  if (!response.ok) throw Error("Unreadable Mermaid asset");
  return rendererHtml(Buffer.from(await response.arrayBuffer()).toString("base64"));
}

function OffscreenRenderer(props: { renderer: Renderer }) {
  const renderer = props.renderer;
  const html = signal("");
  let ref: WebViewRef;
  let active = true;
  cleanup(() => { active = false; });
  void loadRendererHtml().then(value => {
    if (active) html.set(value);
  }).catch(() => renderer.failed());
  return () => html() ? (
    <View class="absolute top-0 left-0 w-px h-px overflow-hidden opacity-0 pointer-events-none" accessibilityElementsHidden>
      <WebView {...offlineWebView} testID="mermaid.pool" class="w-[960px] h-[640px] shrink-0"
        html={html()} scrollable={false} focusable={false} ref={node => { ref = node; }}
        onMessage={({ data }) => {
          if (data === "ready") renderer.ready(request => ref.postMessage(JSON.stringify(request)));
          else if (data === "failed") renderer.failed();
          else renderer.message(data);
        }}
        onError={event => renderer.failed(event.code)} />
    </View>
  ) : null;
}

// 渲染器归窗口所有。列表回收只释放订阅，不销毁 WebView 和缓存。
export function MermaidProvider(props: { children?: JSX.Element }) {
  const current = signal<Renderer | null>(null);
  const pool = new MermaidPool(renderer => current.set(renderer));
  cleanup(() => pool.dispose());
  return (
    <MermaidContext.Provider value={pool}>
      {props.children}
      {() => {
        const renderer = current();
        return renderer ? <OffscreenRenderer renderer={renderer} /> : null;
      }}
    </MermaidContext.Provider>
  );
}

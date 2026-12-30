import { cleanup, mount, signal, Text, View, WebView, type WebViewRef } from "nsh";
import { Window } from "nsh/desktop";
import { Button, Input } from "nsh-longbridge";
import { registerModeA } from "../../ext/areal-nsh-native/modeA";

mount(() => {
  let revoke = () => {};
  let web: WebViewRef | null = null;
  const port = signal("");
  const scenario = signal("");
  const result = signal("");
  return <Window id="main" title="Navigation">
    <View style={{ flex: 1 }}>
      <Input testID="port" value={port()} onChange={e => port.set(e.value)} />
      {["trajectory", "off-route", "external", "redirect"].map(name =>
        <Button onPress={() => { result.set(""); scenario.set(name); }}>{name}</Button>)}
      <Button onPress={() => { revoke(); web?.reload(); }}>revoke</Button>
      <Text>{result()}</Text>
      {() => {
        const name = scenario();
        if (!name) return null;
        const policy = name === "redirect"
          ? { surface: "tasks" as const, boundPort: Number(port()), windowInstanceId: name }
          : {
              surface: "trajectory" as const,
              projectId: "proj_A-1",
              threadId: "thread_B-2",
              boundPort: Number(port()),
              ...(name === "trajectory"
                ? { windowRole: "main_slot" as const, windowInstanceId: "4debe522-951d-470d-8a70-4ef30e0db38e" }
                : { windowInstanceId: name }),
            };
        const guard = registerModeA(policy);
        cleanup(guard.revoke);
        revoke = guard.revoke;
        const url = name === "external" ? "https://example.invalid/" :
          name === "off-route" ? "http://127.0.0.1:" + port() + "/settings" :
          name === "redirect" ? "http://127.0.0.1:" + port() + "/tasks" :
          "http://127.0.0.1:" + port() + "/trajectory?projectId=proj_A-1&threadId=thread_B-2";
        return <WebView {...guard.props} src={url} ref={node => { web = node; }} style={{ flex: 1 }}
          onLoad={e => result.set(name + " loaded " + e.url)}
          onError={e => { if (e.code) result.set(name + " " + e.code); }} />;
      }}
    </View>
  </Window>;
});

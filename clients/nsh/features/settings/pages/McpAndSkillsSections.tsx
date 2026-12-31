import { statusText, tr } from "../../../shared/i18n";
import { MarkdownDocument } from "../../../shared/markdownRuntime";
import { Text, View, cleanup, colorScheme, signal } from "nsh";
import { TextView } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Code,
  FileText,
  Layers,
  Plug,
  Settings,
  Sparkles,
  Trash2,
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
  Card,
  CardContent,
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
} from "nsh-longbridge";
import type {
  LocalDesktopResourceResult,
  WorkbenchLocalMcpList,
  WorkbenchManagedPluginMcpResult,
  WorkbenchManagedPluginsResult,
  WorkbenchManagedSkillsResult,
} from "../../../../client-ts/generated/host-protocol";
import {
  SettingsGroup,
  SettingsNotice,
  SettingsSearchInput,
  SettingsSwitch,
} from "../../../components/settings-kit";
import {
  iconClassFor,
  markdownViewStyles,
} from "../../../ui-kit/design";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../../ui-kit/desktopTokens";
import {
  PluginController,
  SettingsReader,
  SkillsController,
  activeServiceGeneration,
  mcpConfig,
  mcpJson,
  mcpName,
  parseMcpJsonSnippet,
  mcpRows,
  skillRows,
  standaloneCapabilities,
  type McpForm,
  type NativeSettingsProjectItem,
  type SkillRow,
} from "../settingsController";
import { cardActions } from "./ExtensionCards";
import type { SharedSettingsPageContext } from "./GeneralAndAppearancePages";

type ResourceSkillList = Extract<LocalDesktopResourceResult, { data: unknown[] }>;

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** 计算非末页字节切片中剥离尾部不完整 UTF-8 多字节序列后的有效前缀长度（RFC 3629），避免首屏出现 U+FFFD。 */
function utf8CompletePrefixLength(bytes: Uint8Array): number {
  const len = bytes.length;
  if (len === 0) return 0;
  let back = 0;
  while (back < 3 && back < len && (bytes[len - 1 - back] & 0xc0) === 0x80) {
    back += 1;
  }
  if (back === len) return len;
  const leadIdx = len - 1 - back;
  const lead = bytes[leadIdx];
  let expected = 1;
  if ((lead & 0x80) === 0x00) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return len;
  return len - leadIdx < expected ? leadIdx : len;
}

function buildSkillMarkdownDoc(text: string) {
  const parser = new MarkdownDocument();
  return parser.update(text);
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusVariant(label: string): "success" | "warning" | "destructive" | "secondary" | "info" {
  const lower = label.toLowerCase();
  if (lower.includes("connected") && !lower.includes("dis") && !lower.includes("partial")) return "success";
  if (lower.includes("failed") || lower.includes("problem")) return "destructive";
  if (lower === "disconnected") return "warning";
  if (lower.includes("connecting")) return "info";
  if (lower.includes("sign in") || lower.includes("partial") || lower.includes("not applied") || lower.includes("refresh")) return "warning";
  return "secondary";
}

function McpEditorDialog(props: {
  open: () => boolean;
  initial: () => { name: string; server?: McpForm; isNew: boolean } | null;
  saving: () => boolean;
  onSave: (name: string, server: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}) {
  const mode = signal<"form" | "json">("form");
  const nameDraft = signal("");
  const transport = signal<"stdio" | "streamableHttp">("stdio");
  const commandDraft = signal("");
  const argsDraft = signal("");
  const cwdDraft = signal("");
  const envVarsDraft = signal("");
  const urlDraft = signal("");
  const bearerEnvDraft = signal("");
  const startupTimeoutDraft = signal("");
  const toolTimeoutDraft = signal("");
  const jsonDraft = signal("{}");
  const formError = signal("");
  let loadedKey = "";

  const buildFormObject = (): McpForm => {
    const base: McpForm =
      transport() === "stdio"
        ? {
            command: commandDraft().trim(),
            ...(argsDraft().trim()
              ? {
                  args: argsDraft()
                    .split(/\r?\n/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                }
              : { args: [] }),
            ...(cwdDraft().trim() ? { cwd: cwdDraft().trim() } : {}),
            ...(envVarsDraft().trim()
              ? {
                  env_vars: envVarsDraft()
                    .split(/[\r\n,]+/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                }
              : {}),
          }
        : {
            url: urlDraft().trim(),
            ...(bearerEnvDraft().trim()
              ? { bearer_token_env_var: bearerEnvDraft().trim() }
              : {}),
          };
    if (startupTimeoutDraft().trim()) {
      base.startup_timeout_ms = Number(startupTimeoutDraft().trim());
    }
    if (toolTimeoutDraft().trim()) {
      base.tool_timeout_sec = Number(toolTimeoutDraft().trim());
    }
    return base;
  };

  const applyFormFromObject = (server: McpForm) => {
    const isHttp = typeof server.url === "string" && server.url.length > 0;
    transport.set(isHttp ? "streamableHttp" : "stdio");
    commandDraft.set(typeof server.command === "string" ? server.command : "");
    argsDraft.set(Array.isArray(server.args) ? server.args.join("\n") : "");
    cwdDraft.set(typeof server.cwd === "string" ? server.cwd : "");
    envVarsDraft.set(
      Array.isArray(server.env_vars)
        ? server.env_vars
            .map((v) => (typeof v === "string" ? v : v.name))
            .join(", ")
        : "",
    );
    urlDraft.set(typeof server.url === "string" ? server.url : "");
    bearerEnvDraft.set(
      typeof server.bearer_token_env_var === "string" ? server.bearer_token_env_var : "",
    );
    startupTimeoutDraft.set(
      server.startup_timeout_ms != null ? String(server.startup_timeout_ms) : "",
    );
    toolTimeoutDraft.set(server.tool_timeout_sec != null ? String(server.tool_timeout_sec) : "");
  };

  const syncInitial = () => {
    const init = props.initial();
    if (!init) return;
    const key = `${init.isNew ? "new" : "edit"}:${init.name}`;
    if (key === loadedKey) return;
    loadedKey = key;
    const server: McpForm = init.server ?? { command: "", args: [] };
    let serialized: string;
    try {
      serialized = mcpJson(server);
    } catch {
      serialized = JSON.stringify(server, null, 2);
    }
    queueMicrotask(() => {
      mode.set("form");
      nameDraft.set(init.name);
      applyFormFromObject(server);
      jsonDraft.set(serialized);
      formError.set("");
    });
  };

  const readJson = () => {
    const { name, server } = parseMcpJsonSnippet(jsonDraft());
    const target = props.initial();
    if (name && !target?.isNew && name !== target?.name) {
      throw Error(tr("The snippet name must match the server being edited."));
    }
    if (name) nameDraft.set(name);
    return server;
  };
  const switchMode = (next: "form" | "json") => {
    if (next === mode()) return;
    formError.set("");
    if (next === "json") {
      try {
        const obj = buildFormObject();
        const blank = props.initial()?.isNew && !obj.command && !obj.url && !obj.args?.length &&
          !obj.cwd && !obj.env_vars && !obj.bearer_token_env_var && !startupTimeoutDraft() && !toolTimeoutDraft();
        jsonDraft.set(blank ? "" : mcpJson(obj));
        mode.set("json");
      } catch (error) {
        formError.set(statusText(errMsg(error)));
      }
      return;
    }
    try {
      if (jsonDraft().trim() || !props.initial()?.isNew) applyFormFromObject(readJson());
      mode.set("form");
    } catch (error) {
      formError.set(statusText(errMsg(error)));
    }
  };

  const handleSubmit = async () => {
    formError.set("");
    try {
      const validated = mode() === "json" ? readJson() : mcpConfig(buildFormObject());
      const name = nameDraft().trim();
      mcpName(name);
      await props.onSave(name, validated);
    } catch (error) {
      formError.set(statusText(errMsg(error)));
    }
  };

  return (
    <View>
      {() => {
        if (!props.open()) {
          loadedKey = "";
          return null;
        }
        syncInitial();
        const scheme = colorScheme();
        const palette = surfacePalette(scheme);
        const init = props.initial();

        return (
          <Dialog
            open={true}
            onOpenChange={(ev) => {
              if (!ev.open) {
                loadedKey = "";
                props.onClose();
              }
            }}
          >
            <DialogContent testID="settings.mcp.editorDialog">
              <DialogHeader>
                <DialogTitle>{init?.isNew ? tr("Add MCP Server") : tr("Edit MCP Server · {0}", init?.name)}</DialogTitle>
                <DialogDescription>
                  {tr("Configure a direct stdio or Streamable HTTP MCP server using Form or JSON mode.")}
                </DialogDescription>
              </DialogHeader>

              <ScrollArea style={{ maxHeight: 420 }}>
                <View style={{ gap: tokens.spacing.sm, paddingRight: 4 }}>
                  {formError() ? (
                    <SettingsNotice
                      testID="settings.mcp.editor.error"
                      tone="error"
                      compact
                      message={formError()}
                    />
                  ) : null}

                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: tokens.spacing.sm,
                    }}
                  >
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Server Name (1–32 chars)")}
                      </Text>
                      <Input
                        testID="settings.mcp.editor.name"
                        size="sm"
                        disabled={!init?.isNew || props.saving()}
                        placeholder={tr("e.g. github-tools")}
                        value={nameDraft()}
                        onChange={(e) => nameDraft.set(e.value)}
                      />
                    </View>
                    <View style={{ gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Editor Mode")}
                      </Text>
                      <ToggleGroup
                        testID="settings.mcp.editor.mode"
                        variant="outline"
                        size="xs"
                        value={[mode()]}
                        onChange={(e) => {
                          const v = e.value?.[0];
                          if (v === "form" || v === "json") switchMode(v);
                        }}
                      >
                        <ToggleGroupItem value="form" testID="settings.mcp.editor.mode.form">
                          {tr("Form")}
                        </ToggleGroupItem>
                        <ToggleGroupItem value="json" testID="settings.mcp.editor.mode.json">
                          JSON
                        </ToggleGroupItem>
                      </ToggleGroup>
                    </View>
                  </View>

                  {mode() === "json" ? (
                    <View style={{ gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Paste a server config or one mcpServers entry. Switch to Form to review it.")}
                      </Text>
                      <Textarea
                        testID="settings.mcp.editor.json"
                        value={jsonDraft()}
                        onChange={(e) => jsonDraft.set(e.value)}
                        style={{ minHeight: 220 }}
                      />
                    </View>
                  ) : (
                    <View style={{ gap: tokens.spacing.sm }}>
                      <View style={{ gap: 4 }}>
                        <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                          {tr("Transport")}
                        </Text>
                        <ToggleGroup
                          testID="settings.mcp.editor.transport"
                          variant="outline"
                          size="xs"
                          value={[transport()]}
                          onChange={(e) => {
                            const v = e.value?.[0];
                            if (v === "stdio" || v === "streamableHttp") transport.set(v);
                          }}
                        >
                          <ToggleGroupItem value="stdio" testID="settings.mcp.editor.transport.stdio">
                            {tr("Standard I/O (stdio)")}
                          </ToggleGroupItem>
                          <ToggleGroupItem
                            value="streamableHttp"
                            testID="settings.mcp.editor.transport.http"
                          >
                            {tr("Streamable HTTP")}
                          </ToggleGroupItem>
                        </ToggleGroup>
                      </View>

                      {transport() === "stdio" ? (
                        <View style={{ gap: tokens.spacing.xs }}>
                          <View style={{ gap: 4 }}>
                            <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                              {tr("Command")}
                            </Text>
                            <Input
                              testID="settings.mcp.editor.command"
                              size="sm"
                              placeholder={tr("npx or /usr/local/bin/mcp-server")}
                              value={commandDraft()}
                              onChange={(e) => commandDraft.set(e.value)}
                            />
                          </View>
                          <View style={{ gap: 4 }}>
                            <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                              {tr("Arguments (one per line)")}
                            </Text>
                            <Textarea
                              testID="settings.mcp.editor.args"
                              placeholder={"-y\n@modelcontextprotocol/server-github"}
                              value={argsDraft()}
                              onChange={(e) => argsDraft.set(e.value)}
                              style={{ minHeight: 70 }}
                            />
                          </View>
                          <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
                            <View style={{ flex: 1, gap: 4 }}>
                              <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                                {tr("Working Directory (optional)")}
                              </Text>
                              <Input
                                testID="settings.mcp.editor.cwd"
                                size="sm"
                                placeholder="/path/to/dir"
                                value={cwdDraft()}
                                onChange={(e) => cwdDraft.set(e.value)}
                              />
                            </View>
                            <View style={{ flex: 1, gap: 4 }}>
                              <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                                {tr("Pass-through Env Vars")}
                              </Text>
                              <Input
                                testID="settings.mcp.editor.envVars"
                                size="sm"
                                placeholder="GITHUB_TOKEN, NODE_ENV"
                                value={envVarsDraft()}
                                onChange={(e) => envVarsDraft.set(e.value)}
                              />
                            </View>
                          </View>
                        </View>
                      ) : (
                        <View style={{ gap: tokens.spacing.xs }}>
                          <View style={{ gap: 4 }}>
                            <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                              {tr("Endpoint URL (HTTPS / HTTP)")}
                            </Text>
                            <Input
                              testID="settings.mcp.editor.url"
                              size="sm"
                              placeholder="https://mcp.example.com/v1"
                              value={urlDraft()}
                              onChange={(e) => urlDraft.set(e.value)}
                            />
                          </View>
                          <View style={{ gap: 4 }}>
                            <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                              {tr("Bearer Token Environment Variable (optional; never paste raw tokens)")}
                            </Text>
                            <Input
                              testID="settings.mcp.editor.bearerEnv"
                              size="sm"
                              placeholder="MCP_API_TOKEN"
                              value={bearerEnvDraft()}
                              onChange={(e) => bearerEnvDraft.set(e.value)}
                            />
                          </View>
                        </View>
                      )}

                      <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
                        <View style={{ flex: 1, gap: 4 }}>
                          <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                            {tr("Startup Timeout (ms)")}
                          </Text>
                          <Input
                            testID="settings.mcp.editor.startupTimeout"
                            size="sm"
                            placeholder="10000"
                            value={startupTimeoutDraft()}
                            onChange={(e) => startupTimeoutDraft.set(e.value)}
                          />
                        </View>
                        <View style={{ flex: 1, gap: 4 }}>
                          <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                            {tr("Tool Timeout (sec)")}
                          </Text>
                          <Input
                            testID="settings.mcp.editor.toolTimeout"
                            size="sm"
                            placeholder="60"
                            value={toolTimeoutDraft()}
                            onChange={(e) => toolTimeoutDraft.set(e.value)}
                          />
                        </View>
                      </View>
                    </View>
                  )}
                </View>
              </ScrollArea>

              <DialogFooter>
                <Button
                  variant="ghost"
                  size="sm"
                  testID="settings.mcp.editor.cancel"
                  onPress={() => {
                    loadedKey = "";
                    props.onClose();
                  }}
                >
                  {tr("Cancel")}
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  testID="settings.mcp.editor.save"
                  disabled={props.saving()}
                  onPress={() => void handleSubmit()}
                >
                  {props.saving() ? tr("Saving…") : tr("Save Server")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      }}
    </View>
  );
}

export function McpServersSection(props: {
  ctx: SharedSettingsPageContext;
  controller: () => PluginController;
  data: () => {
    direct: WorkbenchLocalMcpList | null;
    catalog: WorkbenchManagedPluginsResult | null;
    connections: WorkbenchManagedPluginMcpResult | null;
  };
  canWrite: () => boolean;
  onOpenPlugin: (pluginId: string) => void;
  onChanged: () => Promise<void>;
  initialEditorOpen?: boolean;
}) {
  const l = (en: string, zh: string) => (props.ctx.locale() === "zh-CN" ? zh : en);
  const query = signal("");
  const editorTarget = signal<{ name: string; server?: McpForm; isNew: boolean } | null>(
    props.initialEditorOpen
      ? {
          name: "github-tools",
          server: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env_vars: ["GITHUB_TOKEN"],
            startup_timeout_ms: 15000,
            tool_timeout_sec: 60,
          },
          isNew: false,
        }
      : null,
  );
  const deleteTarget = signal<string | null>(null);
  const connect = async (id: string, expectedDigest: string) => {
    const owner = props.controller();
    if (!props.canWrite() || owner.pending || saving()) return;
    saving.set(true);
    errorText.set("");
    noticeText.set("");
    try {
      await owner.manage({ operation: "pluginConnection", id, expectedDigest, connect: true });
      if (owner === props.controller()) await props.onChanged();
    } catch (error) {
      if (owner === props.controller()) errorText.set(statusText(errMsg(error)));
    } finally {
      saving.set(false);
    }
  };
  let stagedDeleteMcp: string | null = null;
  const saving = signal(false);
  const errorText = signal("");
  const noticeText = signal("");

  const reloadDirect = async (owner: PluginController) => {
    if (owner !== props.controller()) return null;
    await props.onChanged();
    return owner === props.controller() ? props.data().direct : null;
  };

  const handleSave = async (name: string, server: Record<string, unknown>) => {
    const direct = props.data().direct;
    const ctrl = props.controller();
    const editor = editorTarget();
    if (!direct || ctrl.pending) throw Error(tr("MCP catalog unavailable or write pending"));
    saving.set(true);
    errorText.set("");
    noticeText.set("");
    try {
      await ctrl.changeMcp({ operation: "mcpSave", name, server }, direct.revision, () => reloadDirect(ctrl));
      if (ctrl !== props.controller() || editorTarget() !== editor) return;
      query.set("");
      editorTarget.set(null);
      noticeText.set(tr("MCP server \"{0}\" saved.", name));
    } catch (error) {
      if (ctrl === props.controller() && editorTarget() === editor) throw error;
    } finally {
      if (ctrl !== props.controller() && editorTarget() === editor) editorTarget.set(null);
      saving.set(false);
    }
  };

  const handleDelete = async (name: string) => {
    const direct = props.data().direct;
    const ctrl = props.controller();
    if (!direct || ctrl.pending) return;
    saving.set(true);
    errorText.set("");
    noticeText.set("");
    try {
      await ctrl.changeMcp({ operation: "mcpRemove", name }, direct.revision, () => reloadDirect(ctrl));
      if (ctrl !== props.controller()) return;
      deleteTarget.set(null);
      noticeText.set(tr("MCP server \"{0}\" removed.", name));
    } catch (error) {
      if (ctrl !== props.controller()) return;
      errorText.set(errMsg(error));
    } finally {
      saving.set(false);
    }
  };

  return (
    <View testID="settings.plugins.section.mcp" style={{ gap: tokens.spacing.md }}>
      {() => (
        <View style={{ gap: tokens.spacing.sm }}>
          {errorText() ? (
            <SettingsNotice testID="settings.mcp.error" tone="error" message={errorText()} />
          ) : null}
          {noticeText() ? (
            <Text testID="settings.mcp.notice" style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).successText }}>{noticeText()}</Text>
          ) : null}
        </View>
      )}

      <View style={{ gap: tokens.spacing.md }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: tokens.spacing.sm }}>
          <Text style={{ fontSize: tokens.typography.body, fontWeight: "600", color: surfacePalette(colorScheme()).text }}>
            {`MCP  ${props.data().direct ? mcpRows(props.data().direct!, props.data().catalog ?? { revision: 0, data: [], marketplaces: [], errors: [] }, props.data().connections ?? { data: [] }, query()).length : 0}`}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.sm }}>
            <View style={{ width: 220 }}>
              <SettingsSearchInput testID="settings.mcp.search" size="sm" placeholder={l("Search MCP servers…", "搜索 MCP 服务…")} value={query()} onChange={(e) => query.set(e.value)} />
            </View>
            <Button variant="default" size="xs" testID="settings.mcp.addServer"
              disabled={!props.canWrite() || Boolean(props.controller().pending) || !props.data().direct}
              onPress={() => editorTarget.set({ name: "", isNew: true })}>
              {l("Add MCP", "添加 MCP")}
            </Button>
          </View>
        </View>

          {() => {
            const scheme = colorScheme();
            const palette = surfacePalette(scheme);
            const { direct, catalog, connections: live } = props.data();
            const locked = Boolean(props.controller().pending);
            const rows = direct
              ? mcpRows(
                  direct,
                  catalog ?? { revision: 0, data: [], marketplaces: [], errors: [] },
                  live ?? { data: [] },
                  query(),
                )
              : [];

            if (rows.length === 0) {
              return (
                <Text
                  style={{
                    fontSize: tokens.typography.meta,
                    color: palette.muted,
                    padding: tokens.spacing.sm,
                  }}
                >
                  {query().trim() ? tr("No matches for \"{0}{1}\"", query().trim(), "") : tr("No MCP servers configured.")}
                </Text>
              );
            }

            const copy = props.ctx.copy().plugins;
            const title = (r: typeof rows[number]) => r.direct ? r.name : r.name.replace(/^p[a-f0-9]{16}_/, "");
            const meta = { fontSize: tokens.typography.meta, color: palette.muted };
            return (
              <View testID="settings.mcp.list" style={{ gap: tokens.spacing.sm }}>
                {rows.map((r) => {
                  const directEntry = r.direct ? direct?.data.find(d => d.id === r.owner) : undefined;
                  const target = [r.transport, r.endpoint].filter(Boolean).join(" · ");
                  const showConnect = Boolean(r.digest && ["Connection failed", "Sign in required", "Startup problem", "Tool discovery failed"].includes(r.status));
                  return (
                    <View testID={`settings.mcp.item.${r.owner}`}
                      style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: tokens.spacing.md,
                        paddingVertical: tokens.spacing.md, paddingHorizontal: tokens.spacing.md, borderRadius: tokens.radius.md, backgroundColor: palette.surface }}>
                      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: tokens.spacing.md }}>
                        <View style={{ width: 32, height: 32, borderRadius: tokens.radius.sm, backgroundColor: palette.bg, alignItems: "center", justifyContent: "center" }}>
                          <Icon icon={Plug} size={16} class={iconClassFor(scheme, "default")} />
                        </View>
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text, numberOfLines: 1 }}>{title(r)}</Text>
                          <Text style={meta}>{r.direct ? l("Added directly", "直接添加") : r.source}</Text>
                          <Text style={{ ...meta, numberOfLines: 1, textOverflow: "ellipsis" }}>{target}</Text>
                          {r.diagnostics.length ? <Text style={meta}>{r.diagnostics.map(statusText).join(" · ")}</Text> : null}
                          {r.allowed != null ? <Text style={meta}>{`${copy.allowed} · ${r.allowed}`}</Text> : null}
                        </View>
                      </View>
                      <View style={cardActions}>
                        <Badge variant={statusVariant(r.status)}>{statusText(r.status)}</Badge>
                        {showConnect ? (
                          <Button size="xs" variant="outline" testID={`settings.mcp.connect.${r.name}`}
                            disabled={!props.canWrite() || locked || saving() || !props.ctx.host.settingsDesktop}
                            onPress={() => void connect(r.owner, r.digest!)}>
                            {r.direct ? tr("Connect") : l("Connect plugin", "连接插件")}
                          </Button>
                        ) : null}
                        {r.direct ? (
                          <View style={cardActions}>
                            <Button size="xs" variant="ghost" iconOnly testID={`settings.mcp.edit.${r.name}`}
                              accessibilityLabel={tr("Edit")} disabled={!props.canWrite() || locked || saving()}
                              onPress={() => { try { editorTarget.set({ name: r.name, server: mcpConfig(directEntry?.server), isNew: false }); } catch (error) { errorText.set(statusText(errMsg(error))); } }}>
                              <Icon icon={Settings} size={14} class={iconClassFor(scheme, "muted")} />
                            </Button>
                            <Button size="xs" variant="ghost" iconOnly testID={`settings.mcp.delete.${r.name}`}
                              accessibilityLabel={tr("Remove")} disabled={!props.canWrite() || locked || saving()}
                              onPress={() => { stagedDeleteMcp = r.name; deleteTarget.set(r.name); }}>
                              <Icon icon={Trash2} size={14} class={iconClassFor(scheme, "muted")} />
                            </Button>
                          </View>
                        ) : null}
                        {!r.direct ? <Button variant="outline" size="xs" testID={`settings.mcp.openPlugin.${r.owner}`} onPress={() => props.onOpenPlugin(r.owner)}>
                          {l("Manage plugin", "管理插件")}
                        </Button> : null}
                      </View>
                    </View>
                  );
                })}
              </View>
            );
          }}
        </View>

      <McpEditorDialog
        open={() => editorTarget() !== null}
        initial={editorTarget}
        saving={saving}
        onSave={handleSave}
        onClose={() => editorTarget.set(null)}
      />

      <AlertDialog
        open={deleteTarget() !== null}
        onOpenChange={(ev) => {
          if (!ev.open) deleteTarget.set(null);
        }}
      >
        <AlertDialogContent testID="settings.mcp.deleteDialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("Remove MCP Server?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("Remove direct MCP server \"{0}\" from Host configuration?", deleteTarget() ?? "")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onPress={() => deleteTarget.set(null)}>{tr("Cancel")}</AlertDialogCancel>
            <AlertDialogAction
              testID="settings.mcp.deleteConfirm"
              onPress={() => {
                const target = deleteTarget() ?? stagedDeleteMcp;
                stagedDeleteMcp = null;
                deleteTarget.set(null);
                if (target) void handleDelete(target);
              }}
            >
              {tr("Remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </View>
  );
}

function CreateSkillDialog(props: {
  open: () => boolean;
  hasProject: () => boolean;
  saving: () => boolean;
  onCreate: (
    scope: "user" | "project",
    draft: { id: string; name?: string; description?: string; content: string },
  ) => Promise<void>;
  onClose: () => void;
}) {
  const scope = signal<"user" | "project">("user");
  const idDraft = signal("");
  const nameDraft = signal("");
  const descDraft = signal("");
  const contentDraft = signal("# Skill Instructions\n\nDescribe when and how to apply this skill.");
  const formError = signal("");

  const handleSave = async () => {
    formError.set("");
    try {
      await props.onCreate(scope(), {
        id: idDraft().trim(),
        ...(nameDraft().trim() ? { name: nameDraft().trim() } : {}),
        ...(descDraft().trim() ? { description: descDraft().trim() } : {}),
        content: contentDraft(),
      });
      idDraft.set("");
      nameDraft.set("");
      descDraft.set("");
      contentDraft.set("# Skill Instructions\n\nDescribe when and how to apply this skill.");
    } catch (error) {
      formError.set(errMsg(error));
    }
  };

  return (
    <View>
      {() => {
        if (!props.open()) return null;
        const palette = surfacePalette(colorScheme());
        return (
          <Dialog
            open={true}
            onOpenChange={(ev) => {
              if (!ev.open) props.onClose();
            }}
          >
            <DialogContent testID="settings.skills.createDialog">
              <DialogHeader>
                <DialogTitle>{tr("Create New Skill")}</DialogTitle>
                <DialogDescription>
                  {tr("Create a user or project skill up to 128 KiB. You can enable or disable it later.")}
                </DialogDescription>
              </DialogHeader>

              <ScrollArea style={{ maxHeight: 400 }}>
                <View style={{ gap: tokens.spacing.sm, paddingRight: 4 }}>
                  {formError() ? (
                    <SettingsNotice
                      testID="settings.skills.create.error"
                      tone="error"
                      compact
                      message={formError()}
                    />
                  ) : null}

                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                      {tr("Scope")}
                    </Text>
                    <ToggleGroup
                      testID="settings.skills.create.scope"
                      variant="outline"
                      size="xs"
                      value={[scope()]}
                      onChange={(e) => {
                        const v = e.value?.[0];
                        if (v === "user" || (v === "project" && props.hasProject())) {
                          scope.set(v);
                        }
                      }}
                    >
                      <ToggleGroupItem value="user" testID="settings.skills.create.scope.user">
                        {tr("User Scope")}
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="project"
                        disabled={!props.hasProject()}
                        testID="settings.skills.create.scope.project"
                      >
                        {tr("Project Scope")}
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </View>

                  <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Skill ID")}
                      </Text>
                      <Input
                        testID="settings.skills.create.id"
                        size="sm"
                        placeholder={tr("e.g. release-checklist")}
                        value={idDraft()}
                        onChange={(e) => idDraft.set(e.value)}
                      />
                    </View>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                        {tr("Display Name")}
                      </Text>
                      <Input
                        testID="settings.skills.create.name"
                        size="sm"
                        placeholder={tr("Release Checklist")}
                        value={nameDraft()}
                        onChange={(e) => nameDraft.set(e.value)}
                      />
                    </View>
                  </View>

                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                      {tr("Description")}
                    </Text>
                    <Input
                      testID="settings.skills.create.description"
                      size="sm"
                      placeholder={tr("Short summary shown in skill picker")}
                      value={descDraft()}
                      onChange={(e) => descDraft.set(e.value)}
                    />
                  </View>

                  <View style={{ gap: 4 }}>
                    <Text style={{ fontSize: tokens.typography.micro, fontWeight: "600", color: palette.muted }}>
                      {tr("SKILL.md Body")}
                    </Text>
                    <Textarea
                      testID="settings.skills.create.content"
                      value={contentDraft()}
                      onChange={(e) => contentDraft.set(e.value)}
                      style={{ minHeight: 160 }}
                    />
                  </View>
                </View>
              </ScrollArea>

              <DialogFooter>
                <Button variant="ghost" size="sm" onPress={props.onClose}>
                  {tr("Cancel")}
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  testID="settings.skills.create.submit"
                  disabled={props.saving() || !idDraft().trim() || !contentDraft().trim()}
                  onPress={() => void handleSave()}
                >
                  {props.saving() ? tr("Creating…") : tr("Create Skill")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      }}
    </View>
  );
}

export function SkillsSection(props: {
  ctx: SharedSettingsPageContext;
  controller: () => SkillsController;
  selectedProject: () => NativeSettingsProjectItem | undefined;
  activeThreadId: () => string | undefined;
  pluginCatalog: () => WorkbenchManagedPluginsResult | null;
  canWrite: () => boolean;
  initialSkillId?: string;
  onOpenPlugin: (id: string) => void;
  registerRefresh: (reload: () => void) => () => void;
  onResetManaged?: () => void;
}) {
  const userReader = new SettingsReader<ResourceSkillList>();
  const projectReader = new SettingsReader<ResourceSkillList>();
  const taskReader = new SettingsReader<WorkbenchManagedSkillsResult>();
  const bodyReader = new SettingsReader<{
    text: string;
    bytes: Uint8Array;
    eof: boolean;
    nextOffset: number;
    resource?: string;
  }>();

  const tick = signal(0);
  const bump = () => {
    if (!disposed) tick.set(tick() + 1);
  };
  const l = (en: string, zh: string) => (props.ctx.locale() === "zh-CN" ? zh : en);
  const query = signal("");
  const selectedSkill = signal<SkillRow | null>(null);
  const detailViewMode = signal<"preview" | "source">("preview");
  const resourcePathDraft = signal("");
  const createOpen = signal(false);
  const busyScopeEpoch = signal<number | null>(null);
  const isBusy = () => busyScopeEpoch() === scopeEpoch;
  const errorText = signal("");
  const noticeText = signal("");
  const warningText = signal("");

  const readScope = () => {
    const ctrl = props.controller();
    const project = props.selectedProject();
    const liveGen = activeServiceGeneration(project);
    const threadId = props.activeThreadId();
    const sourceId = ctrl.target.sourceId;
    const canonicalProjectId = project?.alias?.projectId ?? project?.projectId ?? "";
    return {
      ctrl,
      project,
      liveGen,
      threadId,
      sourceId,
      canonicalProjectId,
      key: `${sourceId}::${canonicalProjectId}::${liveGen ?? ""}::${threadId ?? ""}`,
    };
  };

  let disposed = false;
  let scopeEpoch = 0;
  let detailEpoch = 0;
  let activeScope = readScope();
  let loadEpoch = 0;

  const invalidateAllReaders = () => {
    userReader.invalidate();
    projectReader.invalidate();
    taskReader.invalidate();
    bodyReader.invalidate();
  };

  cleanup(() => {
    disposed = true;
    scopeEpoch += 1;
    detailEpoch += 1;
    invalidateAllReaders();
  });

  const syncScopeIfChanged = (): boolean => {
    const next = readScope();
    if (next.key === activeScope.key && next.ctrl === activeScope.ctrl) return false;
    activeScope = next;
    scopeEpoch += 1;
    detailEpoch += 1;
    busyScopeEpoch.set(null);
    invalidateAllReaders();
    selectedSkill.set(null);
    resourcePathDraft.set("");
    createOpen.set(false);
    errorText.set("");
    noticeText.set("");
    warningText.set("");
    queueMicrotask(() => {
      if (!disposed) void loadScopes();
    });
    return true;
  };

  const resolveManagedContext = async (
    snap = readScope(),
  ): Promise<
    { threadId: string } | { agentProfile: { id: string; revision: string } } | null
  > => {
    const project = snap.project;
    if (!project || !snap.liveGen) return null;
    if (snap.threadId) return { threadId: snap.threadId };
    if (!props.ctx.host.composerModels) return null;
    const cat = await props.ctx.host.composerModels(project.projectId, snap.liveGen);
    const profiles = (cat as { profiles?: Array<{ id?: string; revision?: string }> }).profiles ?? [];
    const chosen = profiles.find((p) => p.id === "areal-standard") ?? profiles[0];
    if (chosen?.id && chosen.revision) {
      return { agentProfile: { id: chosen.id, revision: chosen.revision } };
    }
    return null;
  };

  const loadScopes = async () => {
    if (disposed || syncScopeIfChanged()) return;
    const snap = readScope();
    const request = ++loadEpoch;
    const epoch = scopeEpoch;
    errorText.set("");
    const tasks: Array<Promise<unknown>> = [];
    if (props.ctx.host.settingsDesktop) {
      tasks.push(userReader.load(() => snap.ctrl.list("user")));
      if (snap.canonicalProjectId) {
        tasks.push(projectReader.load(() => snap.ctrl.list("project")));
      } else {
        projectReader.invalidate();
      }
    }
    if (!snap.liveGen) {
      taskReader.invalidate();
      props.onResetManaged?.();
    } else if (snap.threadId) {
      tasks.push(taskReader.load(() => snap.ctrl.managed({ threadId: snap.threadId! })));
    } else if (snap.project) {
      // 无活动会话或零线程项目仅在 Core 就绪时通过模型目录 profiles 的 agentProfile 读取受管技能，避免传入未水合的旧 threadId 触发 RESOURCE_UNAVAILABLE。
      tasks.push(
        taskReader.load(async () => {
          const ctx = await resolveManagedContext(snap);
          const current = readScope();
          if (
            disposed ||
            request !== loadEpoch ||
            epoch !== scopeEpoch ||
            current.ctrl !== snap.ctrl ||
            current.key !== snap.key ||
            current.project?.projectId !== snap.project?.projectId ||
            !current.liveGen ||
            current.liveGen !== snap.liveGen
          ) {
            return { data: [], loaded: null };
          }
          if (!ctx) {
            props.onResetManaged?.();
            return { data: [], loaded: null };
          }
          return snap.ctrl.managed(ctx);
        }),
      );
    } else {
      taskReader.invalidate();
      props.onResetManaged?.();
    }
    await Promise.allSettled(tasks);
    if (disposed || request !== loadEpoch || epoch !== scopeEpoch || syncScopeIfChanged()) return;
    bump();

    if (props.initialSkillId && !selectedSkill()) {
      const merged = allMergedRows();
      const match = merged.find((r) => r.id === props.initialSkillId);
      if (match) void openSkillDetail(match);
    }
  };

  const allMergedRows = (): SkillRow[] => {
    void tick();
    syncScopeIfChanged();
    const snap = readScope();
    return skillRows(
      {
        user: userReader.state.kind === "ready" ? userReader.state.value : undefined,
        project: projectReader.state.kind === "ready" ? projectReader.state.value : undefined,
        plugins: props.pluginCatalog() ?? undefined,
        task: taskReader.state.kind === "ready" ? taskReader.state.value : undefined,
        projectId: snap.canonicalProjectId || undefined,
      },
      query(),
    );
  };

  const openSkillDetail = async (row: SkillRow, resource?: string, appendOffset = 0) => {
    if (disposed) return;
    const snap = readScope();
    const epoch = scopeEpoch;
    const prevSelected = selectedSkill();
    if (!appendOffset || prevSelected?.id !== row.id || prevSelected?.scope !== row.scope) {
      detailEpoch += 1;
    }
    selectedSkill.set(row);
    if (!appendOffset) {
      detailViewMode.set("preview");
      resourcePathDraft.set(resource ?? "");
    }
    const prevBytes =
      appendOffset > 0 && bodyReader.state.kind === "ready"
        ? bodyReader.state.value.bytes
        : new Uint8Array(0);

    await bodyReader.load(async () => {
      if ((row.scope === "user" || row.scope === "project") && !resource) {
        const content = await snap.ctrl.body(row.scope, row.id);
        const bytes = new TextEncoder().encode(content);
        return { text: content, bytes, eof: true, nextOffset: bytes.length };
      }
      const readerCtx = await resolveManagedContext(snap);
      if (!readerCtx) {
        throw Error(tr("No active thread or agent profile available to read managed skill content."));
      }
      if (!row.revision) throw Error(tr("Skill revision unavailable."));
      const { page, bytes } = await snap.ctrl.page(
        readerCtx,
        { id: row.id, revision: row.revision },
        resource || undefined,
        appendOffset,
        8192,
      );
      const merged = appendOffset > 0 ? concatBytes(prevBytes, bytes) : bytes;
      // 非末页剥离尾部不完整 UTF-8 序列仅用于展示，完整字节保留在 bytes 中供续页无损拼接；末页全量解码。
      const decodeSlice = page.eof
        ? merged
        : merged.subarray(0, utf8CompletePrefixLength(merged));
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(decodeSlice);
      return {
        text: decoded,
        bytes: merged,
        eof: page.eof,
        nextOffset: page.nextOffset,
        resource: resource || undefined,
      };
    });
    if (!disposed && epoch === scopeEpoch && readScope().key === snap.key) bump();
  };

  const handleToggle = async (row: SkillRow, enabled: boolean) => {
    if (disposed) return;
    if (row.scope !== "user" && row.scope !== "project") return;
    const snap = readScope();
    const epoch = scopeEpoch;
    if (
      row.scope === "project" &&
      (!snap.canonicalProjectId ||
        snap.ctrl.target.projectId !== snap.canonicalProjectId ||
        (row.projectId && row.projectId !== snap.canonicalProjectId))
    ) {
      errorText.set(tr("Project scope changed. Reload skills before toggling."));
      return;
    }
    const listState = row.scope === "user" ? userReader.state : projectReader.state;
    if (listState.kind !== "ready") return;
    busyScopeEpoch.set(epoch);
    errorText.set("");
    warningText.set("");
    try {
      const res = await snap.ctrl.toggle(row.scope, listState.value.revision, row.id, enabled);
      if (disposed || epoch !== scopeEpoch || readScope().key !== snap.key) return;
      if (res.warning) warningText.set(res.warning);
      noticeText.set(enabled ? tr("Skill “{0}” enabled.", row.name) : tr("Skill “{0}” disabled.", row.name));
      await loadScopes();
    } catch (error) {
      if (!disposed && epoch === scopeEpoch) errorText.set(errMsg(error));
    } finally {
      if (!disposed && busyScopeEpoch() === epoch) busyScopeEpoch.set(null);
    }
  };

  const handleCreate = async (
    scope: "user" | "project",
    draft: { id: string; name?: string; description?: string; content: string },
  ) => {
    if (disposed) return;
    const snap = readScope();
    const epoch = scopeEpoch;
    if (
      scope === "project" &&
      (!snap.canonicalProjectId || snap.ctrl.target.projectId !== snap.canonicalProjectId)
    ) {
      throw Error(tr("Project scope changed before saving. Reopen the dialog and try again."));
    }
    const listState = scope === "user" ? userReader.state : projectReader.state;
    if (
      listState.kind === "ready" &&
      listState.value.data.some((item) => item.scope === scope && item.id === draft.id)
    ) {
      throw Error(tr("Skill \"{0}\" already exists in {1} scope.", draft.id, scope));
    }
    const expectedRev = listState.kind === "ready" ? listState.value.revision : 0;
    busyScopeEpoch.set(epoch);
    errorText.set("");
    warningText.set("");
    try {
      const res = await snap.ctrl.save(scope, expectedRev, draft);
      if (disposed || epoch !== scopeEpoch || readScope().key !== snap.key) return;
      if (res.warning) warningText.set(res.warning);
      createOpen.set(false);
      noticeText.set(tr("Skill “{0}” created.", draft.name || draft.id));
      await loadScopes();
    } finally {
      if (!disposed && busyScopeEpoch() === epoch) busyScopeEpoch.set(null);
    }
  };

  const handleTryInNewConversation = async (row: SkillRow) => {
    if (disposed) return;
    const snap = readScope();
    const epoch = scopeEpoch;
    const dEpoch = detailEpoch;
    const frozenProjectId = snap.project?.projectId;
    const frozenSourceId = snap.sourceId;
    errorText.set("");
    try {
      const bound = await snap.ctrl.binding(
        row,
        row.scope === "plugin" ? `Plugin (${row.pluginId})` : `${row.scope} skill`,
        tr("Use the {0} skill to help with my next task.", row.name),
      );
      if (
        disposed ||
        epoch !== scopeEpoch ||
        dEpoch !== detailEpoch ||
        readScope().key !== snap.key
      ) {
        return;
      }
      if (props.ctx.onTrySkillInDraft) {
        props.ctx.onTrySkillInDraft({
          text: bound.text,
          skill: bound.skill,
          standalone: bound.standalone,
          targetProjectId: frozenProjectId,
          sourceId: frozenSourceId,
        });
      } else {
        noticeText.set(tr("Draft prompt ready: {0}", bound.text));
      }
    } catch (error) {
      if (!disposed && epoch === scopeEpoch && dEpoch === detailEpoch) {
        errorText.set(errMsg(error));
      }
    }
  };

  cleanup(props.registerRefresh(loadScopes));
  queueMicrotask(() => {
    void loadScopes();
  });

  return (
    <View testID="settings.plugins.section.skills" style={{ gap: tokens.spacing.md }}>
      {() => (
        <View style={{ gap: tokens.spacing.sm }}>
          {errorText() ? (
            <SettingsNotice testID="settings.skills.error" tone="error" message={errorText()} />
          ) : null}
          {warningText() ? (
            <SettingsNotice
              testID="settings.skills.warning"
              tone="warning"
              compact
              message={warningText()}
            />
          ) : null}
          {noticeText() ? (
            <Text testID="settings.skills.notice" style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).successText }}>{noticeText()}</Text>
          ) : null}
        </View>
      )}

      <View style={{ gap: tokens.spacing.md }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: tokens.spacing.sm }}>
          <Text style={{ fontSize: tokens.typography.body, fontWeight: "600", color: surfacePalette(colorScheme()).text }}>
            {`${props.ctx.copy().plugins.installed}  ${allMergedRows().length}`}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.sm }}>
            <View style={{ width: 220 }}>
              <SettingsSearchInput testID="settings.skills.search" size="sm" placeholder={l("Search skills…", "搜索技能…")} value={query()} onChange={(e) => query.set(e.value)} />
            </View>
            <Button variant="default" size="xs" testID="settings.skills.create"
              disabled={!props.canWrite() || !props.ctx.host.settingsDesktop || Boolean(props.controller().pending) || !standaloneCapabilities.create}
              onPress={() => createOpen.set(true)}>
              {l("Create skill", "新建技能")}
            </Button>
          </View>
        </View>

        {() => {
          const scheme = colorScheme();
          const palette = surfacePalette(scheme);
          const rows = allMergedRows();
          const locked = Boolean(props.controller().pending);
          const writable = props.canWrite() && Boolean(props.ctx.host.settingsDesktop);
          if (rows.length === 0) {
            return <Text style={{ fontSize: tokens.typography.meta, color: palette.muted, paddingVertical: tokens.spacing.sm }}>{tr("No skills found in this scope.")}</Text>;
          }
          return (
            <View style={{ gap: tokens.spacing.sm }}>
              {rows.map((row) => {
                const isStandalone = row.scope === "user" || row.scope === "project";
                const scopeCaption = row.scope === "plugin" ? `${tr("Plugin")} · ${row.pluginId?.split("@")[0] || row.id}`
                  : row.scope === "user" ? tr("User") : row.scope === "project" ? tr("Project") : tr("Task");
                return (
                  <View testID={`settings.skills.item.${row.scope}.${row.id}`}
                    style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: tokens.spacing.md,
                      padding: tokens.spacing.md, borderRadius: tokens.radius.md, backgroundColor: palette.surface }}>
                    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: tokens.spacing.md }}>
                      <View class="w-7 h-7 rounded-(--radius-sm) bg-background items-center justify-center">
                        <Icon icon={Layers} size={15} class={iconClassFor(scheme, "default")} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                          <Text style={{ fontSize: tokens.typography.meta, fontWeight: "600", color: palette.text }}>{row.name?.trim() || row.id}</Text>
                          {row.overridden ? <Badge variant="warning" testID={`settings.skills.overridden.${row.id}`}>{tr("Overridden by project")}</Badge> : null}
                          {row.error ? <Badge variant="destructive">{tr("Invalid path")}</Badge> : null}
                        </View>
                        <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>{scopeCaption}</Text>
                        <Text style={{ fontSize: tokens.typography.meta, color: palette.muted, numberOfLines: 1, textOverflow: "ellipsis" }}>
                          {row.error ? tr("Warning: {0}", row.error) : row.description?.trim() || tr("No description")}
                        </Text>
                      </View>
                    </View>
                    <View style={cardActions}>
                      {isStandalone ? (
                        <SettingsSwitch accessibilityLabel={row.name?.trim() || row.id} testID={`settings.skills.toggle.${row.scope}.${row.id}`}
                          size="sm" checked={row.enabled} disabled={!writable || locked || isBusy() || Boolean(row.error) || !standaloneCapabilities.toggle}
                          onChange={(e) => void handleToggle(row, e.checked)} />
                      ) : null}
                      <Button variant="ghost" size="xs" testID={`settings.skills.view.${row.scope}.${row.id}`} onPress={() => void openSkillDetail(row)}>
                        {tr("Details")}
                      </Button>
                      {row.scope === "plugin" && row.pluginId ? (
                        <Button variant="outline" size="xs" testID={`settings.skills.manage.${row.pluginId}.${row.id}`}
                          onPress={() => props.onOpenPlugin(row.pluginId!)}>
                          {l("Manage plugin", "管理插件")}
                        </Button>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>
          );
        }}
      </View>

      {/* Skill 详情抽屉 */}
      <Sheet
        open={selectedSkill() !== null}
        onOpenChange={(ev) => {
          if (!ev.open) {
            detailEpoch += 1;
            bodyReader.invalidate();
            selectedSkill.set(null);
          }
        }}
      >
        <SheetContent testID="settings.skills.detailSheet">
          {() => {
            void tick();
            const scheme = colorScheme();
            const palette = surfacePalette(scheme);
            const row = selectedSkill();
            if (!row) return null;
            const bState = bodyReader.state;
            const isStandalone = row.scope === "user" || row.scope === "project";
            return (
              <View style={{ flex: 1, gap: tokens.spacing.sm, padding: tokens.spacing.sm }}>
                <SheetHeader>
                  <SheetTitle>{row.name || row.id}</SheetTitle>
                  <SheetDescription>
                    {`${row.scope.toUpperCase()} · ${row.id}${row.revision ? tr(" · rev {0}", row.revision) : ""}`}
                  </SheetDescription>
                </SheetHeader>

                      <View
                        style={{
                          flexDirection: "row",
                          flexWrap: "wrap",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: tokens.spacing.xs,
                        }}
                      >
                        <ToggleGroup
                          testID="settings.skills.detail.viewMode"
                          variant="outline"
                          size="xs"
                          value={[detailViewMode()]}
                          onChange={(e) => {
                            const v = e.value?.[0];
                            if (v === "preview" || v === "source") detailViewMode.set(v);
                          }}
                        >
                          <ToggleGroupItem value="preview" testID="settings.skills.detail.preview">
                            <Icon icon={FileText} size={12} class={iconClassFor(scheme, "default")} />
                            Markdown
                          </ToggleGroupItem>
                          <ToggleGroupItem value="source" testID="settings.skills.detail.source">
                            <Icon icon={Code} size={12} class={iconClassFor(scheme, "default")} />
                            {tr("Source")}
                          </ToggleGroupItem>
                        </ToggleGroup>

                        <Button
                          variant="default"
                          size="xs"
                          testID="settings.skills.tryInChat"
                          disabled={!row.enabled || Boolean(row.error)}
                          onPress={() => void handleTryInNewConversation(row)}
                        >
                          <Icon icon={Sparkles} size={12} class={iconClassFor(scheme, "inverted")} />
                          {tr("Try in new conversation")}
                        </Button>
                      </View>

                      {!isStandalone ? (
                        <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                          <View style={{ flex: 1 }}>
                            <Input
                              testID="settings.skills.detail.resourceInput"
                              size="sm"
                              placeholder={tr("Relative resource path (e.g. notes.txt)")}
                              value={resourcePathDraft()}
                              onChange={(e) => resourcePathDraft.set(e.value)}
                            />
                          </View>
                          <Button
                            variant="outline"
                            size="sm"
                            testID="settings.skills.detail.readResource"
                            onPress={() => void openSkillDetail(row, resourcePathDraft().trim())}
                          >
                            {tr("Read file")}
                          </Button>
                        </View>
                      ) : null}

                      {isStandalone ? (
                        <Text
                          testID="settings.skills.standaloneCapabilitiesNotice"
                          style={{ fontSize: tokens.typography.meta, color: palette.muted }}
                        >
                          {tr("Skill files are read-only here.")}
                        </Text>
                      ) : null}

                      <Separator />

                      <ScrollArea style={{ flex: 1, maxHeight: 360 }}>
                        {bState.kind === "loading" ? (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 8 }}>
                            <Spinner size="sm" />
                            <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                              {tr("Loading skill content…")}
                            </Text>
                          </View>
                        ) : bState.kind === "error" ? (
                          <SettingsNotice
                            testID="settings.skills.detail.error"
                            tone="error"
                            message={errMsg(bState.error)}
                          />
                        ) : bState.kind === "ready" ? (
                          <View style={{ gap: tokens.spacing.sm }}>
                            <View
                              style={{
                                backgroundColor: elevationLadder(scheme).L1,
                                borderColor: hairlineTokens(scheme).resting,
                                borderWidth: hairlineTokens(scheme).width,
                                borderRadius: tokens.radius.sm,
                                borderCurve: "continuous",
                                padding: tokens.spacing.sm,
                              }}
                            >
                                {detailViewMode() === "source" ? (
                                  <Text
                                    testID="settings.skills.detail.body"
                                    style={{
                                      fontSize: tokens.typography.micro,
                                      color: palette.text,
                                    }}
                                  >
                                    {bState.value.text || tr("(Empty skill body)")}
                                  </Text>
                                ) : (
                                  <View testID="settings.skills.detail.body">
                                    <TextView
                                      testID="settings.skills.detail.markdown"
                                      document={buildSkillMarkdownDoc(
                                        bState.value.text || tr("(Empty skill body)"),
                                      )}
                                      selectable
                                      style={{ width: "100%" }}
                                      styles={markdownViewStyles(scheme)}
                                    />
                                  </View>
                                )}
                            </View>
                            {!bState.value.eof ? (
                              <Button
                                variant="outline"
                                size="xs"
                                testID="settings.skills.detail.readMore"
                                onPress={() =>
                                  void openSkillDetail(
                                    row,
                                    bState.value.resource,
                                    bState.value.nextOffset,
                                  )
                                }
                              >
                                {tr("Read more…")}
                              </Button>
                            ) : null}
                          </View>
                        ) : null}
                      </ScrollArea>

                      <SheetFooter>
                        <Button
                          variant="ghost"
                          size="sm"
                          testID="settings.skills.detail.close"
                          onPress={() => {
                            detailEpoch += 1;
                            bodyReader.invalidate();
                            selectedSkill.set(null);
                          }}
                        >
                          {tr("Close")}
                        </Button>
                      </SheetFooter>
                </View>
            );
          }}
        </SheetContent>
      </Sheet>

      <CreateSkillDialog
        open={createOpen}
        hasProject={() => Boolean(props.selectedProject())}
        saving={isBusy}
        onCreate={handleCreate}
        onClose={() => createOpen.set(false)}
      />
    </View>
  );
}

// Native management projections of the Core plugin and channel contracts.
// Reuse the Host response types where the wire already exposes them.
import type {
  WorkbenchManagedPluginDetail,
  WorkbenchManagedPluginHooksConfigureReceipt,
  WorkbenchManagedPluginMcpResult,
  WorkbenchManagedPluginsResult,
} from "../generated/host-protocol";

export type TaskChannelResponse = {
  channelSequence: number;
  data: {
    answers?: Record<string, string> | null;
    author: string;
    createdAt: number;
    expiresAt?: number | null;
    id: string;
    inReplyTo?: string | null;
    kind: string;
    questions: { allowFreeText?: boolean; id: string; options?: string[]; title: string }[];
    required: boolean;
    runId: string;
    sequence: number;
    status: string;
    text: string;
  }[];
  hasMore: boolean;
  nextSequence: number;
  taskId: string;
};

export type PluginUserConfigSaveRequestValues = Record<
  string,
  | { kind: "string"; value: string }
  | { kind: "secretRef"; value: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "number"; value: number }
>;

type InstalledPlugin = { id: string; expectedDigest: string };
type Revision = { expectedRevision: number };
type PluginInputs = {
  pluginArchiveImport: Revision &
    ({ path: string; selectionToken?: string } | { path?: string; selectionToken: string });
  pluginHooksConfigure: InstalledPlugin & {
    allowReadOnlyCommands?: boolean;
    definitionDigest: string;
    enabled: boolean;
    trusted: boolean;
  };
  pluginConnection: InstalledPlugin & { connect: boolean };
  pluginAuthCredential: InstalledPlugin & {
    server: string;
    configuration: {
      apiKeyRef?: string | null;
      callbackUrl?: string | null;
      clientMetadataUrl?: string | null;
      clientSecretRef?: string | null;
      privateKeyRef?: string | null;
    };
    credentials?: { clientSecret?: string; privateKeyPem?: string; apiKey?: string };
  };
  pluginComponentConfigure: InstalledPlugin &
    Revision & {
      component: { id: string; kind: "skill" | "mcpServer" };
      enabled: boolean;
    };
  pluginAuth: { id: string; server: string; authOperation: "start" | "status" | "cancel" };
  pluginDevelopmentLink: InstalledPlugin & Revision;
  pluginDevelopmentUnlink: Revision & { id: string };
  pluginSetup: { id: string; threadId?: string };
  pluginUserConfigSave: InstalledPlugin &
    Revision & {
      values: PluginUserConfigSaveRequestValues;
      clearKeys?: string[];
    };
};

export type PluginRequestMap = {
  [K in keyof PluginInputs]: PluginInputs[K] & {
    operation: K;
    projectId: string;
  } & (K extends "pluginAuth" ? {} : { requestId?: string });
};

export type PluginResponseMap = {
  pluginArchiveImport: WorkbenchManagedPluginDetail;
  pluginHooksConfigure: WorkbenchManagedPluginHooksConfigureReceipt;
  pluginConnection: WorkbenchManagedPluginMcpResult;
  pluginAuthCredential: { pluginId: string; serverId: string; state: "configured" };
  pluginComponentConfigure: WorkbenchManagedPluginDetail;
  pluginAuth:
    | { status: "pending"; authorizationUrl: string }
    | { status: "ready" | "failed" | "cancelled" }
    | null;
  pluginDevelopmentLink: WorkbenchManagedPluginsResult;
  pluginDevelopmentUnlink: WorkbenchManagedPluginsResult;
  // Setup confirms identities only. The session snapshot comes from session.open.
  pluginSetup: { requestId: string; thread: { id: string }; turn: { id: string } };
  pluginUserConfigSave: WorkbenchManagedPluginsResult;
};

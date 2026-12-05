import * as control from "@areal/workbench/desktop-contract/desktop-control";
import * as management from "@areal/workbench/desktop-contract/management";
import * as provider from "@areal/workbench/desktop-contract/provider";
import { identifier, invalid, record } from "@areal/workbench/desktop-contract/transport";

const validateControl: typeof control.validateResponse = control.validateResponse;

export type TerminalRequest = Extract<
  management.ManagementRequest,
  { operation: `process${string}` }
> & { guiOwned?: boolean };

export type ShellRequests = Pick<
  control.Requests,
  "bugReport" | "browserData" | "exportDiagnostics" | "hostInstallation" | "hostUpdate"
> & {
  hostLifecycle: control.Requests["serviceLifecycle"] | { operation: "start" };
  terminalProcess: TerminalRequest | { operation: "owns"; id: string };
  revealProviderKey: { operation: "revealKey"; id: string; expectedRevision: string };
  pluginArchive:
    | management.ManagementRequestMap["pluginArchivePick"]
    | (Omit<management.ManagementRequestMap["pluginArchiveImport"], "path" | "selectionToken"> & {
        selectionToken: string;
      });
};

export type ShellBridge = {
  [N in keyof ShellRequests]: (request: ShellRequests[N]) => Promise<unknown>;
};

export function readShellRequest<N extends keyof ShellRequests>(
  name: N,
  raw: unknown,
): ShellRequests[N] {
  if (!record(raw)) return invalid();
  let valid: boolean;
  switch (name) {
    case "revealProviderKey":
      valid = raw.operation === "revealKey" && provider.isRequest("providers", raw);
      break;
    case "pluginArchive":
      valid =
        identifier(raw.projectId) &&
        management.isManagementRequest(raw) &&
        (raw.operation === "pluginArchivePick" ||
          (raw.operation === "pluginArchiveImport" &&
            identifier(raw.selectionToken) &&
            !Object.hasOwn(raw, "path")));
      break;
    case "terminalProcess":
      valid =
        raw.operation === "owns"
          ? identifier(raw.id) && Object.keys(raw).length === 2
          : typeof raw.operation === "string" &&
            raw.operation.startsWith("process") &&
            identifier(raw.projectId) &&
            identifier(raw.threadId) &&
            management.isManagementRequest(raw);
      break;
    case "hostLifecycle":
      valid =
        raw.operation === "start"
          ? Object.keys(raw).length === 1
          : control.isRequest("serviceLifecycle", raw);
      break;
    case "hostInstallation":
    case "hostUpdate":
    case "browserData":
    case "bugReport":
    case "exportDiagnostics":
      valid = control.isRequest(name, raw);
      break;
    default:
      return invalid();
  }
  if (!valid) return invalid();
  return raw as ShellRequests[N];
}

export function validateShellResponse(name: keyof ShellRequests, raw: unknown, value: unknown) {
  switch (name) {
    case "revealProviderKey":
      if (!provider.isResponse("providers", readShellRequest(name, raw), value))
        throw new Error("Invalid provider key response");
      return;
    case "pluginArchive":
      management.validateManagementResponse(readShellRequest(name, raw), value);
      return;
    case "terminalProcess": {
      const request = readShellRequest(name, raw);
      if (request.operation === "owns") {
        if (typeof value !== "boolean") invalid();
      } else management.validateManagementResponse(request, value);
      return;
    }
    case "hostLifecycle": {
      const request = readShellRequest(name, raw);
      if (request.operation === "start") validateControl("connectService", {}, value);
      else validateControl("serviceLifecycle", request, value);
      return;
    }
    default:
      validateControl(name, readShellRequest(name, raw), value);
  }
}

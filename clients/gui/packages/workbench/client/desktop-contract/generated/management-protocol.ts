// Generated from the management projections and checked Core schemas.
import * as Plugins from "@areal/workbench/desktop-contract/generated/management-plugins-protocol";
import * as Configuration from "@areal/workbench/desktop-contract/generated/management-configuration-protocol";
import * as Thread from "@areal/workbench/desktop-contract/generated/management-thread-protocol";
import * as Processes from "@areal/workbench/desktop-contract/generated/management-processes-protocol";
import * as Execution from "@areal/workbench/desktop-contract/generated/management-execution-protocol";
import * as Agents from "@areal/workbench/desktop-contract/generated/management-agents-protocol";
import * as Workgroups from "@areal/workbench/desktop-contract/generated/management-workgroups-protocol";
import * as PluginSetup from "@areal/workbench/desktop-contract/generated/management-plugin-setup-protocol";
import * as Mcp from "@areal/workbench/desktop-contract/generated/management-mcp-protocol";
import * as Tasks from "@areal/workbench/desktop-contract/generated/management-tasks-protocol";

export type RequestMap = Plugins.RequestMap & Configuration.RequestMap & Thread.RequestMap & Processes.RequestMap & Execution.RequestMap & Agents.RequestMap & Workgroups.RequestMap & PluginSetup.RequestMap & Mcp.RequestMap & Tasks.RequestMap;

export type ResponseMap = Plugins.ResponseMap & Configuration.ResponseMap & Thread.ResponseMap & Processes.ResponseMap & Execution.ResponseMap & Agents.ResponseMap & Workgroups.ResponseMap & PluginSetup.ResponseMap & Mcp.ResponseMap & Tasks.ResponseMap;

export function protocolFor(operation: string) {
  if (["pluginHooks","pluginMcp","plugins","plugin","pluginComponents","pluginArchiveImport","pluginHooksConfigure","hookAcknowledge","pluginAuthConfigure","pluginConnection","pluginComponentConfigure","pluginUserConfigSave","pluginDevelopmentLink","pluginDevelopmentUnlink","pluginAuth","pluginAuthCredential"].includes(operation)) return Plugins;
  if (["providers","profile","skills","skill","providerSave","providerRemove","providerProbe"].includes(operation)) return Configuration;
  if (["inspect","context","inheritedHistory","plan","goal","permissions","interactions","server","archive","unarchive","goalCreate","goalUpdate","goalPause","goalResume","goalClear","planUpdate","contextCompact","permissionsForget","closeResources","serverDrain","serverGc","toolAcknowledge"].includes(operation)) return Thread;
  if (["processes","process","processWait","processOutput","processCloseStdin","processStart","processWrite","processResize","processTerminate"].includes(operation)) return Processes;
  if (["executionTraceResult","executionTrace","executions","execution","executionArtifact","executionWait","executionCancel","executionApply"].includes(operation)) return Execution;
  if (["agents","agentWait","agentSpawn"].includes(operation)) return Agents;
  if (["workflows","workflow","workgroupPolicy","workgroups","workgroup","workgroupWait","workgroupArtifact","workgroupStart","workflowStart","workgroupRevise","workgroupCancel"].includes(operation)) return Workgroups;
  if (["pluginSetup"].includes(operation)) return PluginSetup;
  if (["mcpExtensionCall"].includes(operation)) return Mcp;
  if (["taskSchedulePreview","taskScheduleContext","tasks","task","taskInbox","taskChannel","taskRuns","taskRun","taskCreate","taskUpdate","taskRunNow","taskPause","taskResume","taskStopRun","taskResumeRun","taskCancel","taskDelete","taskReply"].includes(operation)) return Tasks;
  return null;
}

export default { protocolFor };

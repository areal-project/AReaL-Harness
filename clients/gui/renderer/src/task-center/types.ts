import type { Data, Action, Snapshot } from "../services.js";
import type { ReactNode } from "react";
import type { TaskConversationRenderer } from "../TaskDraft.js";

export type TaskTarget = {
  projectId: string;
  taskId: string;
  runId?: string;
  questionId?: string;
  eventId?: string;
};

export type TaskCenterProps = {
  schedules?: import("../services.js").PlatformServices["schedules"];
  projects: Data[];
  projectTitles?: NonNullable<Snapshot["library"]>["projects"];
  connected: boolean;
  action: Action;
  onOpenThread: (projectId: string, id: string) => void;
  onOpenModelSettings: () => void;
  navigation: ReactNode;
  renderConversation: TaskConversationRenderer;
  renderResources: (project: Data, thread: Data, task: Data, revealKey?: string) => ReactNode;
  target?: TaskTarget;
  catalogRequest?: object;
};

export type ChannelOwner = { projectId: string; taskId: string; executionProjectId?: string };

export type ReadChannel = (
  action: Action,
  owner: ChannelOwner,
  acceptPage: (data: Data[]) => void,
  isCurrent?: () => boolean,
) => Promise<void>;

import type {
  OnboardingProgress,
  OnboardingTaskStatus,
  SourceReference,
  StaticRoadmapStage,
  StaticRoadmapTask,
  UserRoadmapTaskState,
  WorkspaceOnboardingState,
} from '@onboarding/shared';
import { getDisplaySourceState, type DisplaySourceLink } from './sourceLinks';

export type WorkspaceRoadmapStageStatus =
  | 'completed'
  | 'in-progress'
  | 'upcoming'
  | 'overdue'
  | 'status-unavailable';

export interface WorkspaceTask extends StaticRoadmapTask {
  taskInstanceId: string;
  stageId: string;
  status: OnboardingTaskStatus;
  taskRevision: number;
  dueAt?: string;
  completedAt?: string;
  completedBy?: string;
  overdue: boolean;
  lockedReason?: string;
  recommended?: boolean;
}

export interface WorkspaceRoadmapStage extends Omit<StaticRoadmapStage, 'tasks'> {
  status: WorkspaceRoadmapStageStatus;
  dueAt?: string;
  completedAt?: string;
  completedTaskCount: number;
  totalTaskCount: number;
  waivedTaskCount: number;
  requiredOnly: boolean;
}

export type WorkspaceRoadmapState =
  | { status: 'unavailable'; stages: []; reason: 'onboarding-unavailable' }
  | {
      status: 'empty';
      stages: [];
      reason: 'roadmap-preparing' | 'no-roadmap-content' | 'not-assigned';
      message: string;
    }
  | {
      status: 'ready';
      roadmapId: string;
      versionId: string;
      versionNumber: number;
      title: string;
      sourceReferences: SourceReference[];
      stages: WorkspaceRoadmapStage[];
    };

export interface WorkspaceProgressSummary {
  completedTaskCount: number;
  totalTaskCount: number;
  percentComplete: number;
  currentStage: WorkspaceRoadmapStage | null;
}

export type WorkspaceProgressState =
  | {
      status: 'unavailable';
      summary: null;
      reason: 'onboarding-unavailable' | 'no-progress-tasks';
    }
  | { status: 'empty'; summary: null; message: string }
  | { status: 'ready'; summary: WorkspaceProgressSummary };

export type WorkspaceUpcomingTasksState =
  | { status: 'unavailable'; items: []; reason: 'onboarding-unavailable' }
  | { status: 'empty'; items: [] }
  | { status: 'ready'; items: WorkspaceTask[] };

export type WorkspaceResourcesState =
  | {
      status: 'unavailable';
      items: DisplaySourceLink[];
      reason: 'onboarding-unavailable' | 'source-links-unavailable';
    }
  | { status: 'empty'; items: DisplaySourceLink[] }
  | { status: 'ready'; items: DisplaySourceLink[] };

export interface WorkspaceDashboardModel {
  roadmap: WorkspaceRoadmapState;
  progress: WorkspaceProgressState;
  upcomingTasks: WorkspaceUpcomingTasksState;
  resources: WorkspaceResourcesState;
}

// An explicit empty list still means published resources mode, not a pending roadmap.
export function isResourcesOnly(onboarding: WorkspaceOnboardingState | null): boolean {
  return onboarding?.status === 'empty' && Array.isArray(onboarding.authorizedResources);
}

export function createWorkspaceDashboardModel(
  onboarding: WorkspaceOnboardingState | null,
): WorkspaceDashboardModel {
  return {
    roadmap: deriveWorkspaceRoadmap(onboarding),
    progress: deriveWorkspaceProgress(onboarding),
    upcomingTasks: deriveUpcomingTasks(onboarding),
    resources: deriveWorkspaceResources(onboarding),
  };
}

export function deriveWorkspaceRoadmap(
  onboarding: WorkspaceOnboardingState | null,
): WorkspaceRoadmapState {
  if (!onboarding) {
    return { status: 'unavailable', stages: [], reason: 'onboarding-unavailable' };
  }
  if (onboarding.status === 'empty') {
    if (isResourcesOnly(onboarding)) {
      return {
        status: 'empty',
        stages: [],
        reason: 'not-assigned',
        message: 'No roadmap assigned',
      };
    }
    return {
      status: 'empty',
      stages: [],
      reason: 'roadmap-preparing',
      message: onboarding.message,
    };
  }
  if (onboarding.roadmap.stages.length === 0) {
    return {
      status: 'empty',
      stages: [],
      reason: 'no-roadmap-content',
      message: 'Roadmap is being prepared from the latest knowledge base.',
    };
  }

  const tasks = joinRoadmapTasks(onboarding.roadmap.stages, onboarding.userState.tasks);
  return {
    status: 'ready',
    roadmapId: onboarding.roadmap.roadmapId,
    versionId: onboarding.roadmap.versionId,
    versionNumber: onboarding.roadmap.versionNumber,
    title: onboarding.roadmap.title,
    sourceReferences: onboarding.roadmap.sourceReferences,
    stages: projectStages(onboarding, tasks),
  };
}

export function deriveWorkspaceProgress(
  onboarding: WorkspaceOnboardingState | null,
): WorkspaceProgressState {
  if (!onboarding) {
    return { status: 'unavailable', summary: null, reason: 'onboarding-unavailable' };
  }
  if (onboarding.status === 'empty') {
    return {
      status: 'empty',
      summary: null,
      message: isResourcesOnly(onboarding) ? 'No tasks assigned' : onboarding.message,
    };
  }

  const roadmap = deriveWorkspaceRoadmap(onboarding);
  if (roadmap.status === 'empty') {
    return { status: 'empty', summary: null, message: roadmap.message };
  }
  if (roadmap.status === 'unavailable') {
    return { status: 'unavailable', summary: null, reason: 'onboarding-unavailable' };
  }

  const { progress } = onboarding.userState;
  if (progress.percentComplete === null) {
    return { status: 'unavailable', summary: null, reason: 'no-progress-tasks' };
  }
  return {
    status: 'ready',
    summary: {
      completedTaskCount: progress.completedTaskCount,
      totalTaskCount: progress.totalTaskCount,
      percentComplete: progress.percentComplete,
      currentStage: roadmap.stages.find((stage) => stage.id === progress.currentStageId) ?? null,
    },
  };
}

export function deriveUpcomingTasks(
  onboarding: WorkspaceOnboardingState | null,
): WorkspaceUpcomingTasksState {
  if (!onboarding) {
    return { status: 'unavailable', items: [], reason: 'onboarding-unavailable' };
  }
  if (onboarding.status === 'empty' || onboarding.userState.upcomingTasks.length === 0) {
    return { status: 'empty', items: [] };
  }
  // The upcoming projection selects rows. Only the current task list supplies mutable state.
  const upcoming = new Map(
    onboarding.userState.upcomingTasks.map((task) => [task.taskInstanceId, task]),
  );
  // Resolve prerequisites against the entire applied plan before narrowing the display.
  const items = deriveAllTasks(onboarding).filter((task) => {
    const candidate = upcoming.get(task.taskInstanceId);
    return (
      candidate?.canonicalItemId === task.id &&
      candidate.stableKey === task.stableKey &&
      task.status !== 'completed' &&
      task.status !== 'waived'
    );
  });
  return items.length > 0 ? { status: 'ready', items } : { status: 'empty', items: [] };
}

export function deriveAllTasks(onboarding: WorkspaceOnboardingState): WorkspaceTask[] {
  if (onboarding.status === 'empty') return [];
  const tasks = joinRoadmapTasks(onboarding.roadmap.stages, onboarding.userState.tasks);
  const stages = projectStages(onboarding, tasks);
  const stagesById = new Map(stages.map((stage) => [stage.id, stage]));
  const stagesByKey = new Map(stages.map((stage) => [stage.stableKey, stage]));
  const tasksByKey = new Map(tasks.map((task) => [task.stableKey, task]));
  const current = onboarding.userState.appliedVersionId === onboarding.roadmap.versionId;

  function lockedReason(task: WorkspaceTask) {
    if (!current) return 'Refresh the roadmap to see current task progress.';
    const unavailable = 'Prerequisite details unavailable. Refresh the roadmap.';
    for (const key of task.dependsOnTaskKeys) {
      const required = tasksByKey.get(key);
      if (!required) return unavailable;
      if (!isSatisfied(required)) return `Complete “${required.title}” first.`;
    }
    const stage = stagesById.get(task.stageId);
    if (!stage) return unavailable;
    for (const key of stage.dependsOnStageKeys) {
      const required = stagesByKey.get(key);
      if (!required || required.status === 'status-unavailable') return unavailable;
      if (required.status !== 'completed') return `Finish the “${required.title}” stage first.`;
    }
  }

  // The join creates fresh rows in stage and task order. Never change the saved plan.
  let suggested = false;
  for (const task of tasks) {
    if (isSatisfied(task)) continue;
    const reason = lockedReason(task);
    if (reason) task.lockedReason = reason;
    else if (!suggested && task.status !== 'blocked') {
      task.recommended = true;
      suggested = true;
    }
  }
  return tasks;
}

export function deriveWorkspaceResources(
  onboarding: WorkspaceOnboardingState | null,
): WorkspaceResourcesState {
  const sources =
    onboarding?.status === 'ready'
      ? onboarding.roadmap.sourceReferences
      : onboarding?.authorizedResources;
  if (!Array.isArray(sources)) {
    return { status: 'unavailable', items: [], reason: 'onboarding-unavailable' };
  }
  const displaySources = getDisplaySourceState(sources);
  if (
    displaySources.status === 'error' ||
    (isResourcesOnly(onboarding) &&
      displaySources.links.some((link) => !link.href.startsWith('/api/sources/')))
  ) {
    return { status: 'unavailable', items: [], reason: 'source-links-unavailable' };
  }
  if (displaySources.status === 'empty') return { status: 'empty', items: [] };
  return { status: 'ready', items: displaySources.links };
}

function joinRoadmapTasks(
  stages: StaticRoadmapStage[],
  userTasks: UserRoadmapTaskState[],
): WorkspaceTask[] {
  const definitions = new Map<
    string,
    { definition: StaticRoadmapTask; stageId: string; stagePosition: number }
  >();
  for (const stage of stages) {
    for (const definition of stage.tasks) {
      definitions.set(definition.id, {
        definition,
        stageId: stage.id,
        stagePosition: stage.position,
      });
    }
  }

  return userTasks
    .flatMap((userTask) => {
      const match = definitions.get(userTask.canonicalItemId);
      if (!match || match.definition.stableKey !== userTask.stableKey) return [];
      return [toWorkspaceTask(match.definition, match.stageId, match.stagePosition, userTask)];
    })
    .sort((left, right) =>
      left.stagePosition === right.stagePosition
        ? left.position - right.position
        : left.stagePosition - right.stagePosition,
    )
    .map(({ stagePosition: _, ...task }) => task);
}

function toWorkspaceTask(
  definition: StaticRoadmapTask,
  stageId: string,
  stagePosition: number,
  userTask: UserRoadmapTaskState,
): WorkspaceTask & { stagePosition: number } {
  const completed = userTask.status === 'completed' || userTask.status === 'waived';
  return {
    ...definition,
    taskInstanceId: userTask.taskInstanceId,
    stageId,
    stagePosition,
    status: userTask.status,
    taskRevision: userTask.taskRevision,
    ...(userTask.dueAt ? { dueAt: userTask.dueAt } : {}),
    ...(userTask.completedAt ? { completedAt: userTask.completedAt } : {}),
    ...(userTask.completedBy ? { completedBy: userTask.completedBy } : {}),
    overdue: !completed && Boolean(userTask.dueAt && Date.parse(userTask.dueAt) < Date.now()),
  };
}

function isSatisfied(task: WorkspaceTask): boolean {
  return task.status === 'completed' || task.status === 'waived';
}

function projectStages(
  onboarding: Extract<WorkspaceOnboardingState, { status: 'ready' }>,
  tasks: WorkspaceTask[],
) {
  const current = onboarding.userState.appliedVersionId === onboarding.roadmap.versionId;
  const byId = new Map((current ? tasks : []).map((task) => [task.id, task]));
  return onboarding.roadmap.stages.map((stage) =>
    createStageProjection(stage, byId, onboarding.userState.progress),
  );
}

function createStageProjection(
  stage: StaticRoadmapStage,
  tasks: ReadonlyMap<string, WorkspaceTask>,
  progress: OnboardingProgress,
): WorkspaceRoadmapStage {
  // The static roadmap gates a stage on its required tasks, or all tasks if none are required.
  const required = stage.tasks.filter((task) => task.required);
  const targets = required.length ? required : stage.tasks;
  const stageTasks = targets.flatMap((target) => tasks.get(target.id) ?? []);
  const completedTasks = stageTasks.filter(isSatisfied);
  const dueDates = stageTasks.flatMap((task) => (task.dueAt ? [task.dueAt] : []));
  const completionDates = completedTasks.flatMap((task) =>
    task.completedAt ? [task.completedAt] : [],
  );

  let status: WorkspaceRoadmapStageStatus = 'upcoming';
  if (!targets.length || stageTasks.length !== targets.length) status = 'status-unavailable';
  else if (stageTasks.some((task) => task.overdue)) status = 'overdue';
  else if (completedTasks.length === stageTasks.length) status = 'completed';
  else if (
    progress.currentStageId === stage.id ||
    stageTasks.some((task) => task.status !== 'not_started')
  ) {
    status = 'in-progress';
  }

  return {
    id: stage.id,
    stableKey: stage.stableKey,
    position: stage.position,
    title: stage.title,
    description: stage.description,
    dependsOnStageKeys: stage.dependsOnStageKeys,
    status,
    ...(dueDates.length > 0 ? { dueAt: dueDates.sort().at(-1) } : {}),
    ...(status === 'completed' && completionDates.length > 0
      ? { completedAt: completionDates.sort().at(-1) }
      : {}),
    completedTaskCount: completedTasks.length,
    totalTaskCount: targets.length,
    waivedTaskCount: completedTasks.filter((task) => task.status === 'waived').length,
    requiredOnly: required.length > 0,
  };
}

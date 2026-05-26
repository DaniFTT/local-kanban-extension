export type TaskStatus = 'todo' | 'in-progress' | 'blocked' | 'review' | 'done';
export type TaskType = 'task' | 'story' | 'bug';
export type TaskPriority = 'low' | 'medium' | 'high';
export type PhaseStatus = 'active' | 'archived';
export type ReviewState = '' | 'changes-requested' | 'approved';

export interface Phase {
  id: string;
  name: string;
  status: PhaseStatus;
  created: string;
  order: number;
}

export interface Task {
  id: string;
  title: string;
  type: TaskType;
  status: TaskStatus;
  priority: TaskPriority;
  created: string;
  updated: string;
  assignee: string;
  model: string;
  planModel: string;
  planFile: string;
  phase: string;
  sessionId: string;
  blockedBy: string[];
  description: string;
  resolutionTrack: string;
  prUrl: string;
  branchName: string;
  reviewState: ReviewState;
  reviewSessionId: string;
}

export const STATUSES: TaskStatus[] = ['todo', 'in-progress', 'blocked', 'review', 'done'];
export const TYPES: TaskType[] = ['task', 'story', 'bug'];
export const PRIORITIES: TaskPriority[] = ['low', 'medium', 'high'];
export const REVIEW_STATES: ReviewState[] = ['', 'changes-requested', 'approved'];

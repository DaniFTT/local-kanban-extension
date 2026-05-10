export type TaskStatus = 'todo' | 'in-progress' | 'blocked' | 'done';
export type TaskType = 'task' | 'story' | 'bug';
export type TaskPriority = 'low' | 'medium' | 'high';
export type PhaseStatus = 'active' | 'archived';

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
  phase: string;
  sessionId: string;
  blockedBy: string[];
  description: string;
}

export const STATUSES: TaskStatus[] = ['todo', 'in-progress', 'blocked', 'done'];
export const TYPES: TaskType[] = ['task', 'story', 'bug'];
export const PRIORITIES: TaskPriority[] = ['low', 'medium', 'high'];

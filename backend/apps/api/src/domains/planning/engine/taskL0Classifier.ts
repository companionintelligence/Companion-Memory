// Keep the planning import path stable. The same deterministic, offline
// classifier now runs in the transaction that creates an activity's Plan task.
export {
  classifyTaskL0,
  isTaskL0Class,
  TASK_L0_CLASSES,
  type TaskL0Class,
} from '@ci/common/taskL0Classifier';

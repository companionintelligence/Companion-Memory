/**
 * Who wrote a task's words (`ci.tasks.source_kind`).
 *
 * The scans write their own kinds (`inbox`, `memory_scan`). The two below matter to whoever has to
 * know whether a title is the person's own instruction: dispatching a task to the agent repeats a
 * `manual` title as the person's request and quotes every other one as information
 * (`domains/agent/dispatchPacket.ts`).
 */

/** The column's default: the person typed it in Memory. */
export const TASK_SOURCE_MANUAL = 'manual';

/** Written, or reworded, by an assistant through a planning tool. */
export const TASK_SOURCE_ASSISTANT = 'assistant';

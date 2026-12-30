/**
 * Runtime token shared by the room reader and LLM module. The room reader
 * runs after authorization and deliberately has no dependency on the model
 * implementation, which already depends on Memory through its tools.
 */
export abstract class RoomQuestionModel {
  abstract getView(): { endpoint: string };

  abstract chat(
    context: { userId: string; capability: 'read' },
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    options: {
      tier: 'utility';
      priority: 'interactive';
      enableTools: false;
      enableThinking: false;
      maxOutputTokens: number;
      signal: AbortSignal;
      format: Record<string, unknown>;
    },
  ): Promise<{ message: { content: string } }>;
}

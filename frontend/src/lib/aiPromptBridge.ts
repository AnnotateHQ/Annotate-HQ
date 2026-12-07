/**
 * The link between the canvas and the AI tool panel: the canvas sees the
 * click, the panel owns the prompt points. The panel registers its handler
 * while it is mounted; the canvas sends each click through sendAIPrompt.
 */

/** 1 adds the area under the point, 0 removes it. */
export type PromptIntent = 0 | 1;

type PromptHandler = (x: number, y: number, intent: PromptIntent) => void;

let handler: PromptHandler | null = null;

/** Makes `next` the receiver of canvas clicks; the returned function removes it. */
export function registerAIPromptHandler(next: PromptHandler): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = null;
  };
}

/** Whether a panel is listening, so the canvas only reacts when a click has somewhere to go. */
export function hasAIPromptHandler(): boolean {
  return handler !== null;
}

/** Sends one click to the panel, if one is listening. */
export function sendAIPrompt(x: number, y: number, intent: PromptIntent): void {
  handler?.(x, y, intent);
}

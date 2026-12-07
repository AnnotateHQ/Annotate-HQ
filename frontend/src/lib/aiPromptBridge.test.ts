import { describe, it, expect, vi } from 'vitest';
import { hasAIPromptHandler, registerAIPromptHandler, sendAIPrompt } from './aiPromptBridge';

describe('aiPromptBridge', () => {
  it('sends clicks to the registered handler and stops after removal', () => {
    const handler = vi.fn();
    const remove = registerAIPromptHandler(handler);
    expect(hasAIPromptHandler()).toBe(true);
    sendAIPrompt(3, 4, 0);
    expect(handler).toHaveBeenCalledWith(3, 4, 0);
    remove();
    expect(hasAIPromptHandler()).toBe(false);
    sendAIPrompt(5, 6, 1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer handler when an older one is removed', () => {
    const first = vi.fn();
    const second = vi.fn();
    const removeFirst = registerAIPromptHandler(first);
    const removeSecond = registerAIPromptHandler(second);
    removeFirst();
    sendAIPrompt(1, 2, 1);
    expect(second).toHaveBeenCalledWith(1, 2, 1);
    expect(first).not.toHaveBeenCalled();
    removeSecond();
  });
});

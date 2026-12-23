import { chatgptTools } from '@mose/chatgpt';
import { describe, expect, it } from 'vitest';
import { instructions } from '../../src/chat/instructions.ts';

describe('the system prompt', () => {
  it('tells the model to search first only when its service runs web_search', () => {
    const base = { agentName: 'Mose', memoryCore: '' };
    expect(instructions({ ...base, service: chatgptTools() })).toContain('# Looking things up');
    expect(instructions({ ...base, service: chatgptTools() })).toContain('search first');
    expect(instructions(base)).not.toContain('web_search');
  });
});

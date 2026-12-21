import OpenAIProvider from '../OpenAIProvider';
import {
  simpleUserMessage,
  simpleAssistantMessage,
  assistantWithToolCalls,
  toolResult,
  toolResultNonString,
  fullToolSequence,
} from './fixtures';

describe('OpenAIProvider', () => {
  describe('chat completion parameters', () => {
    it('uses Luna with reasoning disabled and no temperature for function calling', async () => {
      const provider = new OpenAIProvider('gpt-6-luna', 'test-only');
      const create = jest.spyOn(provider.client.chat.completions, 'create').mockResolvedValue({
        choices: [{ message: { content: null, tool_calls: [{
          id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"id":1}' },
        }] } }],
      } as any);
      const tools = [{ type: 'function', function: { name: 'lookup' } }] as any;
      await expect(provider.chat([simpleUserMessage], null, { tools })).resolves.toMatchObject({
        tool_calls: [{ id: 'call_1', name: 'lookup', input: { id: 1 } }],
      });
      expect(create.mock.calls[0][0]).toMatchObject({
        model: 'gpt-6-luna', reasoning_effort: 'none', tools, tool_choice: 'auto',
      });
      expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');
    });

    it('preserves temperature and does not set reasoning effort for legacy models', async () => {
      const provider = new OpenAIProvider('gpt-4o', 'test-only');
      const create = jest.spyOn(provider.client.chat.completions, 'create').mockResolvedValue({
        choices: [{ message: { content: 'ok' } }],
      } as any);
      await expect(provider.chat([simpleUserMessage])).resolves.toMatchObject({ text: 'ok' });
      expect(create.mock.calls[0][0]).toMatchObject({ model: 'gpt-4o', temperature: 0.7 });
      expect(create.mock.calls[0][0]).not.toHaveProperty('reasoning_effort');
    });
  });

  describe('convertMessagesToOpenAIFormat', () => {
    it('passes through simple user and assistant messages', () => {
      const result = OpenAIProvider.convertMessagesToOpenAIFormat([simpleUserMessage, simpleAssistantMessage]);

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ role: 'user', content: simpleUserMessage.content });
      expect(result[1]).toEqual({ role: 'assistant', content: simpleAssistantMessage.content });
    });

    it('converts tool_result to role:tool with tool_call_id', () => {
      const result = OpenAIProvider.convertMessagesToOpenAIFormat([toolResult]);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        role: 'tool',
        tool_call_id: (toolResult as any).tool_use_id,
        content: toolResult.content,
      });
    });

    it('handles tool_result content as string', () => {
      const result = OpenAIProvider.convertMessagesToOpenAIFormat([toolResultNonString]);

      expect(result[0].role).toBe('tool');
      expect(typeof result[0].content).toBe('string');
    });

    it('converts assistant with tool_calls to OpenAI function call format', () => {
      const result = OpenAIProvider.convertMessagesToOpenAIFormat([assistantWithToolCalls]);
      const tc = (assistantWithToolCalls as any).tool_calls[0];

      expect(result).toHaveLength(1);
      expect(result[0].role).toBe('assistant');
      expect(result[0].content).toBe(assistantWithToolCalls.content);
      expect(result[0].tool_calls).toHaveLength(1);
      expect(result[0].tool_calls[0]).toEqual({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.input),
        },
      });
    });

    it('ensures tool call arguments are JSON strings', () => {
      const result = OpenAIProvider.convertMessagesToOpenAIFormat([assistantWithToolCalls]);

      const args = result[0].tool_calls[0].function.arguments;
      expect(typeof args).toBe('string');
      // Verify it's parseable back
      const parsed = JSON.parse(args);
      expect(parsed).toEqual((assistantWithToolCalls as any).tool_calls[0].input);
    });

    it('handles full round-trip sequence', () => {
      const result = OpenAIProvider.convertMessagesToOpenAIFormat(fullToolSequence);

      expect(result).toHaveLength(4);
      expect(result[0].role).toBe('user');
      expect(result[1].role).toBe('assistant');
      expect(result[1].tool_calls).toBeDefined();
      expect(result[2].role).toBe('tool');
      expect(result[2].tool_call_id).toBeDefined();
      expect(result[3].role).toBe('assistant');
    });
  });

  describe('safeJsonParse', () => {
    it('parses valid JSON', () => {
      expect(OpenAIProvider.safeJsonParse('{"key":"value"}')).toEqual({ key: 'value' });
    });

    it('returns default fallback for invalid JSON', () => {
      expect(OpenAIProvider.safeJsonParse('not json')).toEqual({});
    });

    it('returns custom fallback on failure', () => {
      const fallback = { error: true };
      expect(OpenAIProvider.safeJsonParse('bad', fallback)).toEqual(fallback);
    });
  });
});

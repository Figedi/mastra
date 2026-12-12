import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import type { MastraToolInvocationOptions } from '../../tools';
import { Agent } from '../agent';
import { convertArrayToReadableStream, MockLanguageModelV2 } from './mock-model';

function createModel() {
  let calls = 0;
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'done' }],
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      warnings: [],
    }),
    doStream: async () => {
      calls++;
      const parts: any[] =
        calls === 1
          ? [
              { type: 'tool-call', toolCallId: 'call-1', toolName: 'ask', input: '{}', providerExecuted: false },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'done' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ];
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts]),
      };
    },
  });
}

function createAsk() {
  return createTool({
    id: 'ask',
    description: 'Ask a person',
    inputSchema: z.object({}),
    resumeSchema: z.object({ answer: z.string() }),
    execute: async (_input, { agent }) => {
      if (!agent?.resumeData) return agent!.suspend({ question: 'which one?' });
      return { answer: (agent.resumeData as { answer: string }).answer };
    },
  });
}

function setup(tools: Record<string, any> = { ask: createAsk() }) {
  const agent = new Agent({ id: 'asker', name: 'asker', instructions: 'ask', model: createModel(), tools });
  new Mastra({ agents: { asker: agent }, storage: new InMemoryStore(), logger: false });
  return agent;
}

describe('resume with data that fails the tool resumeSchema', () => {
  for (const method of ['resumeGenerate', 'resumeStream'] as const) {
    it.each([false, 'default', 'evented'] as const)(
      `${method}() uses the suspending hook's schema (engine: %s)`,
      async executionEngine => {
        const decision = {
          type: 'object',
          properties: { decision: { type: 'string', enum: ['show', 'hide'] } },
          required: ['decision'],
        };
        const ask = createTool({
          id: 'ask',
          description: 'Read an answer',
          inputSchema: z.object({}),
          resumeSchema: z.object({ answer: z.string() }),
          execute: async () => ({ answer: 'blue' }),
        });
        const agent = new Agent({
          id: 'asker',
          name: 'asker',
          instructions: 'ask',
          durable: { executionEngine },
          model: createModel(),
          tools: { ask },
          hooks: {
            beforeToolCall: ({ context }) => {
              const invocation = context as MastraToolInvocationOptions;
              if (invocation.suspendPayload) {
                return { proceed: false, output: invocation.resumeData.decision === 'show' ? 'blue' : 'hidden' };
              }
            },
            afterToolCall: async ({ context }) => {
              const invocation = context as MastraToolInvocationOptions;
              await invocation.suspend!({ question: 'Show the answer?' }, { resumeSchema: decision });
            },
          },
        });
        new Mastra({ agents: { asker: agent }, storage: new InMemoryStore(), logger: false });
        const first = await (await agent.stream('go', { closeOnSuspend: true })).getFullOutput();
        expect(first.finishReason).toBe('suspended');
        expect(first.resumeSchema).toEqual(decision);
        expect((await agent.listSuspendedRuns()).total).toBe(1);

        const reply = { decision: 'show' };
        const options = { runId: first.runId! };
        // This would pass the tool's own validator, but is not a reply to the hook.
        const invalid = { answer: 'blue', decision: 'other' };
        await expect(
          method === 'resumeStream'
            ? agent.resumeStream(invalid, options).then(s => s.getFullOutput())
            : agent.resumeGenerate(invalid, options),
        ).rejects.toMatchObject({ id: 'AGENT_RESUME_INVALID_DATA' });
        expect((await agent.listSuspendedRuns()).total).toBe(1);
        const resumed =
          method === 'resumeStream'
            ? await (await agent.resumeStream(reply, options)).getFullOutput()
            : await agent.resumeGenerate(reply, options);
        expect(resumed.text).toBe('done');
        expect(resumed.toolResults).toMatchObject([{ payload: { toolCallId: 'call-1', result: 'blue' } }]);
        expect((await agent.listSuspendedRuns()).total).toBe(0);
      },
    );

    it(`${method}() rejects and leaves the run suspended`, async () => {
      const agent = setup();
      const first = await (await agent.stream('go')).getFullOutput();
      expect(first.finishReason).toBe('suspended');
      const runId = first.runId!;

      await expect(
        method === 'resumeStream'
          ? agent.resumeStream({ nope: 1 }, { runId }).then(s => s.getFullOutput())
          : agent.resumeGenerate({ nope: 1 }, { runId }),
      ).rejects.toMatchObject({ id: 'AGENT_RESUME_INVALID_DATA' });
      expect((await agent.listSuspendedRuns()).total).toBe(1);

      const resumed = await (await agent.resumeStream({ answer: 'the blue one' }, { runId })).getFullOutput();
      expect(resumed.text).toBe('done');
    });
  }

  it('keeps the tool validator when the tool itself supplies a display schema', async () => {
    const ask = createTool({
      id: 'ask',
      description: 'Ask a person',
      inputSchema: z.object({}),
      resumeSchema: z.object({ answer: z.string().refine(value => value.trim().length > 0) }),
      execute: async (_input, { agent }) => {
        if (agent?.resumeData) return agent.resumeData;
        return agent!.suspend(
          { question: 'Which one?' },
          { resumeSchema: { type: 'object', properties: { answer: { type: 'string' } } } },
        );
      },
    });
    const agent = setup({ ask });
    const first = await (await agent.stream('go')).getFullOutput();
    const options = { runId: first.runId! };
    await expect(agent.resumeStream({ answer: ' ' }, options)).rejects.toMatchObject({
      id: 'AGENT_RESUME_INVALID_DATA',
    });
    expect((await agent.listSuspendedRuns()).total).toBe(1);
    const resumed = await agent.resumeStream({ answer: 'blue' }, options);
    expect((await resumed.getFullOutput()).text).toBe('done');
  });

  it('validates a tool passed through toolsets', async () => {
    const agent = setup({});
    const toolsets = { extra: { ask: createAsk() } };
    const first = await (await agent.stream('go', { toolsets })).getFullOutput();
    expect(first.finishReason).toBe('suspended');
    const runId = first.runId!;

    await expect(agent.resumeGenerate({ nope: 1 }, { runId, toolsets })).rejects.toMatchObject({
      id: 'AGENT_RESUME_INVALID_DATA',
    });
    expect((await agent.listSuspendedRuns()).total).toBe(1);
  });
});

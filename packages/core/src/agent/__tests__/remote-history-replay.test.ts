import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { InMemoryServerCache } from '../../cache/inmemory';
import { CachingPubSub } from '../../events/caching-pubsub';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { Agent } from '../agent';
import { AgentThreadStreamRuntime } from '../thread-stream-runtime';
import { MockLanguageModelV2 } from './mock-model';
import { LeasePubSub } from './thread-stream-test-utils';

// A reconnect must recover the current step's unsaved prefix from the topic cache.
// A different runtime represents the process receiving the reconnect.
describe('remote thread history replay', () => {
  it('replays the unsaved prefix before continuing with live output', async () => {
    const pubsub = new CachingPubSub(new LeasePubSub(), new InMemoryServerCache());
    const observer = new AgentThreadStreamRuntime();
    onTestFinished(() => observer.resetForTests());
    let release!: () => void;
    const continueModel = new Promise<void>(resolve => (release = resolve));
    onTestFinished(() => release());
    const model = new MockLanguageModelV2({
      doStream: async () => ({
        stream: new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: 'text-start', id: 'text' });
            controller.enqueue({ type: 'text-delta', id: 'text', delta: 'before ' });
            await continueModel;
            controller.enqueue({ type: 'text-delta', id: 'text', delta: 'after' });
            controller.enqueue({ type: 'text-end', id: 'text' });
            controller.enqueue({
              type: 'finish',
              finishReason: 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            });
            controller.close();
          },
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      }),
    });
    const storage = new InMemoryStore();
    const agent = new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Answer.',
      model,
      memory: new MockMemory({ storage }),
    });
    const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    onTestFinished(() => mastra.shutdown());
    const thread = { threadId: 'remote-thread', resourceId: 'user' };
    const live = await observer.subscribeToThread(agent, thread, pubsub);
    onTestFinished(() => live.unsubscribe());
    let liveText = '';
    const liveDone = (async () => {
      for await (const part of live.stream) {
        if (part.type === 'text-delta') liveText += part.payload.text;
      }
    })();
    const output = await agent.stream('hello', { memory: { thread: thread.threadId, resource: thread.resourceId } });
    const producerDone = (async () => {
      for await (const _part of output.fullStream) {
        // Drain the producer while the model waits for the reconnect.
      }
    })();
    await vi.waitFor(() => expect(liveText).toBe('before '));

    const reconnect = await observer.subscribeToThread(
      agent,
      { ...thread, withInitialHistory: true, withRunStatus: true },
      pubsub,
    );
    onTestFinished(() => reconnect.unsubscribe());
    let reconnectedText = '';
    const reconnectDone = (async () => {
      for await (const part of reconnect.stream) {
        if (part.type === 'thread-history') expect(part.payload.messages).toEqual([]);
        if (part.type === 'text-delta') reconnectedText += part.payload.text;
        if (part.type === 'thread-run-status') break;
      }
      reconnect.unsubscribe();
    })();
    release();
    await producerDone;
    await reconnectDone;
    live.unsubscribe();
    await liveDone;

    expect(liveText).toBe('before after');
    expect(reconnectedText).toBe(liveText);
  });
});

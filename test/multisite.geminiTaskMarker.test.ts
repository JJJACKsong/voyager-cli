import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runAsk, type AskInput } from '../plugins/ask/run';
import { sitesPlugin } from '../plugins/sites/index';
import { parse, WAIT_OPTIONS } from '../src/cli/args';
import type { JobContext, ForegroundContext } from '../src/plugins/api';
import { failure } from '../src/util/errors';
import { sha256Hex } from '../src/util/hash';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => undefined) }));

const foreground: ForegroundContext = {
  cwd: '/',
  stagingDir: async () => '',
  note: () => {},
  lastConversation: async () => undefined,
};
async function prepare(...args: string[]) {
  const def = sitesPlugin.commands.gemini;
  return def.prepare(foreground, parse([...args, 'original'], { ...WAIT_OPTIONS, ...def.options }));
}

const marker = 'DONE-TEST-A';
const conversationId = 'test-conversation';
const url = 'https://gemini.google.com/app/' + conversationId;
const task: AskInput = { site: 'gemini', mode: 'task', prompt: 'original', keepTab: true };
const answer = (turnKey: string, markdown: string) => ({
  turnKey,
  markdown,
  textSha256: sha256Hex(markdown),
  files: [],
});
const previous = answer('previous:assistant', 'Previous reply');
const first = answer('real:assistant', 'START-TEST-A');
const final = answer('end:assistant', 'Final result. ' + marker);
const busy = failure('unverified', 'still writing', { reason: 'still-generating' });

let outputDir: string | undefined;
afterEach(async () => {
  if (outputDir) await rm(outputDir, { force: true, recursive: true });
  outputDir = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function scenario(
  latest: (typeof first | Error)[],
  {
    userTurnKey = 'gemini-user-0',
    existing = false,
    ephemeral = false,
    waitKey = first.turnKey,
    visible = false,
  } = {},
) {
  outputDir = await mkdtemp(join(tmpdir(), 'voyager-task-'));
  const calls = vi.fn(async (op: string, params: Record<string, unknown>) => {
    if (op === 'conversation.open')
      return {
        url,
        tabId: 1,
        ready: {
          url,
          conversationId: existing ? conversationId : null,
          loggedIn: true,
          mode: existing ? 'chat' : 'task',
          evidence: { modeSwitcherPresent: visible },
        },
      };
    if (op === 'composer.send') return { conversationId, url, userTurnKey, ephemeral };
    if (op === 'turns.waitReply') {
      expect(params.afterUserTurnKey).toBe(userTurnKey);
      return { assistantTurnKey: waitKey, status: 'complete', elapsedMs: 10, evidence: {} };
    }
    if (op === 'turns.read') {
      expect(params.conversationId).toBe(conversationId);
      if (params.assistantTurnKey === first.turnKey) return first;
      if (params.latest) {
        const item = latest.shift();
        if (item instanceof Error) throw item;
        if (item) return item;
      }
    }
    throw new Error('Unexpected op: ' + op);
  });
  const ctx = {
    ops: { call: calls, exclusive: (work: () => Promise<unknown>) => work() },
    log: { info: vi.fn(), warn: vi.fn() },
    signal: new AbortController().signal,
    checkpoint: vi.fn(),
    outputDir,
  } as unknown as JobContext;
  return {
    run: (input: AskInput) => runAsk(ctx, { ...input, keepTab: true }),
    ops: (name: string) =>
      calls.mock.calls.filter(([op]) => op === name).map(([, params]) => params),
  };
}

describe('Gemini Task turn identity', () => {
  it.each(['gemini-user-0', 'different:user'])(
    'uses the assistant key from waitReply for %s',
    async (userTurnKey) => {
      const s = await scenario([first, busy, busy, final, final, final], { userTurnKey });
      const job = await s.run(task);
      expect(job.data.response).toMatchObject({ markdown: final.markdown });
      expect(s.ops('composer.send')).toEqual([{ text: 'original' }]);
      expect(s.ops('turns.waitReply')).toHaveLength(1);
      expect(s.ops('turns.read')).toContainEqual({
        conversationId,
        assistantTurnKey: first.turnKey,
      });
      expect(delay).toHaveBeenCalledTimes(5);
    },
  );

  it('does not expand unmarked latest reads to another user index', async () => {
    const s = await scenario([], { userTurnKey: 'gemini-user-1' });
    const job = await s.run(task);
    expect(job.data.response).toMatchObject({ markdown: first.markdown });
    expect(s.ops('turns.read')).toEqual([{ conversationId, assistantTurnKey: first.turnKey }]);
  });
});

describe('explicit Gemini Task final marker', () => {
  it('never reopens an ephemeral ID for marker verification', async () => {
    const s = await scenario([], { ephemeral: true });
    await expect(s.run({ ...task, expectMarker: marker })).rejects.toMatchObject({
      code: 'unverified',
    });
    expect(s.ops('composer.send')).toHaveLength(1);
    expect(s.ops('conversation.open')).toHaveLength(1);
    expect(s.ops('turns.waitReply')).toHaveLength(0);
  });

  it('fails closed if a supposedly new marked Task has a later user index', async () => {
    const s = await scenario([final, final, final], { userTurnKey: 'gemini-user-1' });
    await expect(s.run({ ...task, expectMarker: marker })).rejects.toMatchObject({
      code: 'unverified',
    });
    expect(s.ops('composer.send')).toHaveLength(1);
    expect(s.ops('turns.read')).toHaveLength(0);
  });

  it('keeps the prompt unchanged and observes the marker only in a stable latest reply', async () => {
    const input = await prepare('--mode', 'task', '--expect-marker', marker);
    expect(input).toMatchObject({ site: 'gemini', expectMarker: marker, prompt: 'original' });
    const interim = answer('progress:assistant', 'Working');
    const s = await scenario([first, first, first, final, interim, interim, final, final, final]);
    const result = await s.run(input);
    expect(result.data.response).toMatchObject({ markdown: final.markdown });
    expect(s.ops('composer.send')).toEqual([{ text: 'original' }]);
    expect(s.ops('turns.read').filter((p) => p.latest)).toHaveLength(9);
  });

  it.each([true, false])(
    'checks pre-send baseline and continues the original Task (explicit mode %s)',
    async (explicit) => {
      const input = await prepare(
        '--chat',
        url,
        '--expect-marker',
        marker,
        ...(explicit ? ['--mode', 'task'] : []),
      );
      const s = await scenario([previous, first, busy, final, final, final], {
        existing: true,
        userTurnKey: 'gemini-user-1',
      });
      const result = await s.run(input);
      expect(result.data.response).toMatchObject({ markdown: final.markdown });
      expect(result.data.mode).toMatchObject({ observed: 'unknown' });
      expect(s.ops('composer.send')).toEqual([{ text: 'original', expect: { conversationId } }]);
      expect(s.ops('conversation.ready')).toHaveLength(0);
    },
  );

  it('rejects an old marker before dispatch and never uses a previous assistant as the new anchor', async () => {
    const s = await scenario([final, previous], { existing: true, waitKey: previous.turnKey });
    const input = { ...task, conversationId, expectMarker: marker };
    await expect(s.run(input)).rejects.toMatchObject({ code: 'bad-request' });
    expect(s.ops('composer.send')).toHaveLength(0);
    await expect(s.run(input)).rejects.toMatchObject({ code: 'unverified' });
    expect(s.ops('composer.send')).toHaveLength(1);
  });

  it('fails closed on an identified ordinary chat', async () => {
    const s = await scenario([], { existing: true, visible: true });
    await expect(s.run({ ...task, conversationId, expectMarker: marker })).rejects.toMatchObject({
      code: 'mode-unavailable',
    });
    expect(s.ops('composer.send')).toHaveLength(0);
  });

  it('does not save or resend after a long pause without the marker', async () => {
    const s = await scenario([first, first, first]);
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.mocked(delay).mockImplementationOnce(async () => {
      now += 21 * 60_000;
    });
    await expect(s.run({ ...task, expectMarker: marker })).rejects.toMatchObject({
      code: 'reply-stalled',
    });
    expect(s.ops('composer.send')).toHaveLength(1);
    expect(s.ops('files.download')).toHaveLength(0);
  });

  it.each([
    ['--site', 'chatgpt'],
    ['--site', 'gemini'],
    ['--mode', 'chat'],
    ['--site', 'flow', '--mode', 'task'],
    ['--chat', url, '--mode', 'chat'],
    ['--mode', 'task', '--temp'],
  ])('rejects incompatible flags %s %s', async (...args) => {
    await expect(prepare(...args, '--expect-marker', marker)).rejects.toThrow();
  });
  it('requires Task mode for a new conversation', async () => {
    await expect(prepare('--expect-marker', marker)).rejects.toMatchObject({ code: 'bad-request' });
  });
  it('rejects a blank marker', async () => {
    await expect(prepare('--mode', 'task', '--expect-marker', '  ')).rejects.toThrow();
  });
});

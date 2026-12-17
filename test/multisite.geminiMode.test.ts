/**
 * Unit and integration tests for Gemini default-to-Chat mode reporting,
 * explicit `--mode task` switching, and `--temp` compatibility checks.
 */
import {
  BRIDGE_PATHS,
  bridgePath,
  type JobSubmitResponse,
  type StatusResponse,
} from '@voyager-crew/bridge-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GeminiVerification } from '../plugins/ask/geminiVerification';
import { askPlugin, type AskInput } from '../plugins/ask/index';
import { presentResponse } from '../plugins/shared/response';
import { sitesPlugin } from '../plugins/sites/index';
import { parse, WAIT_OPTIONS } from '../src/cli/args';
import type { JobDetail } from '../src/jobs/jobStore';
import type { ForegroundContext } from '../src/plugins/api';
import { sha256Hex } from '../src/util/hash';
import { FakeExtension, OpError, pairFake } from './helpers/fakeExtension';
import { createMultiSiteHandlers, defaultMultiSites } from './helpers/multiSiteFake';
import { data, startTestServer, until, type TestServer } from './helpers/server';

let t: TestServer | undefined;
let fake: FakeExtension | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await fake?.stop();
  await t?.close();
  fake = undefined;
  t = undefined;
});

function fg(): ForegroundContext {
  return {
    cwd: '/',
    stagingDir: () => Promise.reject(new Error('no staging in this test')),
    note: () => {},
    lastConversation: async () => undefined,
  };
}

function prepareGemini(argv: string[]): Promise<AskInput> {
  const def = sitesPlugin.commands.gemini;
  return def.prepare(fg(), parse(argv, { ...WAIT_OPTIONS, ...def.options }));
}

function prepareAsk(argv: string[]): Promise<AskInput> {
  const def = askPlugin.commands.ask;
  return def.prepare(fg(), parse(argv, { ...WAIT_OPTIONS, ...def.options }));
}

async function setupMultiSite() {
  t = await startTestServer();
  const { handlers } = createMultiSiteHandlers();
  fake = new FakeExtension(t.port, handlers);
  fake.sites = defaultMultiSites();
  await pairFake(fake, t.cli);
  fake.start();
  await until(async () => {
    const status = data<StatusResponse>(await t!.cli('GET', BRIDGE_PATHS.status));
    return status.extension.sites !== undefined;
  });
  return { t, fake };
}

async function submitAndFinish(
  server: TestServer,
  plugin: string,
  command: string,
  input: unknown,
): Promise<JobDetail> {
  const res = await server.cli('POST', BRIDGE_PATHS.jobs, { plugin, command, input });
  const { jobId } = data<JobSubmitResponse>(res);
  let job: JobDetail | undefined;
  await until(async () => {
    job = data<JobDetail>(await server.cli('GET', bridgePath.job(jobId)));
    return ['succeeded', 'failed', 'cancelled', 'needs-user', 'detached'].includes(job.status);
  }, 8_000);
  if (!job) throw new Error('job did not finish');
  return job;
}

describe('Gemini mode selection and reporting', () => {
  it('defaults new Gemini asks to chat mode with clean mode reporting and no warning', async () => {
    const { t, fake } = await setupMultiSite();
    const input = await prepareGemini(['--model', '4-hydrogen', 'Explain a concept']);
    const job = await submitAndFinish(t, 'sites', 'gemini', input);

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      requested: 'chat',
      observed: 'chat',
    });
    expect(fake.tasks.map((task) => task.op)).not.toContain('conversation.ready');
    const select = fake.tasks.find((task) => task.op === 'model.select');
    expect(select?.params).toMatchObject({
      target: { mode: 'chat', model: '4-hydrogen' },
    });
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });

  it('switches back to chat mode when a new Gemini page opens in task mode and --mode is omitted', async () => {
    const { t, fake } = await setupMultiSite();
    const baseOpen = fake.handlers['conversation.open']!;
    fake.handlers['conversation.open'] = async (params, task, tools) => {
      const opened = (await baseOpen(params, task, tools)) as Record<string, unknown>;
      return {
        ...opened,
        ready: {
          ...(opened.ready as Record<string, unknown>),
          mode: 'task',
        },
      };
    };

    const job = await submitAndFinish(
      t,
      'sites',
      'gemini',
      await prepareGemini(['Default chat ask']),
    );

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      requested: 'chat',
      observed: 'chat',
    });
    const readyTask = fake.tasks.find((task) => task.op === 'conversation.ready');
    expect(readyTask?.params).toEqual({ ensureMode: 'chat' });
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });

  it('switches to and reports task mode when --mode task is explicitly passed', async () => {
    const { t, fake } = await setupMultiSite();
    const job = await submitAndFinish(
      t,
      'sites',
      'gemini',
      await prepareGemini(['--model', '4-hydrogen', '--mode', 'task', 'Plan a refactor']),
    );

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      requested: 'task',
      observed: 'task',
    });
    const readyTask = fake.tasks.find((task) => task.op === 'conversation.ready');
    expect(readyTask?.params).toEqual({ ensureMode: 'task' });
    const select = fake.tasks.find((task) => task.op === 'model.select');
    expect(select?.params).toMatchObject({
      target: { mode: 'task', model: '4-hydrogen' },
    });
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });

  it('runs --temp without --mode cleanly in chat mode with no fallback warning', async () => {
    const { t, fake } = await setupMultiSite();
    const job = await submitAndFinish(
      t,
      'sites',
      'gemini',
      await prepareGemini(['--temp', 'Quick private question']),
    );

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      requested: 'chat',
      observed: 'chat',
    });
    expect(fake.tasks.map((task) => task.op)).not.toContain('conversation.ready');
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });

  it('fails fast with mode-unavailable when --mode task and --temp are combined on Gemini', async () => {
    await expect(prepareGemini(['--temp', '--mode', 'task', 'hi'])).rejects.toMatchObject({
      code: 'mode-unavailable',
      message: 'Gemini Temporary Chat does not support task mode.',
    });

    const { t, fake } = await setupMultiSite();
    const job = await submitAndFinish(t, 'sites', 'gemini', {
      site: 'gemini',
      tempChat: true,
      mode: 'task',
      prompt: 'hi',
      keepTab: false,
    });
    expect(job.status).toBe('needs-user');
    expect(job.error).toMatchObject({
      code: 'mode-unavailable',
      message: 'Gemini Temporary Chat does not support task mode.',
    });
    expect(fake.tasks).toEqual([]);
  });

  it('records explicit --mode chat cleanly with no warning', async () => {
    const { t, fake } = await setupMultiSite();
    const job = await submitAndFinish(
      t,
      'sites',
      'gemini',
      await prepareGemini(['--mode', 'chat', 'Casual chat']),
    );

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      requested: 'chat',
      observed: 'chat',
    });
    expect(fake.tasks.map((task) => task.op)).not.toContain('conversation.ready');
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });

  it.each([
    ['chat', { modeSwitcherPresent: true }, 'chat'],
    ['chat', {}, 'unknown'],
    ['chat', { modeSwitcherPresent: false }, 'unknown'],
    ['task', {}, 'task'],
  ] as const)('reports existing Gemini %s with %j as %s', async (mode, evidence, observed) => {
    const { t, fake } = await setupMultiSite();
    const open = fake.handlers['conversation.open']!;
    fake.handlers['conversation.open'] = async (...args) => {
      const opened = (await open(...args)) as { ready: object };
      return { ...opened, ready: { ...opened.ready, mode, evidence } };
    };
    fake.handlers['composer.send'] = () => ({
      conversationId: 'existing-1',
      userTurnKey: 'second:user',
      url: 'https://gemini.google.com/app/existing-1',
    });
    const job = await submitAndFinish(
      t,
      'sites',
      'gemini',
      await prepareGemini(['--chat', 'https://gemini.google.com/app/existing-1', 'Follow up']),
    );

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({ observed });
    expect(fake.tasks.filter((t) => t.op === 'conversation.ready')).toHaveLength(0);
    expect(fake.tasks.find((t) => t.op === 'turns.read')?.params).toEqual({
      conversationId: 'existing-1',
      assistantTurnKey: 'a-1',
    });
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });

  it('keeps ChatGPT output free of mode metadata', async () => {
    const { t } = await setupMultiSite();
    const job = await submitAndFinish(t, 'ask', 'ask', await prepareAsk(['Hello ChatGPT']));

    expect(job.status).toBe('succeeded');
    expect(job.result).not.toHaveProperty('mode');
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });
});

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => undefined) }));

const taskInput = { site: 'gemini', mode: 'task', prompt: 'Plan', keepTab: false };
const missingSwitch = () =>
  new OpError('mode-unavailable', 'Gemini task mode switch was not found.', {
    mode: 'chat',
    target: 'task',
  });

describe('Gemini Task hydration and multi-message replies', () => {
  it('rechecks a missing switch on the same tab before a single send', async () => {
    const { t, fake } = await setupMultiSite();
    const ready = fake.handlers['conversation.ready']!;
    let attempts = 0;
    fake.handlers['conversation.ready'] = (...args) => {
      if (++attempts === 1) throw missingSwitch();
      return ready(...args);
    };
    const job = await submitAndFinish(t, 'sites', 'gemini', taskInput);
    expect(job.status).toBe('succeeded');
    expect(fake.tasks.map((t) => t.op)).toEqual([
      'conversation.open',
      'conversation.ready',
      'conversation.ready',
      'composer.send',
      'turns.waitReply',
      'turns.read',
      'conversation.close',
    ]);
  });

  it.each(['missing', 'not-confirmed', 'wrong-mode'])('does not send if %s', async (reason) => {
    const { t, fake } = await setupMultiSite();
    const ready = fake.handlers['conversation.ready']!;
    fake.handlers['conversation.ready'] = (_, task, tools) => {
      if (reason === 'missing') throw missingSwitch();
      if (reason === 'not-confirmed') throw new OpError('mode-unavailable', 'not confirmed');
      return ready({ ensureMode: 'chat' }, task, tools);
    };
    const job = await submitAndFinish(t, 'sites', 'gemini', taskInput);
    expect(job.error?.code).toBe('mode-unavailable');
    expect(fake.tasks.filter((t) => t.op === 'conversation.ready')).toHaveLength(
      reason === 'missing' ? 2 : 1,
    );
    expect(fake.tasks.some((t) => t.op === 'composer.send')).toBe(false);
  });

  const conversationId = 'new-task';
  const sent = {
    conversationId,
    userTurnKey: 'exchange:user',
    url: 'https://gemini.google.com/app/new-task',
  };
  const answer = (turnKey: string, markdown: string) => ({
    turnKey,
    markdown,
    textSha256: sha256Hex(markdown),
    files: [],
  });
  const first = answer('exchange:assistant', 'Starting the agents');
  const pageTimeout = () =>
    new OpError('timeout', 'page wait elapsed', {
      conversationId,
      phase: 'thinking',
      textLength: 111,
    });

  it('opens the sent conversation in the same job and issues fresh passive reads on its new tab', async () => {
    vi.spyOn(GeminiVerification.prototype, 'due').mockReturnValueOnce(true);
    const { t, fake } = await setupMultiSite();
    const open = fake.handlers['conversation.open']!;
    let tabId = 6;
    fake.handlers['conversation.open'] = async (...args) => ({
      ...((await open(...args)) as object),
      tabId: ++tabId,
    });
    fake.handlers['composer.send'] = () => ({ ...sent, userTurnKey: 'gemini-user-0' });
    fake.handlers['turns.waitReply'] = () => ({
      assistantTurnKey: first.turnKey,
      status: 'complete',
      elapsedMs: 20_000,
      evidence: {},
    });
    const last = answer('final:assistant', 'Final END-123');
    fake.handlers['turns.read'] = () => (tabId === 7 ? first : last);
    const job = await submitAndFinish(t, 'sites', 'gemini', {
      ...taskInput,
      expectMarker: 'END-123',
    });
    expect(job.status).toBe('succeeded');
    expect(job.result?.response).toMatchObject({ markdown: last.markdown });
    expect(new Set(fake.tasks.map((t) => t.jobId))).toEqual(new Set([job.jobId]));
    expect(new Set(fake.tasks.map((t) => t.taskId)).size).toBe(fake.tasks.length);
    expect(fake.tasks.filter((t) => t.op === 'turns.read').map((t) => t.params)).toEqual(
      Array(4).fill({ conversationId, latest: true }),
    );
    expect(fake.tasks.filter((t) => t.op === 'conversation.close').map((t) => t.params)).toEqual([
      { tabId: 8 },
      { tabId: 7 },
    ]);
    expect(fake.tasks.filter((t) => t.op === 'composer.send')).toHaveLength(1);
    expect(fake.protocolErrors).toEqual([]);
  });

  it('follows a temporary user key through a page timeout and a marker-gated final read', async () => {
    const { t, fake } = await setupMultiSite();
    const userTurnKey = 'gemini-user-0';
    fake.handlers['composer.send'] = () => ({ ...sent, userTurnKey });
    fake.handlers['turns.waitReply'] = () => {
      throw pageTimeout();
    };
    const last = answer('final:assistant', 'Result: END-TEST-A');
    fake.handlers['turns.read'] = (p) => {
      const params = p as { assistantTurnKey?: string; latest?: boolean };
      if (params.latest) return last;
      if (params.assistantTurnKey === userTurnKey) return first;
      throw new OpError('selector-missing');
    };
    const input = await prepareGemini([
      '--mode',
      'task',
      '--expect-marker',
      'END-TEST-A',
      'Original',
    ]);
    const job = await submitAndFinish(t, 'sites', 'gemini', input);
    expect(job.status).toBe('succeeded');
    expect(job.result?.response).toMatchObject({ markdown: last.markdown });
    expect(job.checkpoints.read).toMatchObject({ assistantTurnKey: last.turnKey });
    expect(fake.tasks.filter((t) => t.op === 'composer.send').map((t) => t.params)).toEqual([
      { text: 'Original' },
    ]);
    expect(fake.protocolErrors).toEqual([]);
  });

  it('rechecks even a completed first message when the last reply advances', async () => {
    const { t, fake } = await setupMultiSite();
    fake.handlers['composer.send'] = () => sent;
    fake.handlers['turns.waitReply'] = () => ({
      assistantTurnKey: first.turnKey,
      status: 'complete',
      elapsedMs: 50,
      evidence: {},
    });
    let latest = 0;
    fake.handlers['turns.read'] = (p) => {
      if (!(p as { latest?: boolean }).latest || ++latest === 1) return first;
      return answer('final:assistant', 'Finished');
    };
    const job = await submitAndFinish(t, 'sites', 'gemini', taskInput);
    expect(job.status).toBe('succeeded');
    expect(job.checkpoints.read).toMatchObject({ assistantTurnKey: 'final:assistant' });
    expect(job.result?.response).toMatchObject({ markdown: 'Finished' });
    expect(fake.tasks.filter((t) => t.op === 'composer.send')).toHaveLength(1);
  });

  it('does not fall back to the last message of an existing Task on timeout', async () => {
    const { t, fake } = await setupMultiSite();
    const open = fake.handlers['conversation.open']!;
    fake.handlers['conversation.open'] = async (...args) => {
      const opened = (await open(...args)) as { ready: object };
      return { ...opened, ready: { ...opened.ready, mode: 'task' } };
    };
    fake.handlers['composer.send'] = () => sent;
    fake.handlers['turns.waitReply'] = () => {
      throw pageTimeout();
    };
    const job = await submitAndFinish(t, 'sites', 'gemini', { ...taskInput, conversationId });
    expect(job.error?.code).toBe('timeout');
    expect(fake.tasks.filter((t) => t.op === 'composer.send')).toHaveLength(1);
    expect(fake.tasks.some((t) => t.op === 'turns.read')).toBe(false);
  });

  it('waits past progress, active generation and changing latest text, then saves the stable last reply', async () => {
    const { t, fake } = await setupMultiSite();
    fake.handlers['composer.send'] = () => sent;
    let waits = 0;
    fake.handlers['turns.waitReply'] = () => {
      if (++waits > 4) throw new OpError('reply-failed');
      throw pageTimeout();
    };
    let latest = 0;
    fake.handlers['turns.read'] = (p) => {
      if ((p as { assistantTurnKey?: string }).assistantTurnKey === first.turnKey) return first;
      latest++;
      if (latest === 1) return first;
      if (latest === 2) throw new OpError('unverified', 'busy', { reason: 'still-generating' });
      if (latest === 3) return answer('last:assistant', 'Working');
      return answer('last:assistant', 'Finished');
    };
    const job = await submitAndFinish(t, 'sites', 'gemini', taskInput);
    expect(job.status).toBe('succeeded');
    expect(job.result?.response).toMatchObject({ markdown: 'Finished' });
    expect(job.checkpoints.read).toMatchObject({ assistantTurnKey: 'last:assistant' });
    expect(latest).toBe(7);
    expect(waits).toBe(4);
    for (const task of fake.tasks.filter((t) => t.op === 'turns.waitReply')) {
      expect(task.params).toMatchObject({
        conversationId,
        afterUserTurnKey: sent.userTurnKey,
        timeoutMs: 60_000,
      });
    }
    expect(fake.tasks.filter((t) => t.op === 'composer.send')).toHaveLength(1);
  });

  it.each(['transport', 'route', 'wrong-anchor', 'first-only', 'cancelled'])(
    'never saves or resends on %s',
    async (reason) => {
      const { t, fake } = await setupMultiSite();
      fake.handlers['composer.send'] = () => sent;
      let waits = 0;
      fake.handlers['turns.waitReply'] = () => {
        if (++waits > 1 || reason === 'transport') throw new OpError('timeout');
        if (reason === 'cancelled') throw new OpError('cancelled');
        throw pageTimeout();
      };
      fake.handlers['turns.read'] = () => {
        if (reason === 'route') throw new OpError('unverified', 'another conversation');
        if (reason === 'first-only') return first;
        return answer('old:assistant', 'Old');
      };
      const job = await submitAndFinish(t, 'sites', 'gemini', taskInput);
      expect(job.status).not.toBe('succeeded');
      expect(job.checkpoints.read).toBeUndefined();
      expect(fake.tasks.filter((t) => t.op === 'composer.send')).toHaveLength(1);
      expect(fake.tasks.some((t) => t.op === 'files.download')).toBe(false);
      if (reason === 'transport' || reason === 'cancelled') {
        expect(fake.tasks.some((t) => t.op === 'turns.read')).toBe(false);
      }
    },
  );
});

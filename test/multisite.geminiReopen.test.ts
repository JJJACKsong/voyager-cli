import type { TurnsReadResult } from '@voyager-crew/bridge-protocol';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runAsk, type AskInput } from '../plugins/ask/run';
import type { JobContext } from '../src/plugins/api';
import { failure } from '../src/util/errors';
import { sha256Hex } from '../src/util/hash';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));

const marker = 'UNIQUE-FINAL-123';
const conversationId = 'conversation-123';
const url = 'https://gemini.google.com/app/' + conversationId;
const task: AskInput = {
  site: 'gemini',
  mode: 'task',
  prompt: 'private task',
  expectMarker: marker,
  keepTab: false,
};
function answer(turnKey: string, markdown: string): TurnsReadResult {
  return { turnKey, markdown, textSha256: sha256Hex(markdown), files: [] };
}
const old = answer('old:assistant', 'previous answer');
const progress = answer('first:assistant', 'private progress');
const final = answer('final:assistant', 'private result ' + marker);
const busy = failure('unverified', 'still generating', { reason: 'still-generating' });
const file = { kind: 'button', controlRef: 'btn:0', label: 'report.pdf' } as const;

let outputDir: string | undefined;
afterEach(async () => {
  if (outputDir) await rm(outputDir, { recursive: true, force: true });
  outputDir = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function setup(
  read: (tab: number, sample: number, time: number) => TurnsReadResult,
  { wrong = false, failOpen = false, waitTimeout = false } = {},
) {
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.mocked(delay).mockImplementation(async (ms) => {
    now += Number(ms);
  });
  outputDir = await mkdtemp(join(tmpdir(), 'voyager-reopen-'));
  const log = vi.fn();
  const controller = new AbortController();
  const operations: { op: string; params: Record<string, unknown>; time: number; tab: number }[] =
    [];
  let sent = false;
  let count = 0;
  let owner = 0;
  let sample = 0;
  const call = async (op: string, params: Record<string, unknown>) => {
    operations.push({ op, params, time: now, tab: owner });
    if (operations.length > 500) throw new Error('loop');
    if (op === 'conversation.open') {
      owner = ++count;
      sample = 0;
      if (sent && failOpen) throw failure('selector-missing', 'open failed', { tabId: owner });
      return {
        tabId: owner,
        url,
        ready: {
          url,
          conversationId: sent && wrong ? 'other' : (params.conversationId ?? null),
          loggedIn: true,
          mode: 'task',
          evidence: {},
        },
      };
    }
    if (op === 'conversation.close') {
      if (owner === params.tabId) owner = 0;
      return { closed: true };
    }
    if (op === 'composer.send') {
      sent = true;
      return { conversationId, url, userTurnKey: 'gemini-user-0' };
    }
    if (op === 'turns.waitReply') {
      now += waitTimeout ? 60_000 : 20_000;
      if (waitTimeout)
        throw failure('timeout', 'page wait', { conversationId, textLength: 0, phase: 'thinking' });
      return {
        assistantTurnKey: progress.turnKey,
        status: 'complete',
        elapsedMs: now,
        evidence: {},
      };
    }
    if (op === 'turns.read') {
      expect(params).toEqual({ conversationId, latest: true });
      if (!sent) return old;
      if (!owner) throw new Error('read after close');
      return read(owner, ++sample, now);
    }
    if (op === 'files.download') {
      if (owner !== 2) throw new Error('lost the file tab');
      return {
        blobId: 'blob-1',
        name: file.label,
        sha256: 'a'.repeat(64),
        mime: 'application/pdf',
        size: 12,
      };
    }
    throw new Error('unexpected op ' + op);
  };
  const ctx = {
    outputDir,
    signal: controller.signal,
    checkpoint: vi.fn(),
    log: { info: log, warn: log },
    ops: { call, exclusive: (work: () => Promise<unknown>) => work() },
    blobs: {
      save: async () => ({ name: file.label, path: 'saved', size: 12, sha256: 'a'.repeat(64) }),
    },
  } as unknown as JobContext;
  const ops = (name: string) => operations.filter((o) => o.op === name);
  return {
    run: (input: AskInput = task) => runAsk(ctx, input),
    controller,
    log,
    ops,
    closed: () => ops('conversation.close').map((o) => o.params.tabId),
  };
}

describe('marker-only Gemini Task refresh', () => {
  it.each(['progress', 'busy', 'timeout'])(
    'reads the final reply in a new tab after %s, including its files',
    async (reason) => {
      const s = await setup(
        (tab, sample) => {
          if (tab === 1) {
            if (reason === 'busy') throw busy;
            return progress;
          }
          // The final file hydrates after the first sample. Restart sampling.
          if (sample === 1) return final;
          return { ...final, files: [file] };
        },
        { waitTimeout: reason === 'timeout' },
      );
      const result = await s.run();
      expect(result.data.response).toMatchObject({ markdown: final.markdown });
      expect(result.data.files).toMatchObject([{ name: file.label }]);
      expect(s.ops('composer.send')).toHaveLength(1);
      expect(s.ops('turns.waitReply')).toHaveLength(1);
      const opens = s.ops('conversation.open');
      expect(opens).toHaveLength(2);
      expect(opens[1].time).toBeGreaterThanOrEqual(45_000);
      expect(opens[1].params).toEqual({ site: 'gemini', conversationId });
      const reads = s.ops('turns.read').filter((o) => o.tab === 2);
      expect(reads).toHaveLength(5);
      expect(reads[4].time - reads[2].time).toBe(15_000);
      expect(s.ops('files.download')).toMatchObject([
        { tab: 2, params: { assistantTurnKey: final.turnKey, conversationId, candidate: file } },
      ]);
      expect(s.closed()).toEqual([2, 1]);
      const logs = JSON.stringify(s.log.mock.calls);
      expect(logs).toContain('verified');
      expect(logs).not.toContain(marker);
      expect(logs).not.toContain('private');
    },
  );

  it('limits reopens, stays on the newest tab, and only keeps the requested original', async () => {
    const s = await setup((tab, _, time) => {
      if (tab === 3 && time > 300_000) return final;
      throw busy;
    });
    const result = await s.run({ ...task, keepTab: true, gemId: 'g-1' });
    expect(result.data.response).toMatchObject({ markdown: final.markdown });
    const opens = s.ops('conversation.open');
    expect(opens).toHaveLength(3);
    expect(opens[2].time - opens[1].time).toBeGreaterThanOrEqual(90_000);
    expect(opens[2].params).toEqual({ site: 'gemini', conversationId, gemId: 'g-1' });
    expect(s.closed()).toEqual([2, 3]);
    expect(s.ops('composer.send')).toHaveLength(1);
  });

  it.each(['wrong-conversation', 'prior-turn', 'open-failed', 'cancelled'])(
    'cleans up and does not save or retry on %s',
    async (reason) => {
      const s = await setup(
        (tab) => {
          if (tab === 1) return progress;
          if (reason === 'cancelled') throw failure('cancelled', 'cancelled');
          return { ...final, turnKey: old.turnKey };
        },
        { wrong: reason === 'wrong-conversation', failOpen: reason === 'open-failed' },
      );
      await expect(s.run({ ...task, conversationId })).rejects.toMatchObject({
        code:
          reason === 'open-failed'
            ? 'selector-missing'
            : reason === 'cancelled'
              ? 'cancelled'
              : 'unverified',
      });
      expect(s.closed()).toEqual([2, 1]);
      expect(s.ops('composer.send')).toHaveLength(1);
      expect(s.ops('files.download')).toHaveLength(0);
      expect(s.ops('conversation.open')).toHaveLength(2);
    },
  );

  it('waits past the previous reply while the reopened continuation loads', async () => {
    const s = await setup((tab, sample) => (tab === 1 || sample === 1 ? old : final));
    const result = await s.run({ ...task, conversationId });
    expect(result.data.response).toMatchObject({ markdown: final.markdown });
    expect(s.ops('turns.read').filter((op) => op.tab === 2)).toHaveLength(4);
    expect(s.ops('composer.send')).toHaveLength(1);
    expect(s.closed()).toEqual([2, 1]);
  });

  it('never opens a new tab without a marker', async () => {
    const s = await setup((_, __, time) => {
      if (time > 150_000) throw failure('cancelled', 'cancelled');
      throw busy;
    });
    await expect(s.run({ ...task, expectMarker: undefined })).rejects.toMatchObject({
      code: 'cancelled',
    });
    expect(s.ops('conversation.open')).toHaveLength(1);
    expect(s.closed()).toEqual([1]);
  });
});

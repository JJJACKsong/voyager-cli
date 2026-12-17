import {
  WAIT_REPLY_DEFAULT_STALL_MS,
  WAIT_REPLY_MAX_TIMEOUT_MS,
  type ComposerSendResult,
  type ConversationReadyResult,
  type TurnsReadResult,
} from '@voyager-crew/bridge-protocol';
import { setTimeout as delay } from 'node:timers/promises';

import type { JobContext } from '../../src/plugins/api';
import { failure, toBridgeError } from '../../src/util/errors';
import type { GeminiVerification, PendingCheck } from './geminiVerification';
import type { AskInput } from './run';

/** The segmented control can mount later than the composer. Only retry a missing
 * control on a new page, never an unconfirmed click or an existing chat. */
export async function ensureNewTask(ctx: JobContext): Promise<ConversationReadyResult> {
  const ensure = () => ctx.ops.call('conversation.ready', { ensureMode: 'task' });
  try {
    return await ensure();
  } catch (thrown) {
    const error = toBridgeError(thrown);
    if (
      error.code !== 'mode-unavailable' ||
      !error.message.endsWith('Gemini task mode switch was not found.') ||
      error.details?.target !== 'task'
    )
      throw thrown;
    ctx.log.info('Gemini Task switch is not ready; checking once more before sending');
    return ensure();
  }
}

const SLICE_MS = 60_000;
const SAMPLE_MS = 7_500;

function sameReply(a: TurnsReadResult, b: TurnsReadResult): boolean {
  return (
    a.turnKey === b.turnKey &&
    a.textSha256 === b.textSha256 &&
    a.markdown === b.markdown &&
    JSON.stringify(a.files) === JSON.stringify(b.files)
  );
}

async function stableLatest(ctx: JobContext, conversationId: string, candidate: TurnsReadResult) {
  // A pause between agent updates can look complete. The bridge checks the
  // stop button on each read, so sample again across a full progress interval.
  for (let i = 0; i < 2; i++) {
    await delay(SAMPLE_MS, undefined, { signal: ctx.signal });
    const latest = await ctx.ops.call('turns.read', { conversationId, latest: true });
    if (!sameReply(candidate, latest)) return false;
  }
  return true;
}

function uncertain(conversationId: string) {
  return failure(
    'unverified',
    'Gemini Task was sent but the final reply could not be verified. Do not resend; read the conversation.',
    { conversationId },
  );
}

export function parseTaskMarker(
  raw: unknown,
  input: Pick<AskInput, 'site' | 'mode' | 'conversationId' | 'tempChat'>,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim() || /[\r\n\0]/.test(raw)) {
    throw failure(
      'bad-request',
      '--expect-marker needs a non-empty, single-line final reply marker.',
    );
  }
  if (
    input.site !== 'gemini' ||
    input.tempChat ||
    input.mode === 'chat' ||
    (input.mode !== 'task' && !input.conversationId)
  ) {
    throw failure(
      'bad-request',
      '--expect-marker requires Gemini --mode task or an existing Gemini Task.',
    );
  }
  return raw;
}

type Baseline = Pick<TurnsReadResult, 'turnKey' | 'textSha256'>;

/** Capture the last reply before the only send. A reused marker cannot
 * distinguish the new reply from a restored tab or an old side panel. */
export async function taskBaseline(
  ctx: JobContext,
  input: AskInput,
  ready: ConversationReadyResult,
): Promise<Baseline | undefined> {
  if (input.expectMarker === undefined) return;
  const conversationId = input.conversationId;
  if ((conversationId ?? null) !== ready.conversationId) {
    throw failure('unverified', 'Gemini opened an unexpected conversation before sending.');
  }
  if (conversationId === undefined) return;
  const last = await ctx.ops.call('turns.read', { conversationId, latest: true });
  if (last.markdown.includes(input.expectMarker)) {
    throw failure(
      'bad-request',
      'The previous reply already contains this marker. Choose a unique marker before sending.',
    );
  }
  return { turnKey: last.turnKey, textSha256: last.textSha256 };
}

/** Only a fresh, single-send Task or an explicit, baseline-checked marker
 * continuation may follow a later exchange. No operation here sends a prompt. */
export async function waitForTask(
  ctx: JobContext,
  sent: ComposerSendResult,
  input: AskInput,
  baseline?: Baseline,
  verification?: GeminiVerification,
) {
  const { conversationId, userTurnKey } = sent;
  const marker = input.expectMarker;
  // The bridge may report a placeholder ID. Never reopen it as a real chat.
  if (sent.ephemeral === true) throw uncertain(conversationId);
  if (input.conversationId !== undefined) {
    if (input.conversationId !== conversationId || !baseline || !marker) {
      throw uncertain(conversationId);
    }
  } else if (
    conversationId === 'gemini-temp' ||
    (/^gemini-user-\d+$/.test(userTurnKey) && userTurnKey !== 'gemini-user-0')
  ) {
    // A nonzero synthetic index contradicts the claimed fresh chat.
    throw uncertain(conversationId);
  }
  const start = Date.now();
  const deadline = start + WAIT_REPLY_MAX_TIMEOUT_MS;
  let unchangedSince = start;
  let previousLength: number | undefined;
  let previousCandidate: string | undefined;
  let sawLaterReply = false;
  let confirmedKey: string | undefined;
  let pause = false;
  let reopen = false;
  const pending = (reason: PendingCheck, length?: number) => {
    if (!verification || !marker) return;
    const elapsedMs = Date.now() - start;
    verification.observe(reason, elapsedMs, length);
    reopen = verification.due(elapsedMs);
  };

  while (Date.now() < deadline) {
    if (reopen && verification) {
      // Never handle an open failure as a transient read: the old document
      // can no longer be addressed reliably after an attempted second open.
      await verification.reopen(conversationId, input.gemId, Date.now() - start);
      reopen = false;
    } else if (pause) await delay(SAMPLE_MS, undefined, { signal: ctx.signal });
    pause = true;
    if (Date.now() >= deadline) break;
    // Once the first assistant is known, re-waiting would immediately report
    // the same progress message. Poll only the passive read, with a delay.
    if (!confirmedKey && !verification?.reopened) {
      try {
        const reply = await ctx.ops.call('turns.waitReply', {
          conversationId,
          afterUserTurnKey: userTurnKey,
          stopOnApproval: true,
          ...(input.autoConfirmResearch
            ? { autoConfirmResearch: true }
            : { timeoutMs: Math.min(SLICE_MS, Math.max(1, deadline - Date.now())) }),
        });
        confirmedKey = reply.assistantTurnKey;
        if (confirmedKey === baseline?.turnKey) throw uncertain(conversationId);
      } catch (thrown) {
        const { code, details } = toBridgeError(thrown);
        // Never repeat a research confirmation or treat a transport error as
        // an elapsed page wait.
        if (
          input.autoConfirmResearch ||
          code !== 'timeout' ||
          details?.conversationId !== conversationId ||
          typeof details.textLength !== 'number'
        )
          throw thrown;
        if (previousLength !== details.textLength) unchangedSince = Date.now();
        previousLength = details.textLength;
        if (
          !marker &&
          previousLength === 0 &&
          Date.now() - unchangedSince < WAIT_REPLY_DEFAULT_STALL_MS
        )
          continue;
      }
    }

    try {
      const candidate = await ctx.ops.call('turns.read', { conversationId, latest: true });
      const snapshot = JSON.stringify([candidate.turnKey, candidate.textSha256]);
      if (previousCandidate !== snapshot) unchangedSince = Date.now();
      previousCandidate = snapshot;
      if (Date.now() - unchangedSince >= WAIT_REPLY_DEFAULT_STALL_MS) {
        throw failure(
          'reply-stalled',
          'Gemini Task did not provide a verified final reply; do not resend.',
          { conversationId },
        );
      }
      if (marker !== undefined && !candidate.markdown.includes(marker)) {
        // A newly mounted continuation can still show the pre-send reply.
        // Give it time to hydrate, but never use it to satisfy the marker.
        pending('marker-missing', candidate.markdown.length);
        continue;
      }
      if (
        candidate.turnKey === baseline?.turnKey ||
        candidate.textSha256 === baseline?.textSha256
      ) {
        throw uncertain(conversationId);
      }

      // The reloaded document may not contain the transient progress exchange.
      // The sent ID, pre-send baseline and unique literal gate this path. All
      // three samples, including file handles, must come from the new tab.
      if (!verification?.reopened) {
        // Only a timed-out wait needs a lookup. Gemini also accepts the sent
        // user key to resolve a temporary gemini-user-0 to its first assistant.
        let firstKey = confirmedKey;
        let first: TurnsReadResult | undefined;
        if (!firstKey) {
          if (/^[^:]+:user$/.test(userTurnKey)) {
            firstKey = userTurnKey.replace(/:user$/, ':assistant');
          } else {
            first = await ctx.ops.call('turns.read', {
              conversationId,
              assistantTurnKey: userTurnKey,
            });
            firstKey = first.turnKey;
          }
        }
        if (firstKey === baseline?.turnKey) throw uncertain(conversationId);
        if (candidate.turnKey === firstKey) {
          if (sawLaterReply) throw uncertain(conversationId);
          if (!confirmedKey) {
            pending('not-mounted');
            continue;
          }
        } else {
          sawLaterReply = true;
          if (!/^[^:]+:assistant$/.test(candidate.turnKey)) throw uncertain(conversationId);
          first ??= await ctx.ops.call('turns.read', {
            conversationId,
            assistantTurnKey: firstKey,
          });
          if (
            first.turnKey !== firstKey ||
            first.textSha256 === baseline?.textSha256 ||
            !first.markdown.trim() ||
            !candidate.markdown.trim() ||
            candidate.textSha256 === first.textSha256
          ) {
            throw uncertain(conversationId);
          }
        }
      }
      if (!(await stableLatest(ctx, conversationId, candidate))) {
        pending('changed');
        continue;
      }
      verification?.observe('verified', Date.now() - start, candidate.markdown.length);
      return {
        read: candidate,
        assistantTurnKey: candidate.turnKey,
        elapsedMs: Date.now() - start,
      };
    } catch (thrown) {
      const { code, details } = toBridgeError(thrown);
      if (code === 'unverified' && details?.reason === 'still-generating') {
        unchangedSince = Date.now();
        pending('still-generating');
      } else if (verification && code === 'unverified' && details?.reason === 'empty-reply') {
        pending('empty-reply');
      } else if (verification && code === 'selector-missing') {
        pending('not-mounted');
      } else throw thrown;
    }
  }
  throw failure('timeout', 'Gemini Task did not finish in time; do not resend.', {
    conversationId,
  });
}

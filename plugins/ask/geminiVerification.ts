import type { JobContext } from '../../src/plugins/api';
import { failure } from '../../src/util/errors';
import { closeBridgeTab, openBridgeTab } from '../shared/response';

const FIRST_REOPEN_MS = 45_000;
const REOPEN_GAP_MS = 90_000;
const MAX_REOPENS = 2;

export type PendingCheck =
  | 'marker-missing'
  | 'still-generating'
  | 'empty-reply'
  | 'not-mounted'
  | 'changed';

/**
 * Each bridge op has a new task ID. Repeating a read samples the document
 * again, but that document can lag behind the saved Gemini conversation.
 * Opening switches this job's affinity to the newest tab. Closing it does
 * not switch back, so keep it through file downloads and close by ID.
 */
export class GeminiVerification {
  private current?: number;
  private opens = 0;
  private nextOpen = 0;
  private lastLog = -Infinity;
  private lastReason?: PendingCheck | 'verified';

  constructor(
    private readonly ctx: JobContext,
    private readonly originalTab: number,
  ) {}

  get reopened() {
    return this.current !== undefined;
  }

  async close() {
    if (this.current === undefined) return;
    await closeBridgeTab(this.ctx, this.current);
    this.current = undefined;
  }

  observe(reason: PendingCheck | 'verified', elapsedMs: number, length?: number) {
    if (this.lastReason === reason && elapsedMs - this.lastLog < 30_000) return;
    this.lastLog = elapsedMs;
    this.lastReason = reason;
    this.ctx.log.info('Gemini Task final reply check', {
      reason,
      elapsedMs,
      tabId: this.current ?? this.originalTab,
      reopens: this.opens,
      ...(length === undefined ? {} : { textLength: length }),
    });
  }

  due(elapsedMs: number) {
    return this.opens < MAX_REOPENS && elapsedMs >= FIRST_REOPEN_MS && Date.now() >= this.nextOpen;
  }

  async reopen(conversationId: string, gemId: string | undefined, elapsedMs: number) {
    this.ctx.signal.throwIfAborted();
    await this.close();
    this.opens++;
    const opened = await openBridgeTab(
      this.ctx,
      {
        site: 'gemini',
        conversationId,
        ...(gemId === undefined ? {} : { gemId }),
      },
      false,
    );
    if (opened.tabId === this.originalTab) {
      throw failure('unverified', 'Gemini verification did not open a separate tab.', {
        conversationId,
      });
    }
    this.current = opened.tabId;
    this.nextOpen = Date.now() + REOPEN_GAP_MS;
    if (!opened.ready.loggedIn) throw failure('login-required', 'Gemini is not logged in.');
    if (opened.ready.conversationId !== conversationId) {
      throw failure('unverified', 'Gemini verification opened another conversation.', {
        conversationId,
      });
    }
    this.ctx.log.info('Reopened Gemini Task for read-only verification', {
      tabId: opened.tabId,
      attempt: this.opens,
      elapsedMs,
    });
  }
}

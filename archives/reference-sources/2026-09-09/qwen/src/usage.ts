import * as vscode from 'vscode';

/**
 * Per-turn token usage observed from the endpoint's SSE `usage` chunk.
 * Also fed by the local pre-request estimate before the first API answer.
 */
export interface UsageTurn {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  /** 'api' = server-reported usage; 'estimate' = local fallback (cache data unknown). */
  usageSource: 'api' | 'estimate';
  modelName: string;
  at: number;
}

export interface SessionUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  requestCount: number;
}

/**
 * Single source of truth for token-usage state surfaced in the status-bar
 * tooltip. Written after every real API response; read by the tooltip
 * builder. Kept in its own file (no `vscode` import needed for the types)
 * so it stays trivially unit-testable.
 */
export class UsageService {
  private _last: UsageTurn | undefined;
  private _session: SessionUsage = {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    requestCount: 0,
  };

  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  get last(): UsageTurn | undefined { return this._last; }

  get session(): SessionUsage { return { ...this._session }; }

  record(turn: UsageTurn): void {
    this._last = turn;
    this._session.promptTokens += turn.promptTokens;
    this._session.completionTokens += turn.completionTokens;
    this._session.reasoningTokens += turn.reasoningTokens;
    this._session.cacheHitTokens += turn.cacheHitTokens;
    this._session.cacheMissTokens += turn.cacheMissTokens;
    this._session.requestCount += 1;
    this._onDidChange.fire();
  }

  clear(): void {
    this._last = undefined;
    this._session = {
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      requestCount: 0,
    };
    this._onDidChange.fire();
  }

  dispose(): void {
    this._onDidChange.dispose();
  }
}

/** What every model call of one unary request (clarify, rewrite) needs. Each route builds it once per
 *  request, so its helpers take one named object and never a row of arguments to put in order. */
import type { ModelClient, ModelRoster } from './generation/model';
import type { ServerLogger } from './logger';
import type { UsageStore } from './usage-store';

export interface RequestDeps {
  readonly model: ModelClient;
  readonly roster: ModelRoster;
  readonly usageStore: UsageStore;
  readonly deviceId: string;
  /** Bound with the request's id. */
  readonly requestLog: ServerLogger;
}

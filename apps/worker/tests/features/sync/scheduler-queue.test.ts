import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env, SyncQueueMessage } from "../../../src/platform/env";

const mocks = vi.hoisted(() => ({
  failEinvoiceSyncRun: vi.fn(),
  failTdccSyncRun: vi.fn(),
  isEinvoiceUserActionError: vi.fn(),
  processEinvoiceSyncChunk: vi.fn(),
  processTdccSyncChunk: vi.fn(),
  runSchedulerTick: vi.fn(),
  recoverStalledSyncRuns: vi.fn(),
  processAiClassification: vi.fn(),
  processRecurringMerchants: vi.fn(),
  refreshBankResultsAfterQueue: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("../../../src/features/sync/scheduling/scheduler", () => ({
  runSchedulerTick: mocks.runSchedulerTick,
}));
vi.mock(
  "../../../src/features/classification/ai-service",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    processAiClassification: mocks.processAiClassification,
  }),
);
vi.mock(
  "../../../src/features/classification/recurring-merchant-service",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    processRecurringMerchants: mocks.processRecurringMerchants,
  }),
);
vi.mock(
  "../../../src/features/sync/scheduling/batch-finalization",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    refreshBankResultsAfterQueue: mocks.refreshBankResultsAfterQueue,
  }),
);
vi.mock("../../../src/features/sync/scheduling/recovery", () => ({
  recoverStalledSyncRuns: mocks.recoverStalledSyncRuns,
}));

vi.mock("../../../src/sources/einvoice/sync", () => ({
  failEinvoiceSyncRun: mocks.failEinvoiceSyncRun,
  isEinvoiceUserActionError: mocks.isEinvoiceUserActionError,
  processEinvoiceSyncChunk: mocks.processEinvoiceSyncChunk,
}));

vi.mock("../../../src/sources/tdcc/sync", () => ({
  failTdccSyncRun: mocks.failTdccSyncRun,
  processTdccSyncChunk: mocks.processTdccSyncChunk,
}));
import {
  consumeScheduledSyncQueue,
  DEMO_MODE_PARKED_CHUNK_DELAY_SECONDS,
  enqueueScheduledSync,
} from "../../../src/features/sync/scheduling/queue";
import worker from "../../../src/index";

function queueMessage(body: SyncQueueMessage) {
  return {
    id: "message-1",
    timestamp: new Date(),
    body,
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  } as unknown as Message<SyncQueueMessage>;
}

function queueBatch(message: Message<SyncQueueMessage>) {
  return {
    queue: "taiwan-fin-hub-sync",
    messages: [message],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<SyncQueueMessage>;
}

function env(send = vi.fn().mockResolvedValue(undefined)) {
  return {
    DB: {} as D1Database,
    SYNC_QUEUE: { send } as unknown as Queue<SyncQueueMessage>,
  } as Env;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isEinvoiceUserActionError.mockReturnValue(false);
  mocks.recoverStalledSyncRuns.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("scheduled sync queue", () => {
  it("停滯恢復失敗仍會送出 scheduler kick", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    mocks.recoverStalledSyncRuns.mockRejectedValueOnce(
      new Error("synthetic recovery failure"),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await enqueueScheduledSync(env(send));
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: "run-next-scheduled-sync",
    });
  });
  it("does not enqueue the scheduler kick in demo mode", async () => {
    const send = vi.fn().mockResolvedValue(undefined);

    await enqueueScheduledSync({ ...env(send), DEMO_MODE: "true" } as Env);

    expect(send).not.toHaveBeenCalled();
  });

  it("parks durable run chunks without running them in demo mode", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const kick = queueMessage({ type: "run-next-scheduled-sync" });
    const tdcc = queueMessage({ type: "run-tdcc-chunk", runId: "tdcc-run-1" });
    const einvoice = queueMessage({
      type: "run-einvoice-chunk",
      runId: "einvoice-run-1",
    });
    const manual = queueMessage({
      type: "run-manual-sync",
      runId: "manual-run-1",
    });
    const batch = {
      ...queueBatch(kick),
      messages: [kick, tdcc, einvoice, manual],
    } as unknown as MessageBatch<SyncQueueMessage>;
    vi.spyOn(console, "info").mockImplementation(() => undefined);

    await consumeScheduledSyncQueue(batch, {
      ...env(send),
      DEMO_MODE: "true",
    } as Env);

    for (const message of [kick, tdcc, einvoice, manual]) {
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
    }
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledWith(
      { type: "run-manual-sync", runId: "manual-run-1" },
      { delaySeconds: DEMO_MODE_PARKED_CHUNK_DELAY_SECONDS },
    );
    expect(send).toHaveBeenCalledWith(
      { type: "run-tdcc-chunk", runId: "tdcc-run-1" },
      { delaySeconds: DEMO_MODE_PARKED_CHUNK_DELAY_SECONDS },
    );
    expect(send).toHaveBeenCalledWith(
      { type: "run-einvoice-chunk", runId: "einvoice-run-1" },
      { delaySeconds: DEMO_MODE_PARKED_CHUNK_DELAY_SECONDS },
    );
    expect(mocks.runSchedulerTick).not.toHaveBeenCalled();
    expect(mocks.processTdccSyncChunk).not.toHaveBeenCalled();
    expect(mocks.processEinvoiceSyncChunk).not.toHaveBeenCalled();
  });

  it("AI 掃描排入下一則訊息時不重算，結束或無法續排時才重算", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = async (status: string, send = vi.fn()) => {
      mocks.processAiClassification.mockResolvedValueOnce({ status });
      const message = queueMessage({ type: "run-ai-classification" });
      await worker.queue(queueBatch(message), env(send));
      expect(message.ack).toHaveBeenCalledOnce();
    };

    await run("continue");
    expect(mocks.refreshBankResultsAfterQueue).not.toHaveBeenCalled();
    await run("done");
    expect(mocks.refreshBankResultsAfterQueue).toHaveBeenCalledTimes(1);
    await run("paused");
    expect(mocks.refreshBankResultsAfterQueue).toHaveBeenCalledTimes(2);
    await run("continue", vi.fn().mockRejectedValue(new Error("synthetic")));
    expect(mocks.refreshBankResultsAfterQueue).toHaveBeenCalledTimes(3);
  });

  it("商家判斷未完成時接續下一則訊息，失敗時確認訊息並等待 Cron", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const body = { type: "judge-recurring-merchants" } as const;
    const progress = { skip: 2, watermark: "2026-01-01T00:00:00Z" };
    const run = async () => {
      const send = vi.fn().mockResolvedValue(undefined);
      const message = queueMessage(body);
      await worker.queue(queueBatch(message), env(send));
      expect(message.ack).toHaveBeenCalledOnce();
      return send.mock.calls;
    };
    mocks.processRecurringMerchants
      .mockResolvedValueOnce({ status: "continue", progress })
      .mockResolvedValueOnce({ status: "done" })
      .mockRejectedValueOnce(new Error("synthetic"));
    expect(await run()).toEqual([[{ ...body, progress }, { delaySeconds: 1 }]]);
    expect(await run()).toEqual([]);
    expect(await run()).toEqual([]);
    expect(mocks.processAiClassification).not.toHaveBeenCalled();
  });
});

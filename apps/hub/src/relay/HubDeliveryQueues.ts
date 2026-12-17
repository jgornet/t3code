import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as ApnsDeliveries from "t3code-relay/src/agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "t3code-relay/src/agentActivity/ApnsDeliveryQueue.ts";
import type { SignedApnsDeliveryJob } from "t3code-relay/src/agentActivity/apnsDeliveryJobs.ts";
import * as FcmDeliveryQueueSender from "t3code-relay/src/agentActivity/FcmDeliveryQueueSender.ts";

const APNS_JOB_CAPACITY = 1_024;
const APNS_JOB_CONCURRENCY = 10;
// The policy of the Cloudflare queue consumer in `worker.ts`: 5 attempts, 30 s apart.
const APNS_JOB_RETRY = { times: 4, schedule: Schedule.spaced("30 seconds") };

/** Signed jobs from the relay `ApnsDeliveryQueue` to the worker. A restart loses queued jobs. */
export class HubApnsJobs extends Context.Service<HubApnsJobs, Queue.Queue<SignedApnsDeliveryJob>>()(
  "@t3tools/hub/relay/HubDeliveryQueues/HubApnsJobs",
) {}

export const layerJobs = Layer.effect(
  HubApnsJobs,
  Queue.dropping<SignedApnsDeliveryJob>(APNS_JOB_CAPACITY),
);

export const layerApnsSender = Layer.effect(
  ApnsDeliveryQueue.ApnsDeliveryQueueSender,
  Effect.gen(function* () {
    const jobs = yield* HubApnsJobs;
    return ApnsDeliveryQueue.ApnsDeliveryQueueSender.of({
      send: Effect.fn("HubApnsDeliveryQueueSender.send")(function* (job) {
        if (!(yield* Queue.offer(jobs, job))) {
          yield* Effect.logWarning("Dropped an APNs delivery job: the in-process queue is full", {
            capacity: APNS_JOB_CAPACITY,
          });
        }
      }),
    });
  }),
);

export const layerApnsWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const jobs = yield* HubApnsJobs;
    const deliveries = yield* ApnsDeliveries.ApnsDeliveries;
    const permits = yield* Semaphore.make(APNS_JOB_CONCURRENCY);
    const deliver = (job: SignedApnsDeliveryJob) =>
      deliveries.processSignedJob(job).pipe(
        Effect.retry(APNS_JOB_RETRY),
        Effect.timeout("3 minutes"),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("APNs delivery job failed", { cause }),
        ),
        Effect.ensuring(permits.release(1)),
      );
    yield* Queue.take(jobs).pipe(
      Effect.tap(() => permits.take(1)),
      Effect.flatMap((job) => Effect.forkScoped(deliver(job))),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);

// Android push is a non-goal (decision 35).
export const layerFcmSender = Layer.succeed(
  FcmDeliveryQueueSender.FcmDeliveryQueueSender,
  FcmDeliveryQueueSender.FcmDeliveryQueueSender.of({
    send: Effect.fn("HubFcmDeliveryQueueSender.send")(function* () {
      yield* Effect.logDebug("Dropped an FCM delivery job: t3-hub sends no Android push");
    }),
  }),
);

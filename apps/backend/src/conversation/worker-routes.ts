import { Effect, Layer, Schema, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import {
  InvalidRequest,
  routes,
  SkillsFailure,
  SkillsJson,
  skillsStatus,
  WorkerInteractionBody,
  WorkerInteractionFailure,
  workerInteractionStatus,
} from '@fluidcast/app-contract';
import {
  TranscriptMessageJson,
  WorkerSummaryJson,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import { liveSession, noSessionResponse } from './session-routes.ts';
import { logConnection, sseResponse } from './sse.ts';

const encodeSummary = Schema.encodeSync(WorkerSummaryJson);
const encodeTranscript = Schema.encodeSync(TranscriptMessageJson);
const encodeSkills = Schema.encodeSync(SkillsJson);
const failureJson = HttpServerResponse.schemaJson(SkillsFailure);
const interactionFailureJson = HttpServerResponse.schemaJson(WorkerInteractionFailure);
const SessionParams = Schema.Struct({ sessionId: Schema.String });
const InteractionParams = Schema.Struct({
  sessionId: Schema.String,
  requestId: Schema.String,
});

/**
 * `GET /api/session/:sessionId/worker`: the worker's status as SSE, one `WorkerSummary` per
 * change, until the session is discarded. `404 NoSession` for a session that is not live.
 */
const status = HttpRouter.add(
  'GET',
  routes.worker,
  Effect.gen(function* () {
    const { sessionId } = yield* HttpRouter.schemaPathParams(SessionParams);
    const live = yield* liveSession(sessionId);
    return sseResponse(
      live.bound(live.worker.status).pipe(
        Stream.map((summary) => encodeSummary(summary)),
        logConnection('worker'),
      ),
    );
  }).pipe(Effect.catchTags({ NoSession: noSessionResponse }), Effect.orDie),
);

/**
 * `GET /api/session/:sessionId/worker/transcript`: the worker's transcript as SSE, a snapshot then
 * appended entries, until the session is discarded. `404 NoSession` for a session that is not live.
 */
const transcript = HttpRouter.add(
  'GET',
  routes.workerTranscript,
  Effect.gen(function* () {
    const { sessionId } = yield* HttpRouter.schemaPathParams(SessionParams);
    const live = yield* liveSession(sessionId);
    return sseResponse(
      live.bound(live.worker.transcript).pipe(
        Stream.map((message) => encodeTranscript(message)),
        logConnection('worker transcript'),
      ),
    );
  }).pipe(Effect.catchTags({ NoSession: noSessionResponse }), Effect.orDie),
);

/**
 * `GET /api/session/:sessionId/worker/skills`: the worker's skills as JSON, listed once per session.
 * `502 SkillsUnavailable` when they could not be listed (the worker type has logged why); `404
 * NoSession` for a session that is not live.
 */
const skills = HttpRouter.add(
  'GET',
  routes.workerSkills,
  Effect.gen(function* () {
    const { sessionId } = yield* HttpRouter.schemaPathParams(SessionParams);
    const live = yield* liveSession(sessionId);
    const listed = yield* live.worker.skills;
    return HttpServerResponse.text(encodeSkills(listed), {
      status: skillsStatus.ok,
      contentType: 'application/json',
    });
  }).pipe(
    Effect.catchTags({
      NoSession: noSessionResponse,
      SkillsUnavailable: (error) =>
        Effect.logInfo('worker skills: unavailable').pipe(
          Effect.annotateLogs({ reason: error.reason }),
          Effect.andThen(failureJson(error, { status: skillsStatus.unavailable })),
        ),
    }),
    Effect.orDie,
  ),
);

/**
 * `POST /api/session/:sessionId/worker/interactions/:requestId`: answers or dismisses the worker's
 * active interaction prompt. `204` once accepted; `400 InvalidRequest` on invalid JSON body; `409
 * InteractionError` when stale, unsupported, or invalid for the active prompt; `404 NoSession`
 * for a session that is not live.
 */
const interaction = HttpRouter.add(
  'POST',
  routes.workerInteraction,
  Effect.gen(function* () {
    const { sessionId, requestId } = yield* HttpRouter.schemaPathParams(InteractionParams);
    const live = yield* liveSession(sessionId);
    const body = yield* HttpServerRequest.schemaBodyJson(WorkerInteractionBody).pipe(
      Effect.mapError(() => new InvalidRequest()),
    );
    yield* live.worker.respondToPrompt(requestId, body);
    return HttpServerResponse.empty({ status: workerInteractionStatus.resolved });
  }).pipe(
    Effect.catchTags({
      NoSession: noSessionResponse,
      InvalidRequest: (error) =>
        Effect.logInfo('worker interaction: invalid request').pipe(
          Effect.andThen(
            interactionFailureJson(error, { status: workerInteractionStatus.invalid }),
          ),
        ),
      InteractionError: (error) =>
        Effect.logInfo('worker interaction: rejected').pipe(
          Effect.annotateLogs({ reason: error.reason }),
          Effect.andThen(
            interactionFailureJson(error, { status: workerInteractionStatus.rejected }),
          ),
        ),
    }),
    Effect.orDie,
  ),
);

/** The Worker view's routes. They need `ActiveSession`. */
export const workerRoutes = Layer.mergeAll(status, transcript, skills, interaction);

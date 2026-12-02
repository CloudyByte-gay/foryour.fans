import { isSpacesMigrationFenceError } from "@foryour-fans/content";
import type { FastifyError, FastifyInstance } from "fastify";
import type { ErrorReporter } from "../errorReporting.js";
import type { SpacesMetrics } from "../metrics.js";

export function registerErrorHandler(app: FastifyInstance, errorReporter: ErrorReporter, spacesMetrics?: SpacesMetrics): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    // Spaces step 04c: a creator's content is fenced while it moves between
    // storage backends. A short, retryable refusal, not a server error.
    if (isSpacesMigrationFenceError(error)) {
      spacesMetrics?.fenceRefusals.inc();
      request.log.warn({ requestId: request.id }, "write refused: creator content is being migrated");
      return reply
        .status(503)
        .header("retry-after", "30")
        .send({
          error: {
            message: "Your posts are being moved to new storage right now. Try again in a minute.",
            statusCode: 503,
            requestId: request.id,
          },
        });
    }
    const statusCode = error.statusCode ?? 500;

    request.log.error({ err: error, requestId: request.id }, "request failed");
    errorReporter.reportError(error, { requestId: request.id, method: request.method, url: request.url, statusCode });

    reply.status(statusCode).send({
      error: {
        message: statusCode >= 500 ? "Internal Server Error" : error.message,
        statusCode,
        requestId: request.id,
      },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: {
        message: "Not Found",
        statusCode: 404,
        requestId: request.id,
      },
    });
  });
}

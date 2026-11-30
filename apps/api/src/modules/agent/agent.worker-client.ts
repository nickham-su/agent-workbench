import type { FastifyBaseLogger } from "fastify";
import { request as httpRequest } from "node:http";
import { Value } from "@sinclair/typebox/value";
import type { TSchema } from "@sinclair/typebox";
import { AgentWorkerEndpoints } from "@agent-workbench/shared/internal-contracts/endpoints";
import {
  AgentWorkerRuntimeIdentityResponseSchema,
  AgentWorkerStopRunsResponseSchema,
  type AgentWorkerRuntimeIdentityResponse,
  type AgentWorkerStopRunsRequest,
  type AgentWorkerStopRunsResponse,
  AgentWorkerCancelSessionAndWaitRequestSchema,
  AgentWorkerCancelSessionAndWaitResponseSchema,
  AgentWorkerCancelSessionRequestSchema,
  AgentWorkerCancelSessionResponseSchema,
  AgentWorkerEnqueueResponseSchema,
  type AgentWorkerCancelSessionAndWaitRequest,
  type AgentWorkerCancelSessionAndWaitResponse,
  type AgentWorkerCancelSessionRequest,
  type AgentWorkerEnqueueRequest
} from "@agent-workbench/shared/internal-contracts/agent-worker";
import { HttpError } from "../../app/errors.js";
import type { AgentRuntimePort, AgentRuntimeRun } from "./agent.runtime-port.js";

type WorkerQueuedRun = AgentRuntimeRun;

type WorkerResponse = {
  statusCode: number;
  body: string;
};

class WorkerHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly responseBody: string,
  ) {
    super(`worker request failed ${statusCode}: ${responseBody}`);
    this.name = "WorkerHttpError";
  }
}

export class AgentWorkerClient implements AgentRuntimePort {
  constructor(
    private readonly params: {
      workerOrigin: string;
      workerSocketPath: string;
      resolveWorkerSocketPath?: (expectedRuntimeInstanceId?: string) => string | null;
      internalToken: string;
      responseValidation?: "strict" | "warn";
      logger: FastifyBaseLogger;
    }
  ) {}

  private async postBySocket(socketPath: string, pathname: string, body: unknown, timeoutMs: number): Promise<WorkerResponse> {
    const payload = this.methodFor(pathname) === "GET" ? null : JSON.stringify(body);
    return await new Promise<WorkerResponse>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath,
          path: pathname,
          method: this.methodFor(pathname),
          headers: {
            "content-type": "application/json",
            ...(payload === null ? {} : {"content-length": Buffer.byteLength(payload)}),
            "x-awb-agent-internal-token": this.params.internalToken
          }
        },
        (res) => {
          let txt = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            txt += chunk;
          });
          res.on("end", () => {
            resolve({ statusCode: res.statusCode ?? 0, body: txt });
          });
        }
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error("worker request timeout"));
      });
      req.on("error", reject);
      if(payload !== null) req.write(payload);
      req.end();
    });
  }

  private methodFor(pathname: string) {
    if (pathname === AgentWorkerEndpoints.runtimeIdentity.path) return AgentWorkerEndpoints.runtimeIdentity.method;
    if (pathname === AgentWorkerEndpoints.stopRunsAndWait.path) return AgentWorkerEndpoints.stopRunsAndWait.method;
    if (pathname === AgentWorkerEndpoints.enqueueRun.path) return AgentWorkerEndpoints.enqueueRun.method;
    if (pathname === AgentWorkerEndpoints.cancelSession.path) return AgentWorkerEndpoints.cancelSession.method;
    if (pathname === AgentWorkerEndpoints.cancelSessionAndWait.path) return AgentWorkerEndpoints.cancelSessionAndWait.method;
    throw new Error(`unknown agent worker endpoint: ${pathname}`);
  }

  private async post(pathname: string, body: unknown, timeoutMs = 3000, expectedRuntimeInstanceId?: string): Promise<unknown> {
    const socketPath = this.params.resolveWorkerSocketPath
      ? this.params.resolveWorkerSocketPath(expectedRuntimeInstanceId) : this.params.workerSocketPath;
    if (socketPath === null) throw new Error("AGENT_WORKER_ENDPOINT_UNAVAILABLE");
    let response: WorkerResponse;
    if (socketPath) {
      response = await this.postBySocket(socketPath, pathname, body, timeoutMs);
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const fetchResponse = await fetch(`${this.params.workerOrigin}${pathname}`, {
          method: this.methodFor(pathname),
          headers: {
            "content-type": "application/json",
            "x-awb-agent-internal-token": this.params.internalToken
          },
          body: this.methodFor(pathname) === "GET" ? undefined : JSON.stringify(body),
          signal: controller.signal
        });
        response = {
          statusCode: fetchResponse.status,
          body: await fetchResponse.text()
        };
      } finally {
        clearTimeout(timer);
      }
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new WorkerHttpError(response.statusCode, response.body);
    }

    try {
      return JSON.parse(response.body) as unknown;
    } catch (err) {
      throw new Error(`worker response was not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async postAndValidate(params: {
    endpoint: string;
    body: unknown;
    timeoutMs: number;
    responseSchema: TSchema;
    expectedRuntimeInstanceId?: string;
  }) {
    const response = await this.post(params.endpoint, params.body, params.timeoutMs, params.expectedRuntimeInstanceId);
    if (Value.Check(params.responseSchema, response)) return response;

    const errors = [...Value.Errors(params.responseSchema, response)].map((error) => error.message).join("; ");
    const validationError = new Error(`invalid worker response for ${params.endpoint}: ${errors}`);
    if (this.params.responseValidation === "warn") {
      this.params.logger.warn(
        { err: validationError, endpoint: params.endpoint },
        "agent worker response validation failed; continuing in warn mode"
      );
      return response;
    }
    throw validationError;
  }

  async getRuntimeIdentity(expectedRuntimeInstanceId?: string): Promise<AgentWorkerRuntimeIdentityResponse> {
    const response = await this.post(AgentWorkerEndpoints.runtimeIdentity.path, {}, 2500, expectedRuntimeInstanceId);
    if (!Value.Check(AgentWorkerRuntimeIdentityResponseSchema,response)) throw new Error("AGENT_RUNTIME_IDENTITY_INVALID");
    return response;
  }
  async stopRunsAndWait(request: AgentWorkerStopRunsRequest): Promise<AgentWorkerStopRunsResponse> {
    const response = await this.post(AgentWorkerEndpoints.stopRunsAndWait.path,request,request.timeoutMs+1000,request.runtimeInstanceId);
    // Safety proofs always use strict validation, even if ordinary legacy responses use warn mode.
    if (!Value.Check(AgentWorkerStopRunsResponseSchema,response)) throw new Error("AGENT_RUNTIME_STOP_RESPONSE_INVALID");
    return response;
  }

  async enqueueRun(run: WorkerQueuedRun): Promise<void> {
    try {
      const payload: AgentWorkerEnqueueRequest = run;
      await this.postAndValidate({
        endpoint: AgentWorkerEndpoints.enqueueRun.path,
        body: payload,
        timeoutMs: 4000,
        expectedRuntimeInstanceId: run.runtimeInstanceId,
        responseSchema: AgentWorkerEnqueueResponseSchema
      });
    } catch (err) {
      this.params.logger.error({ err, runId: run.runId, sessionId: run.sessionId }, "enqueue run to worker failed");
      if (err instanceof WorkerHttpError && err.statusCode >= 400 && err.statusCode < 500) {
        // Validation/auth rejections prove the Worker did not accept this run.
        throw new HttpError(400, "agent worker rejected enqueue", "AGENT_WORKER_ENQUEUE_REJECTED");
      }
      // Timeouts and transport failures are ambiguous: the Worker may have
      // queued this idempotent runId before its acknowledgement was lost.
      throw new HttpError(503, "agent worker enqueue status is unknown", "AGENT_WORKER_ENQUEUE_UNKNOWN");
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    try {
      const payload: AgentWorkerCancelSessionRequest = { sessionId };
      await this.postAndValidate({
        endpoint: AgentWorkerEndpoints.cancelSession.path,
        body: payload,
        timeoutMs: 2500,
        responseSchema: AgentWorkerCancelSessionResponseSchema
      });
    } catch (err) {
      this.params.logger.warn({ err, sessionId }, "cancel session in worker failed");
    }
  }

  async cancelSessionAndWait(input: { sessionId: string; timeoutMs: number }): Promise<boolean> {
    try {
      const payload: AgentWorkerCancelSessionAndWaitRequest = input;
      const response = await this.postAndValidate({
        endpoint: AgentWorkerEndpoints.cancelSessionAndWait.path,
        body: payload,
        timeoutMs: input.timeoutMs + 1_000,
        responseSchema: AgentWorkerCancelSessionAndWaitResponseSchema,
      }) as AgentWorkerCancelSessionAndWaitResponse;
      return response.idle;
    } catch (err) {
      this.params.logger.warn({ err, sessionId: input.sessionId }, "cancel and wait for worker session failed");
      throw new HttpError(503, "agent worker unavailable");
    }
  }
}

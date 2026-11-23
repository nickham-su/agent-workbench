import { Value } from "@sinclair/typebox/value";
import { AgentQueueApiEndpoints, AgentApiPrepareInteractiveInputRequestSchema, AgentApiPrepareInteractiveInputResponseSchema, type AgentApiPrepareInteractiveInputRequest, AgentApiInjectInteractiveInputRequestSchema, AgentApiInjectInteractiveInputResponseSchema, type AgentApiInjectInteractiveInputRequest, AgentApiCompleteInteractiveAssistantRequestSchema, AgentApiCompleteInteractiveAssistantResponseSchema, type AgentApiCompleteInteractiveAssistantRequest } from "@agent-workbench/shared/internal-contracts/agent-api";
import { queueValidatorCompiler } from "../message-queue/message-queue.routes.js";
import { Type } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import {
  AgentCancelSessionRequestSchema,
  AgentCreateSessionRequestSchema,
  AgentForkSessionRequestSchema,
  AgentRevertSessionRequestSchema,
  AgentInternalCreateSessionRequestSchema,
  AgentSendMessageRequestSchema,
  AgentSendMessageResponseSchema,
  AgentChannelAllowlistCheckRequestSchema,
  AgentChannelAllowlistCheckResponseSchema,
  type AgentSendMessageRequest,
  AgentSessionRecordSchema,
  AgentUiLocaleSchema,
  AgentProviderNpmSchema,
  AgentRecentSessionsRequestSchema,
  AgentRecentSessionsResponseSchema,
  AgentListAvailableAgentsRequestSchema,
  AgentListAvailableAgentsResponseSchema,
  AgentRecentWorkspacesRequestSchema,
  AgentRecentWorkspacesResponseSchema,
  PluginToolCanonicalNameSchema,
  PluginRuntimeSnapshotsResponseSchema,
  PluginToolRpcExecuteRequestSchema,
  PluginToolRpcExecuteResponseSchema,
  PluginToolRpcListRequestSchema,
  PluginToolRpcListResponseSchema,
  ErrorResponseSchema,
} from "@agent-workbench/shared/internal-contracts/agent-api-session";
import {
  AgentApiEndpoints,
  AgentApiCreateStreamingAssistantRequestSchema,
  AgentApiCreateStreamingAssistantResponseSchema,
  AgentApiFlushAssistantPartsTransportRequestSchema,
  hasValidAgentApiStreamingParts,
  AgentApiResumeStreamingAssistantRequestSchema,
  AgentApiReplaceStreamingAssistantRequestSchema,
  AgentApiReplaceStreamingAssistantResponseSchema,
  AgentApiDiscardStreamingAssistantRequestSchema,
  AgentApiCompleteAssistantRequestSchema,
  AgentApiCompleteTerminalAssistantRequestSchema,
  AgentApiUpdateToolExecutionRequestSchema,
  AgentApiUpdateRunNoticeRequestSchema,
  AgentApiFencedWriteResponseSchema,
  AgentApiCommitCompactionResponseSchema,
  AgentApiCommitCompactionWithTerminalIntentRequestSchema,
  AgentApiConfirmCompactionCommitRequestSchema,
  AgentApiConfirmCompactionCommitResponseSchema,
  AgentApiSubtaskPreforkPlanRequestSchema,
  AgentApiSubtaskPreforkPlanResponseSchema,
  AgentApiSubtaskStartRequestSchema,
  AgentApiSubtaskStartResponseSchema,
  hasAgentSubtaskSource,
  normalizeAgentSubtaskSource,
  AgentApiSubtaskResultRequestSchema,
  AgentApiSubtaskResultResponseSchema,
  AgentApiSubtaskStatusRequestSchema,
  AgentApiSubtaskStatusResponseSchema,
  AgentApiMarkRunWorkInProgressRequestSchema,
  AgentApiMarkRunWorkInProgressResponseSchema,
  AgentApiPersistTerminalIntentRequestSchema,
  AgentApiPersistTerminalIntentResponseSchema,
  AgentApiConvergeRunTerminalRequestSchema,
  AgentApiConvergeRunTerminalResponseSchema,
  AgentApiExecutionProfileRequestSchema,
  AgentApiExecutionProfileResponseSchema,
  AgentApiMessagesContextRequestSchema,
  AgentApiMessagesContextResponseSchema,
  AgentApiCompactionSourceRequestSchema,
  AgentApiReadCompactionSourceResponseSchema,
  AGENT_API_COMPACTION_SOURCE_REQUEST_KEYS,
  AgentApiPromptContextRequestSchema,
  AgentApiPromptContextResponseSchema,
  AgentApiArchiveReadRequestSchema,
  AgentApiArchiveSearchRequestSchema,
  AgentApiArchivePageResponseSchema,
  type AgentApiCreateStreamingAssistantRequest,
  type AgentApiFlushAssistantPartsRequest,
  type AgentApiResumeStreamingAssistantRequest,
  type AgentApiReplaceStreamingAssistantRequest,
  type AgentApiDiscardStreamingAssistantRequest,
  type AgentApiCompleteAssistantRequest,
  type AgentApiCompleteTerminalAssistantRequest,
  type AgentApiUpdateToolExecutionRequest,
  type AgentApiUpdateRunNoticeRequest,
  type AgentApiCommitCompactionWithTerminalIntentRequest,
  type AgentApiConfirmCompactionCommitRequest,
  type AgentApiSubtaskPreforkPlanRequest,
  type AgentApiSubtaskStartRequest,
  type AgentApiSubtaskResultRequest,
  type AgentApiSubtaskStatusRequest,
  type AgentApiMarkRunWorkInProgressRequest,
  type AgentApiPersistTerminalIntentRequest,
  type AgentApiConvergeRunTerminalRequest,
  type AgentApiExecutionProfileRequest,
  type AgentApiMessagesContextRequest,
  type AgentApiCompactionSourceRequest,
  type AgentApiPromptContextRequest,
  type AgentApiArchiveReadRequest,
  type AgentApiArchiveSearchRequest,
} from "@agent-workbench/shared/internal-contracts/agent-api";
import { HttpError } from "../../../app/errors.js";
import type { AgentWorkerRouteDependencies } from "./agent-route-types.js";
import {
  assertInternalToken,
  assertOnlyAllowedBodyKeys,
  assertPluginCaller,
  AGENT_PRIMARY_SESSION_CREATE_BODY_KEYS,
  AGENT_PRIMARY_SESSION_FORK_BODY_KEYS,
} from "./agent-route-auth.js";

const AGENT_API_COMPACTION_WITH_TERMINAL_INTENT_REQUEST_KEYS = new Set([
  "workspaceId",
  "sessionId",
  "runId",
  "messageId",
  "textPartId",
  "expectedHeadMessageId",
  "expectedRevision",
  "retainedFromMessageId",
  "candidate",
  "summaryText",
  "intent",
  "createdAt",
]);
const AGENT_API_CONFIRM_COMPACTION_COMMIT_REQUEST_KEYS = new Set(["workspaceId", "sessionId", "runId", "messageId"]);

const AgentBuiltinToolNameSchema = Type.Union([
  Type.Literal("bash"),
  Type.Literal("read"),
  Type.Literal("write"),
  Type.Literal("apply_patch"),
  Type.Literal("scratchpad"),
  Type.Literal("todolist"),
  Type.Literal("subtask"),
  Type.Literal("skill"),
  Type.Literal("view_image"),
]);
const AgentDynamicToolNameSchema = Type.Union([
  AgentBuiltinToolNameSchema,
  Type.String({ pattern: "^mcp_[A-Za-z0-9_-]+_[A-Za-z0-9_-]+$" }),
  PluginToolCanonicalNameSchema,
]);

export async function registerAgentWorkerRoutes(
  app: FastifyInstance,
  dependencies: AgentWorkerRouteDependencies,
) {
  app.route({
    method: AgentQueueApiEndpoints.prepareInteractiveInput.method,
    url: AgentQueueApiEndpoints.prepareInteractiveInput.path,
    validatorCompiler: queueValidatorCompiler,
    schema: { tags: ["agent"], body: AgentApiPrepareInteractiveInputRequestSchema, response: { 200: AgentApiPrepareInteractiveInputResponseSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 409: ErrorResponseSchema } },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.prepareInteractiveInputFromWorker(req.body as AgentApiPrepareInteractiveInputRequest);
    },
  });
  app.route({
    method: AgentQueueApiEndpoints.injectInteractiveInput.method,
    url: AgentQueueApiEndpoints.injectInteractiveInput.path,
    validatorCompiler: queueValidatorCompiler,
    schema: { tags: ["agent"], body: AgentApiInjectInteractiveInputRequestSchema, response: { 200: AgentApiInjectInteractiveInputResponseSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 409: ErrorResponseSchema } },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.injectInteractiveInputFromWorker(req.body as AgentApiInjectInteractiveInputRequest);
    },
  });
  app.route({
    method: AgentQueueApiEndpoints.completeInteractiveAssistant.method,
    url: AgentQueueApiEndpoints.completeInteractiveAssistant.path,
    validatorCompiler: queueValidatorCompiler,
    schema: { tags: ["agent"], body: AgentApiCompleteInteractiveAssistantRequestSchema, response: { 200: AgentApiCompleteInteractiveAssistantResponseSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 409: ErrorResponseSchema } },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.completeInteractiveAssistantFromWorker(req.body as AgentApiCompleteInteractiveAssistantRequest);
    },
  });
  app.route({
    method: AgentApiEndpoints.getSubtaskPreforkPlan.method,
    url: AgentApiEndpoints.getSubtaskPreforkPlan.path,
    schema: {
      tags: ["agent"],
      body: AgentApiSubtaskPreforkPlanRequestSchema,
      response: {
        200: AgentApiSubtaskPreforkPlanResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      const body = req.body as AgentApiSubtaskPreforkPlanRequest;
      return dependencies.service.getSubtaskPreforkPlanFromWorker(body);
    },
  });

  app.route({
    method: AgentApiEndpoints.commitCompactionWithTerminalIntent.method,
    url: AgentApiEndpoints.commitCompactionWithTerminalIntent.path,
    schema: {
      tags: ["agent"],
      body: AgentApiCommitCompactionWithTerminalIntentRequestSchema,
      response: {
        200: AgentApiCommitCompactionResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
        409: ErrorResponseSchema,
      },
    },
    preValidation: (req, _reply, done) => {
      assertOnlyAllowedBodyKeys(req, AGENT_API_COMPACTION_WITH_TERMINAL_INTENT_REQUEST_KEYS);
      if ((req.body as AgentApiCommitCompactionWithTerminalIntentRequest | undefined)?.candidate !== undefined
        && !Value.Check(AgentApiCommitCompactionWithTerminalIntentRequestSchema, req.body)) {
        throw new HttpError(400, "invalid frozen compaction commit request");
      }
      done();
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.commitCompactionWithTerminalIntentFromWorker(
        req.body as AgentApiCommitCompactionWithTerminalIntentRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.confirmCompactionCommit.method,
    url: AgentApiEndpoints.confirmCompactionCommit.path,
    schema: {
      tags: ["agent"],
      body: AgentApiConfirmCompactionCommitRequestSchema,
      response: { 200: AgentApiConfirmCompactionCommitResponseSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema },
    },
    preValidation: (req, _reply, done) => {
      assertOnlyAllowedBodyKeys(req, AGENT_API_CONFIRM_COMPACTION_COMMIT_REQUEST_KEYS);
      done();
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.confirmCompactionCommitFromWorker(req.body as AgentApiConfirmCompactionCommitRequest);
    },
  });

  app.route({
    method: AgentApiEndpoints.getCompactionSource.method,
    url: AgentApiEndpoints.getCompactionSource.path,
    schema: {
      tags: ["agent"],
      body: AgentApiCompactionSourceRequestSchema,
      response: {
        200: AgentApiReadCompactionSourceResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
      },
    },
    preValidation: (req, _reply, done) => {
      assertOnlyAllowedBodyKeys(req, new Set(AGENT_API_COMPACTION_SOURCE_REQUEST_KEYS));
      if ((req.body as AgentApiCompactionSourceRequest | undefined)?.expected !== undefined
        && !Value.Check(AgentApiCompactionSourceRequestSchema, req.body)) {
        throw new HttpError(400, "invalid compaction source coordinates");
      }
      done();
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.getCompactionSourceFromWorker(
        req.body as AgentApiCompactionSourceRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.completeTerminalAssistant.method,
    url: AgentApiEndpoints.completeTerminalAssistant.path,
    schema: {
      tags: ["agent"],
      body: AgentApiCompleteTerminalAssistantRequestSchema,
      response: {
        200: AgentApiFencedWriteResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.completeTerminalAssistantFromWorker(
        req.body as AgentApiCompleteTerminalAssistantRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.discardStreamingAssistant.method,
    url: AgentApiEndpoints.discardStreamingAssistant.path,
    schema: {
      tags: ["agent"],
      body: AgentApiDiscardStreamingAssistantRequestSchema,
      response: {
        200: AgentApiFencedWriteResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.discardStreamingAssistantFromWorker(
        req.body as AgentApiDiscardStreamingAssistantRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.replaceStreamingAssistant.method,
    url: AgentApiEndpoints.replaceStreamingAssistant.path,
    schema: {
      tags: ["agent"],
      body: AgentApiReplaceStreamingAssistantRequestSchema,
      response: {
        200: AgentApiReplaceStreamingAssistantResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
        409: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.replaceStreamingAssistantFromWorker(
        req.body as AgentApiReplaceStreamingAssistantRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.startSubtask.method,
    url: AgentApiEndpoints.startSubtask.path,
    preValidation: async (req) => {
      // Only the new field is checked before AJV can coerce or remove it.
      // Legacy requests retain the existing schema/authentication order.
      if (!hasAgentSubtaskSource(req.body)) return;
      assertInternalToken(req, dependencies.internalToken);
      const source = normalizeAgentSubtaskSource(req.body);
      if (!source.ok) throw new HttpError(400, source.message, source.code);
      const body = req.body as { session: { sourceSessionId: string } };
      if (source.sourceSessionId !== undefined) {
        body.session.sourceSessionId = source.sourceSessionId;
      }
    },
    schema: {
      tags: ["agent"],
      body: AgentApiSubtaskStartRequestSchema,
      response: {
        200: AgentApiSubtaskStartResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
        409: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      const body = req.body as AgentApiSubtaskStartRequest;
      return dependencies.service.startSubtaskRunFromWorker(body);
    },
  });

  app.route({
    method: AgentApiEndpoints.getSubtaskResult.method,
    url: AgentApiEndpoints.getSubtaskResult.path,
    schema: {
      tags: ["agent"],
      body: AgentApiSubtaskResultRequestSchema,
      response: {
        200: AgentApiSubtaskResultResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      const body = req.body as AgentApiSubtaskResultRequest;
      return dependencies.service.getSubtaskRunResultFromWorker(body);
    },
  });

  app.route({
    method: AgentApiEndpoints.getSubtaskStatus.method,
    url: AgentApiEndpoints.getSubtaskStatus.path,
    schema: {
      tags: ["agent"],
      body: AgentApiSubtaskStatusRequestSchema,
      response: {
        200: AgentApiSubtaskStatusResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      const body = req.body as AgentApiSubtaskStatusRequest;
      return dependencies.service.getSubtaskRunStatusFromWorker(body);
    },
  });

  app.route({
    method: AgentApiEndpoints.createStreamingAssistant.method,
    url: AgentApiEndpoints.createStreamingAssistant.path,
    schema: {
      tags: ["agent"],
      body: AgentApiCreateStreamingAssistantRequestSchema,
      response: {
        200: AgentApiCreateStreamingAssistantResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
        409: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.createStreamingAssistantFromWorker(
        req.body as AgentApiCreateStreamingAssistantRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.flushAssistantParts.method,
    url: AgentApiEndpoints.flushAssistantParts.path,
    schema: {
      tags: ["agent"],
      body: AgentApiFlushAssistantPartsTransportRequestSchema,
      response: {
        200: AgentApiFencedWriteResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      const body = req.body as AgentApiFlushAssistantPartsRequest;
      if (!hasValidAgentApiStreamingParts(body.parts)) {
        throw new HttpError(400, "invalid assistant parts");
      }
      return dependencies.service.flushAssistantPartsFromWorker(
        body,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.resumeStreamingAssistant.method,
    url: AgentApiEndpoints.resumeStreamingAssistant.path,
    schema: {
      tags: ["agent"],
      body: AgentApiResumeStreamingAssistantRequestSchema,
      response: {
        200: AgentApiFencedWriteResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.resumeStreamingAssistantFromWorker(
        req.body as AgentApiResumeStreamingAssistantRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.completeAssistant.method,
    url: AgentApiEndpoints.completeAssistant.path,
    schema: {
      tags: ["agent"],
      body: AgentApiCompleteAssistantRequestSchema,
      response: {
        200: AgentApiFencedWriteResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.completeAssistantFromWorker(
        req.body as AgentApiCompleteAssistantRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.updateToolExecution.method,
    url: AgentApiEndpoints.updateToolExecution.path,
    schema: {
      tags: ["agent"],
      body: AgentApiUpdateToolExecutionRequestSchema,
      response: {
        200: AgentApiFencedWriteResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.updateToolExecutionFromWorker(
        req.body as AgentApiUpdateToolExecutionRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.updateRunNotice.method,
    url: AgentApiEndpoints.updateRunNotice.path,
    schema: {
      tags: ["agent"],
      body: AgentApiUpdateRunNoticeRequestSchema,
      response: {
        200: AgentApiFencedWriteResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.updateRunNoticeFromWorker(
        req.body as AgentApiUpdateRunNoticeRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.markRunWorkInProgress.method,
    url: AgentApiEndpoints.markRunWorkInProgress.path,
    schema: {
      tags: ["agent"],
      body: AgentApiMarkRunWorkInProgressRequestSchema,
      response: {
        200: AgentApiMarkRunWorkInProgressResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.markRunWorkInProgressFromWorker(
        req.body as AgentApiMarkRunWorkInProgressRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.persistRunTerminalIntent.method,
    url: AgentApiEndpoints.persistRunTerminalIntent.path,
    schema: {
      tags: ["agent"],
      body: AgentApiPersistTerminalIntentRequestSchema,
      response: {
        200: AgentApiPersistTerminalIntentResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.persistRunTerminalIntentFromWorker(
        req.body as AgentApiPersistTerminalIntentRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.convergeRunTerminal.method,
    url: AgentApiEndpoints.convergeRunTerminal.path,
    schema: {
      tags: ["agent"],
      body: AgentApiConvergeRunTerminalRequestSchema,
      response: {
        200: AgentApiConvergeRunTerminalResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.convergeRunTerminalFromWorker(
        req.body as AgentApiConvergeRunTerminalRequest,
      );
    },
  });

  app.route({
    method: AgentApiEndpoints.getPromptContext.method,
    url: AgentApiEndpoints.getPromptContext.path,
    schema: {
      tags: ["agent"],
      body: AgentApiPromptContextRequestSchema,
      response: {
        200: AgentApiPromptContextResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      const body = req.body as AgentApiPromptContextRequest;
      return dependencies.service.getPromptContextForRun(body);
    },
  });

  app.route({
    method: AgentApiEndpoints.getMessagesContext.method,
    url: AgentApiEndpoints.getMessagesContext.path,
    schema: {
      tags: ["agent"],
      body: AgentApiMessagesContextRequestSchema,
      response: {
        200: AgentApiMessagesContextResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      const body = req.body as AgentApiMessagesContextRequest;
      return dependencies.service.getMessagesContext(body);
    },
  });

  app.route({
    method: AgentApiEndpoints.archiveRead.method,
    url: AgentApiEndpoints.archiveRead.path,
    schema: {
      tags: ["agent"],
      body: AgentApiArchiveReadRequestSchema,
      response: { 200: AgentApiArchivePageResponseSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 404: ErrorResponseSchema },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.archiveReadFromWorker(req.body as AgentApiArchiveReadRequest);
    },
  });

  app.route({
    method: AgentApiEndpoints.archiveSearch.method,
    url: AgentApiEndpoints.archiveSearch.path,
    schema: {
      tags: ["agent"],
      body: AgentApiArchiveSearchRequestSchema,
      response: { 200: AgentApiArchivePageResponseSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 404: ErrorResponseSchema },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      return dependencies.service.archiveSearchFromWorker(req.body as AgentApiArchiveSearchRequest);
    },
  });

  app.route({
    method: AgentApiEndpoints.getExecutionProfile.method,
    url: AgentApiEndpoints.getExecutionProfile.path,
    schema: {
      tags: ["agent"],
      body: AgentApiExecutionProfileRequestSchema,
      response: {
        200: AgentApiExecutionProfileResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        404: ErrorResponseSchema,
      },
    },
    handler: async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      const body = req.body as AgentApiExecutionProfileRequest;
      return dependencies.service.getExecutionProfileForRun(body);
    },
  });

  app.post(
    "/api/internal/agent/single-call-model-profile",
    {
      schema: {
        tags: ["agent"],
        body: Type.Object({
          workspaceId: Type.String({ minLength: 1 }),
          sessionId: Type.String({ minLength: 1 }),
          runId: Type.String({ minLength: 1 }),
        }),
        response: {
          200: Type.Object({
            resolved: Type.Object({
              runId: Type.String({ minLength: 1 }),
              sessionId: Type.String({ minLength: 1 }),
              workspaceId: Type.String({ minLength: 1 }),
              agentId: Type.String({ minLength: 1 }),
              providerId: Type.String({ minLength: 1 }),
              modelId: Type.String({ minLength: 1 }),
              source: Type.Literal("agent_default"),
            }),
            provider: Type.Object({
              id: Type.String({ minLength: 1 }),
              name: Type.String({ minLength: 1 }),
              npm: AgentProviderNpmSchema,
              options: Type.Object({
                baseURL: Type.String({ minLength: 1 }),
                apiKey: Type.String({ minLength: 1 }),
              }),
            }),
            model: Type.Object({
              id: Type.String({ minLength: 1 }),
              providerModelId: Type.Optional(Type.String({ minLength: 1 })),
              name: Type.String({ minLength: 1 }),
              contextWindowTokens: Type.Integer({ minimum: 1 }),
              options: Type.Optional(Type.Any()),
            }),
          }),
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req) => {
      assertInternalToken(req, dependencies.internalToken);
      const body = req.body as {
        workspaceId: string;
        sessionId: string;
        runId: string;
      };
      return dependencies.service.getSingleCallModelProfileForRun(body);
    },
  );
}

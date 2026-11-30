import { AgentClearMessageQueueResponseSchema, type AgentClearMessageQueueRequest, type AgentClearMessageQueueResponse } from "@agent-workbench/shared";
import { Value } from "@sinclair/typebox/value";
import type { AxiosResponse } from "axios";
import type { TSchema } from "@sinclair/typebox";
import {
  AGENT_QUEUE_RUNTIME_GENERATION_HEADER, AgentQueueIdSchema,
  AgentAcceptUserMessageResponseSchema, AgentMessageQueueSnapshotSchema, AgentReceiptResponseSchema,
  AgentReceiptDetailResponseSchema, AgentStopMessageQueueResponseSchema,
  type AgentAcceptUserMessageRequest, type AgentAcceptUserMessageResponse, type AgentMessageQueueSnapshot,
  type AgentReceiptResponse, type AgentReceiptDetailResponse, type AgentStopMessageQueueRequest,
  type AgentStopMessageQueueResponse,
} from "@agent-workbench/shared";
import { apiClient, ApiError, toApiError } from "./api";

export type AgentMessageQueuePollSnapshot = AgentMessageQueueSnapshot & { runtimeGeneration?: string };

const sessionPath = (sessionId: string) => `/agent/sessions/${encodeURIComponent(sessionId)}`;
async function queueRequest<T>(method: "GET" | "POST", url: string, schema: TSchema, options: {
  data?: unknown; params?: Record<string, string>; signal?: AbortSignal;
} = {}, map?: (data: T, headers: AxiosResponse["headers"]) => T): Promise<T> {
  try {
    const response = await apiClient.request({ method, url, timeout: 15_000, ...options });
    if (!Value.Check(schema, response.data)) {
      // A malformed success can follow a committed transaction. Never report
      // rejection or allocate a new request identity based on this response.
      throw new ApiError({ message: "Invalid message queue response", code: "AGENT_QUEUE_RESPONSE_UNKNOWN" });
    }
    const data = response.data as T;
    return map ? map(data, response.headers) : data;
  } catch (error) { throw toApiError(error); }
}
export function acceptAgentUserMessage(sessionId: string, body: AgentAcceptUserMessageRequest | FormData) {
  return queueRequest<AgentAcceptUserMessageResponse>("POST", `${sessionPath(sessionId)}/receipts`, AgentAcceptUserMessageResponseSchema, { data: body });
}
export function getAgentMessageQueue(sessionId: string, workspaceId: string, signal?: AbortSignal) {
  return queueRequest<AgentMessageQueuePollSnapshot>("GET", `${sessionPath(sessionId)}/message-queue`, AgentMessageQueueSnapshotSchema,
    { params: { workspaceId }, signal }, (snapshot, headers) => {
      const generation = headers[AGENT_QUEUE_RUNTIME_GENERATION_HEADER];
      return Value.Check(AgentQueueIdSchema, generation) ? { ...snapshot, runtimeGeneration: generation } : snapshot;
    });
}
export function getAgentReceiptByRequest(sessionId: string, workspaceId: string, clientRequestId: string) {
  return queueRequest<AgentReceiptResponse>("GET", `${sessionPath(sessionId)}/receipts/by-request`, AgentReceiptResponseSchema, { params: { workspaceId, clientRequestId } });
}
export function getAgentReceiptDetail(sessionId: string, workspaceId: string, receiptId: string) {
  return queueRequest<AgentReceiptDetailResponse>("GET", `${sessionPath(sessionId)}/receipts/${encodeURIComponent(receiptId)}`, AgentReceiptDetailResponseSchema, { params: { workspaceId } });
}
export function cancelAgentQueuedReceipt(sessionId: string, workspaceId: string, receiptId: string) {
  return queueRequest<AgentReceiptResponse>("POST", `${sessionPath(sessionId)}/receipts/${encodeURIComponent(receiptId)}/cancel`, AgentReceiptResponseSchema, { data: { workspaceId } });
}
export function clearAgentMessageQueue(sessionId: string, body: AgentClearMessageQueueRequest) {
  return queueRequest<AgentClearMessageQueueResponse>("POST", `${sessionPath(sessionId)}/message-queue/clear`, AgentClearMessageQueueResponseSchema, { data: body });
}
export function stopAgentMessageQueue(sessionId: string, body: AgentStopMessageQueueRequest) {
  return queueRequest<AgentStopMessageQueueResponse>("POST", `${sessionPath(sessionId)}/message-queue/stop`, AgentStopMessageQueueResponseSchema, { data: body });
}
export async function getAgentReceiptAttachmentContent(sessionId: string, workspaceId: string, receiptId: string, attachmentId: string): Promise<Blob> {
  try {
    const response = await apiClient.get(`${sessionPath(sessionId)}/receipts/${encodeURIComponent(receiptId)}/attachments/${encodeURIComponent(attachmentId)}/content`, { params: { workspaceId }, responseType: "blob", timeout: 15_000 });
    return response.data as Blob;
  } catch (error) { throw toApiError(error); }
}

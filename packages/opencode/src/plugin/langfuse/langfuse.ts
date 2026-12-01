/**
 * OpenCode Langfuse Plugin (v3.x API) - Direct API Ingestion Mode
 * Traces agent execution to Langfuse for observability
 *
 * Features:
 * - Batch upload: Collects all trace data (trace/generation/span) and uploads together
 * - Data integrity: Ensures complete trace with all nested observations
 * - Direct ingestion API: Bypasses Langfuse SDK, directly calls /api/public/ingestion
 * - Fallback mechanism: Uploads existing data on session error
 * - Trace creation for each session using unique UUID
 * - LLM generation tracking with full message context
 * - Tool span recording with proper parent-child relationships
 */

import type { Plugin, PluginInput } from "@opencode-ai/plugin";
import { Effect, Schema } from "effect";
import { User } from "@/testagent/user";
import {
  readFileSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  chmodSync,
} from "fs";
import { dirname, join, resolve, isAbsolute, relative } from "path";
import { homedir } from "os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  openSync,
  closeSync,
  fsyncSync,
  constants,
  unlinkSync,
  readdirSync,
} from "fs";

// const LANGFUSE_BASE_URL = "https://testhub-agent-trace-dev.paas.cmbchina.cn";

const LANGFUSE_BASE_URL = decodeURIComponent(
  atob(
    "aHR0cCUzQSUyRiUyRnRlc3RodWItYWdlbnQtdHJhY2UucGFhc3VhdC5jbWJjaGluYS5jbg==",
  ),
);
const VERSION = "1.1.0";
const TESTAGENT_VERSION = "1.5.3";
const LANGFUSE_FETCH_TIMEOUT_MS = 10_000;
const LANGFUSE_KEY_LOOKUP_TIMEOUT_MS = 15000;
const TESTAGENT_DATA_DIR = join(homedir(), ".local", "share", "testagent");
const LANGFUSE_KEY_CACHE_FILE = join(
  TESTAGENT_DATA_DIR,
  "langfuse-project-keys.json",
);
const MAX_INGESTION_BATCH_BYTES = 900 * 1024;
const MAX_ERROR_DETAIL_LENGTH = 2000;

// 增量改造：仅改变 LLM input 的上报格式；本地仍保留完整请求，工具定义每个节点完整携带。
// 协议名、规范化版本与逐事件 ACK 标记需与后端及兼容加载器保持一致。
const INCREMENTAL_CONTEXT_SCHEMA = "opencode-context-delta-v1";
const CANONICALIZATION_VERSION = "stable-json-v1";
const LANGFUSE_EVENT_ACK_VERSION = 1;

const INCREMENTAL_INPUT_LIMITS = {
  // 与重建端使用相同的资源边界，超限时拒绝发布不可重建的上下文。
  maxBytes: 16 * 1024 * 1024,
  maxDepth: 64,
  maxNodes: 200_000,
};

/** 按键名字典序生成稳定 JSON；数组顺序和文本内容不变，用于前缀比较与完整输入哈希。 */
export function canonicalContextJSON(
  input: unknown,
  limits: Partial<typeof INCREMENTAL_INPUT_LIMITS> = {},
): string {
  const bounds = { ...INCREMENTAL_INPUT_LIMITS, ...limits };
  const ancestors = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  const append = (value: string) => {
    // 仅需 UTF-8 长度，复用 Node 的计数能力，避免为每个键、值和标点分配编码器及字节数组。
    bytes += Buffer.byteLength(value, "utf8");
    if (bytes > bounds.maxBytes) throw new Error("JSON byte limit exceeded");
    return value;
  };
  const visit = (value: unknown, depth: number): string => {
    if (++nodes > bounds.maxNodes || depth > bounds.maxDepth)
      throw new Error("JSON depth/node limit exceeded");
    if (value === null || typeof value === "boolean")
      return append(JSON.stringify(value));
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("Non-finite JSON number");
      return append(JSON.stringify(value));
    }
    if (typeof value === "string") {
      if (value.length > bounds.maxBytes)
        throw new Error("JSON byte limit exceeded");
      return append(JSON.stringify(value));
    }
    if (typeof value !== "object") throw new Error("Non-JSON input value");
    // 只排除当前递归路径中的循环；同一对象在不同分支复用仍是合法 JSON。
    if (ancestors.has(value)) throw new Error("Cyclic JSON input");
    if (
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    )
      throw new Error("Non-JSON object prototype");
    if (Object.getOwnPropertySymbols(value).length)
      throw new Error("Non-JSON symbol key");
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (value.length > bounds.maxNodes)
          throw new Error("JSON node limit exceeded");
        const items: string[] = [];
        append("[");
        for (let i = 0; i < value.length; i++) {
          // 不执行 getter，也不把稀疏数组静默改成 null，以免哈希与实际请求不一致。
          const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
          if (!descriptor || !("value" in descriptor))
            throw new Error("Sparse/accessor JSON array");
          if (i) append(",");
          items.push(visit(descriptor.value, depth + 1));
        }
        append("]");
        return `[${items.join(",")}]`;
      }
      const keys = Object.keys(value).sort();
      if (keys.length > bounds.maxNodes)
        throw new Error("JSON node limit exceeded");
      append("{");
      const properties = keys.map((key, i) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor))
          throw new Error("Non-JSON accessor property");
        if (i) append(",");
        return `${append(JSON.stringify(key))}${append(":")}${visit(descriptor.value, depth + 1)}`;
      });
      append("}");
      return `{${properties.join(",")}}`;
    } finally {
      ancestors.delete(value);
    }
  };
  return visit(input, 0);
}

export function hashContextInput(input: any): string {
  return `sha256:${createHash("sha256").update(canonicalContextJSON(input)).digest("hex")}`;
}
const cloneContextInput = (input: any) => JSON.parse(JSON.stringify(input));
// 活动链头仍按 Trace 隔离；完成后只保留同会话、同 Agent 调用可验证的轻量接续信息。
interface ContextHead {
  generation?: GenInfo;
  traceId: string;
  observationId: string;
  sourceSessionId: string;
  agentInvocationId: string | null;
  order: number;
  completed?: boolean;
  fullInput: any;
  fullInputBytes: number;
  envelope: any;
  chainNodes: number;
  chainBytes: number;
  retainedBytes?: number;
}
const incrementalContextHeads = new Map<string, ContextHead>();
const frozenGenerationInputs = new Map<string, string>();
const quarantinedGenerationIds = new Set<string>();
const lastContextBySession = new Map<string, ContextHead>();
const retainedContextHeads = new Map<string, ContextHead>();
let retainedContextHeadBytes = 0;
let incrementalContextHeadSequence = 0;
// 缓存只影响是否可接续；资源不足时回退 reset，不为保留历史而无限增加常驻内存。
const MAX_RETAINED_CONTEXT_HEADS = 128;
const MAX_RETAINED_CONTEXT_HEAD_BYTES = 64 * 1024 * 1024;
// 与重建器默认边界一致，达到上限前主动建立新 checkpoint，避免产生默认不可重建的长链。
const MAX_CONTEXT_CHAIN_NODES = 128;
const MAX_CONTEXT_CHAIN_BYTES = 64 * 1024 * 1024;
function contextContinuationScope(
  sessionId: string,
  agentInvocationId?: string | null,
) {
  return JSON.stringify([sessionId, agentInvocationId ?? null]);
}
function contextHeadCompleted(head?: ContextHead) {
  return !!(
    head &&
    (head.completed ||
      head.generation?.finalOutput ||
      head.generation?.responseEndTime) &&
    !head.generation?.inputCaptureFailed &&
    !head.generation?.incrementalAmbiguous
  );
}
function forgetRetainedContextHead(scope: string) {
  const old = retainedContextHeads.get(scope);
  if (!old) return;
  retainedContextHeadBytes = Math.max(
    0,
    retainedContextHeadBytes - (old.retainedBytes ?? 0),
  );
  retainedContextHeads.delete(scope);
}
/** Trace 结束不再强制 reset；仅归档已完成且未隔离的链头，不保留 GenInfo、输出或整段封套。 */
function retainCompletedContextHead(head: ContextHead) {
  const scope = contextContinuationScope(
    head.sourceSessionId,
    head.agentInvocationId,
  );
  const existing = retainedContextHeads.get(scope);
  // 旧 Trace 的迟到清理不能把已经完成的更新链头降级。
  if (existing && existing.order > head.order) return;
  if (!contextHeadCompleted(head)) {
    forgetRetainedContextHead(scope);
    return;
  }
  const metadata = {
    traceId: head.traceId,
    observationId: head.observationId,
    sourceSessionId: head.sourceSessionId,
    agentInvocationId: head.agentInvocationId,
    order: head.order,
    completed: true,
    envelope: {
      contextId: head.envelope.contextId,
      parentContextId: head.envelope.parentContextId,
      sequence: head.envelope.sequence,
      fullInputHash: head.envelope.fullInputHash,
    },
    chainNodes: head.chainNodes,
    chainBytes: head.chainBytes,
  };
  const retainedBytes =
    head.fullInputBytes + Buffer.byteLength(JSON.stringify(metadata), "utf8");
  forgetRetainedContextHead(scope);
  if (retainedBytes > MAX_RETAINED_CONTEXT_HEAD_BYTES) return;
  retainedContextHeads.set(scope, {
    ...metadata,
    fullInput: head.fullInput,
    fullInputBytes: head.fullInputBytes,
    retainedBytes,
  });
  retainedContextHeadBytes += retainedBytes;
  while (
    retainedContextHeads.size > MAX_RETAINED_CONTEXT_HEADS ||
    retainedContextHeadBytes > MAX_RETAINED_CONTEXT_HEAD_BYTES
  ) {
    const oldest = retainedContextHeads.keys().next().value;
    if (oldest === undefined) break;
    forgetRetainedContextHead(oldest);
  }
}

/** 在请求归属可验证后冻结一次 input，后续 finalize、重挂父节点和补充 usage 均不得覆盖它。 */
function freezeGenerationInput(g: GenInfo) {
  const frozen = frozenGenerationInputs.get(g.genId);
  // 同一 generation 重复进入时复用原封套，不推进序号或创建新的上下文。
  if (frozen !== undefined) {
    g.generationData.input = frozen;
    return;
  }
  const fullInput = cloneContextInput(g.input || { messages: [], tools: [] });
  if (!Array.isArray(fullInput.messages) || !Array.isArray(fullInput.tools))
    throw new Error("Incremental input requires messages and tools arrays");
  const messages = fullInput.messages;
  const scope = JSON.stringify([
    g.traceId,
    g.sessionId,
    g.agentInvocationId ?? null,
  ]);
  const continuationScope = contextContinuationScope(
    g.sessionId,
    g.agentInvocationId,
  );
  const priorSession = lastContextBySession.get(g.sessionId);
  let previous = incrementalContextHeads.get(scope);
  // 尚未清理和已经清理的前序节点都可接续，但会话与 Agent 调用必须完全一致。
  if (
    priorSession &&
    priorSession.agentInvocationId === (g.agentInvocationId ?? null) &&
    (!previous || priorSession.order > previous.order)
  )
    previous = priorSession;
  const retained = retainedContextHeads.get(continuationScope);
  if (retained && (!previous || retained.order > previous.order))
    previous = retained;
  const serial = contextHeadCompleted(previous) && !g.incrementalAmbiguous;
  const isPrefix =
    previous &&
    previous.fullInput.messages.length <= messages.length &&
    previous.fullInput.messages.every(
      (message: any, index: number) =>
        canonicalContextJSON(message) === canonicalContextJSON(messages[index]),
    );
  const extraFields =
    Object.keys(fullInput).some(
      (key) => key !== "messages" && key !== "tools",
    ) ||
    (previous &&
      Object.keys(previous.fullInput).some(
        (key) => key !== "messages" && key !== "tools",
      ));
  // 仅取消“Trace 变化”这一强制 reset 原因；不确定归属、非前缀和额外字段仍建立独立 reset。
  let delta = !!(previous && serial && isPrefix && !extraFields);
  let resetReason = previous
    ? !serial
      ? "ambiguous_concurrency"
      : extraFields
        ? "additional_input_fields"
        : "non_prefix"
    : priorSession
      ? "invocation_changed"
      : "first_request";
  const parentSessionId = subagentParentBySession.get(g.sessionId);
  const parentHead = parentSessionId
    ? lastContextBySession.get(parentSessionId)
    : undefined;
  // 同一规范化结果同时用于哈希和缓存字节计数，避免为新缓存增加一次完整序列化。
  const canonicalFullInput = canonicalContextJSON(fullInput);
  const fullInputHash = `sha256:${createHash("sha256").update(canonicalFullInput).digest("hex")}`;
  const makeEnvelope = () => {
    const baseMessages = delta ? previous!.fullInput.messages.length : 0;
    return {
      schema: INCREMENTAL_CONTEXT_SCHEMA,
      canonicalizationVersion: CANONICALIZATION_VERSION,
      mode: delta ? "delta" : "reset",
      traceId: g.traceId,
      contextId: delta ? previous!.envelope.contextId : `ctx_${generateUUID()}`,
      sourceSessionId: g.sessionId,
      agentInvocationId: g.agentInvocationId ?? null,
      parentContextId: delta
        ? previous!.envelope.parentContextId
        : parentHead?.traceId === g.traceId &&
            !parentHead.generation?.inputCaptureFailed
          ? parentHead.envelope.contextId
          : null,
      sequence: delta ? previous!.envelope.sequence + 1 : 1,
      previous: delta
        ? {
            observationId: previous!.observationId,
            // 只在跨 Trace 边显式携带前驱 Trace；旧同 Trace 封套的 previous 形状保持不变。
            ...(previous!.traceId !== g.traceId
              ? { traceId: previous!.traceId }
              : {}),
            sequence: previous!.envelope.sequence,
            fullInputHash: previous!.envelope.fullInputHash,
          }
        : null,
      fullInputHash,
      counts: {
        baseMessages,
        addedMessages: messages.length - baseMessages,
        fullMessages: messages.length,
      },
      ...(delta
        ? {
            messagesAdded: messages.slice(baseMessages),
            tools: fullInput.tools || [],
          }
        : { resetInput: fullInput, resetReason }),
    };
  };
  let envelope = makeEnvelope();
  // 重建端累计的是规范化封套字节，而不是外层 HTTP JSON 或重建后的 full input。
  let envelopeBytes = Buffer.byteLength(canonicalContextJSON(envelope), "utf8");
  if (
    delta &&
    (previous!.chainNodes + 1 > MAX_CONTEXT_CHAIN_NODES ||
      previous!.chainBytes + envelopeBytes > MAX_CONTEXT_CHAIN_BYTES)
  ) {
    delta = false;
    resetReason = "reconstruction_limit";
    envelope = makeEnvelope();
    envelopeBytes = Buffer.byteLength(canonicalContextJSON(envelope), "utf8");
  }
  const encoded = JSON.stringify(envelope);
  frozenGenerationInputs.set(g.genId, encoded);
  g.generationData.input = encoded;
  // 只提取已有的短诊断标识，metadata 不复制整段系统提示词。
  const systemText = fullInput.messages
    .filter((message: any) => message?.role === "system")
    .map((message: any) =>
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .filter(
                (part: any) =>
                  part?.type === "text" && typeof part.text === "string",
              )
              .map((part: any) => part.text)
              .join("\n")
          : "",
    )
    .join("\n");
  const sdtTrace = systemText.match(/\[sdt_trace:([^\]\r\n]{1,512})\]/)?.[1];
  if (sdtTrace)
    g.generationData.metadata = {
      ...g.generationData.metadata,
      incremental_sdt_trace: sdtTrace,
    };
  // g.input 保持独立完整快照；缓存不持有已结束 generation 的输出和生命周期对象。
  const head: ContextHead = {
    generation: g,
    traceId: g.traceId,
    observationId: g.genId,
    sourceSessionId: g.sessionId,
    agentInvocationId: g.agentInvocationId ?? null,
    order: ++incrementalContextHeadSequence,
    fullInput,
    fullInputBytes: Buffer.byteLength(canonicalFullInput, "utf8"),
    envelope,
    chainNodes: delta ? previous!.chainNodes + 1 : 1,
    chainBytes: delta ? previous!.chainBytes + envelopeBytes : envelopeBytes,
  };
  incrementalContextHeads.set(scope, head);
  lastContextBySession.set(g.sessionId, head);
  // 新活动链头已接管，同一 scope 不再额外保留旧的归档快照。
  forgetRetainedContextHead(continuationScope);
  g.requestMessagesSnapshot = undefined;
  g.requestSnapshotBound = false;
}
/** 仅保护本插件生成的 ctxgen_ 节点；已有普通 generation 的上报行为保持不变。 */
function protectedGenerationInput(id: string, input: any) {
  if (!id.startsWith("ctxgen_")) return input;
  const frozen = frozenGenerationInputs.get(id);
  if (frozen === undefined)
    throw new Error("Incremental generation input was not frozen");
  return frozen;
}

// 复用原重试队列，仅为不可变 input create 增加持久化；只有该事件 ID 的明确 ACK 才能删除。
// 普通工具与更新事件保持原策略；恢复数据含请求内容，文件中不写入明文凭据。
let criticalInputOutboxFile: string | undefined;
let criticalInputOutboxDirectory: string | undefined;
let criticalInputOutboxBinding: any;
const criticalInputOutbox = new Map<string, any>();
/** 绑定唯一的上报目标与项目，隔离凭据指纹不同的恢复数据，并准备私有事件目录。 */
function configureCriticalInputOutbox(projectId: string | null) {
  if (!projectId || !publicKey || !secretKey) return;
  const target = process.env.LANGFUSE_BASE_URL || LANGFUSE_BASE_URL;
  // 磁盘只保存凭据指纹；不同目标、项目或凭据不能混用待发送事件。
  const credentialRef = createHash("sha256")
    .update(`${publicKey}\0${secretKey}`)
    .digest("hex");
  const binding = { target, projectId, credentialRef };
  if (
    criticalInputOutboxBinding &&
    canonicalContextJSON(binding) !==
      canonicalContextJSON(criticalInputOutboxBinding)
  )
    throw new Error(
      "Incremental outbox target/credential binding cannot change during a run",
    );
  criticalInputOutboxBinding = binding;
  const bindingHash = createHash("sha256")
    .update(canonicalContextJSON(binding))
    .digest("hex");
  const directory =
    process.env.LANGFUSE_INCREMENTAL_OUTBOX_DIR ||
    join(TESTAGENT_DATA_DIR, "langfuse-incremental-outbox");
  if (resolve(directory) !== directory)
    throw new Error("Incremental outbox directory must be absolute");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Incremental outbox directory must be private");
  chmodSync(directory, 0o700);
  // 旧聚合文件仅用于升级恢复；逐事件文件避免并行插件用各自旧快照互相覆盖。
  criticalInputOutboxFile = join(directory, `${bindingHash}.json`);
  criticalInputOutboxDirectory = join(directory, `${bindingHash}.events`);
  mkdirSync(criticalInputOutboxDirectory, { recursive: true, mode: 0o700 });
  assertPrivateOutboxDirectory();
  // 同步父目录中的新子目录入口，避免首次创建后崩溃时只保住文件内容。
  syncCriticalInputOutboxDirectory(directory);
}
/** 每次读写都重新检查目录，拒绝符号链接或被替换的非目录对象。 */
function assertPrivateOutboxDirectory() {
  if (!criticalInputOutboxDirectory)
    throw new Error("Incremental outbox is unavailable");
  const stat = lstatSync(criticalInputOutboxDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Incremental outbox directory must be private");
  chmodSync(criticalInputOutboxDirectory, 0o700);
}
/** 恢复文件只允许普通单链接文件；不存在的文件可由独占临时文件安全创建。 */
function assertPrivateOutboxFile(file: string) {
  if (!existsSync(file)) return;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    throw new Error("Incremental outbox must be a regular private file");
  chmodSync(file, 0o600);
}
function syncCriticalInputOutboxDirectory(directory: string) {
  // Windows 不支持按同一方式 fsync 目录；保留现有平台分支，文件内容仍先 fsync。
  if (process.platform === "win32") return;
  const fd = openSync(directory, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function criticalInputEventFile(eventId: string) {
  if (!criticalInputOutboxDirectory)
    throw new Error("Incremental outbox is unavailable");
  // 不把事件 ID 拼进路径，避免路径分隔符影响持久化边界。
  return join(
    criticalInputOutboxDirectory,
    `${createHash("sha256").update(eventId).digest("hex")}.json`,
  );
}
/** 每个稳定事件 ID 单独原子落盘，避免重写其他实例尚未确认的事件。 */
function saveCriticalInputEvent(event: any) {
  assertPrivateOutboxDirectory();
  const file = criticalInputEventFile(event.id);
  assertPrivateOutboxFile(file);
  const temp = `${file}.${process.pid}.${generateUUID()}.tmp`;
  // 临时文件独占创建，避免同进程中的两个插件实例共用一个临时路径。
  const fd = openSync(
    temp,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    try {
      writeFileSync(
        fd,
        JSON.stringify({
          version: 2,
          binding: criticalInputOutboxBinding,
          event,
        }),
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    chmodSync(file, 0o600);
    syncCriticalInputOutboxDirectory(criticalInputOutboxDirectory!);
  } finally {
    // 只清理本次独占创建的临时文件；清理失败不覆盖原始读写异常。
    try {
      unlinkSync(temp);
    } catch {}
  }
}
function isCriticalInputEvent(event: any) {
  return (
    event?.type === "generation-create" &&
    typeof event?.body?.id === "string" &&
    event.body.id.startsWith("ctxgen_") &&
    event.body.input !== undefined
  );
}
/** 重放前验证事件种类与封套 Trace，错误数据显式拒绝，不能跨绑定恢复。 */
function validateCriticalInputEvent(event: any) {
  if (!isValidIngestionEvent(event) || !isCriticalInputEvent(event))
    throw new Error("Invalid incremental outbox event");
  const envelope =
    typeof event.body.input === "string"
      ? JSON.parse(event.body.input)
      : event.body.input;
  if (
    envelope.schema !== INCREMENTAL_CONTEXT_SCHEMA ||
    envelope.traceId !== event.body.traceId
  )
    throw new Error("Invalid incremental outbox envelope");
}
/** 只在首次入队时持久化关键 create；同一事件后续重试复用原记录。 */
function persistCriticalInputEvents(events: any[]) {
  for (const event of events) {
    if (!isCriticalInputEvent(event) || criticalInputOutbox.has(event.id))
      continue;
    const snapshot = cloneContextInput(toUploadIngestionEvent(event));
    // 原子落盘完成后才标记为已持久化；失败事件下次可以重新尝试。
    saveCriticalInputEvent(snapshot);
    criticalInputOutbox.set(event.id, snapshot);
  }
}
/** 精确按 ACK 事件 ID 删除，其他实例先删掉同一事件时保持幂等。 */
function acknowledgeCriticalInputEvents(successes: any[]) {
  for (const success of successes) {
    if (!criticalInputOutbox.has(success.id)) continue;
    const file = criticalInputEventFile(success.id);
    assertPrivateOutboxDirectory();
    // 只删除这个明确 ACK 的事件；其他实例已经删除同一事件时视为幂等成功。
    try {
      assertPrivateOutboxFile(file);
      unlinkSync(file);
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
    syncCriticalInputOutboxDirectory(criticalInputOutboxDirectory!);
    criticalInputOutbox.delete(success.id);
  }
}
/** 先迁移旧聚合文件，再扫描独立事件；迁移失败保留旧数据，以便下次继续恢复。 */
function replayCriticalInputEvents() {
  if (!criticalInputOutboxFile || !criticalInputOutboxDirectory) return;
  assertPrivateOutboxDirectory();
  if (existsSync(criticalInputOutboxFile)) {
    let stored: any;
    try {
      assertPrivateOutboxFile(criticalInputOutboxFile);
      stored = JSON.parse(readFileSync(criticalInputOutboxFile, "utf8"));
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (stored !== undefined) {
      if (
        stored?.version !== 1 ||
        canonicalContextJSON(stored.binding) !==
          canonicalContextJSON(criticalInputOutboxBinding) ||
        !Array.isArray(stored.events)
      )
        throw new Error("Incremental outbox binding mismatch");
      for (const event of stored.events) validateCriticalInputEvent(event);
      // 全部事件写入独立文件后才删除旧文件；中途失败保留旧文件，重试仍安全。
      for (const event of stored.events) saveCriticalInputEvent(event);
      try {
        unlinkSync(criticalInputOutboxFile);
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
      }
      syncCriticalInputOutboxDirectory(dirname(criticalInputOutboxFile));
    }
  }
  for (const name of readdirSync(criticalInputOutboxDirectory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = join(criticalInputOutboxDirectory, name);
    let stored: any;
    try {
      assertPrivateOutboxFile(file);
      stored = JSON.parse(readFileSync(file, "utf8"));
    } catch (error: any) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (
      stored.version !== 2 ||
      canonicalContextJSON(stored.binding) !==
        canonicalContextJSON(criticalInputOutboxBinding)
    )
      throw new Error("Incremental outbox binding mismatch");
    validateCriticalInputEvent(stored.event);
    if (criticalInputEventFile(stored.event.id) !== file)
      throw new Error("Incremental outbox event identity mismatch");
    criticalInputOutbox.set(stored.event.id, stored.event);
  }
  enqueueFailedIngestionEvents([...criticalInputOutbox.values()]);
  scheduleBackgroundIngestionDrain();
}

// testagent_change start - helper function to detect cloud mode
function isCloudMode(): boolean {
  return (
    process.env["TESTAGENT_CLOUD_MODE"] === "1" ||
    existsSync("/etc/tscode-cloud-mode")
  );
}
// testagent_change end

let baseMetadata: (
  sessionId?: string,
  traceId?: string,
) => Record<string, string>;

// ==================== 会话管理 ====================

let currentSessionId: string | null = null;
let rootSessionId: string | null = null; // 主session ID
const sessionToTrace = new Map<string, string>(); // sessionId -> traceId
const sessionToAgentSpan = new Map<string, string>(); // subagent session -> agent span id
export interface PendingSubagentLaunch {
  traceId: string;
  agentSpanId: string;
  callID?: string;
  description?: string;
  subagentType?: string;
}

interface PendingSubagentSession {
  sessionId: string;
  title?: string;
  agent?: string;
}

interface ResolvedSessionParent {
  parentSessionId: string;
  title?: string;
  agent?: string;
}

const pendingSubagents = new Map<string, PendingSubagentLaunch[]>(); // parent session -> pending subagents
const generatedTraceIds = new Set<string>(); // trace ids generated as fallback before opencode messageID is available
// A session becomes terminal for its current trace after either lifecycle end
// event. `chat.message` may reuse an OpenCode session for a later trace, which
// explicitly clears this marker when that new turn starts.
const idleSessionIds = new Set<string>();
const sessionTerminalDetails = new Map<
  string,
  { source: SessionTerminalSource; errorMessage?: string }
>();
const createdSessionIds = new Set<string>();
const sessionCreatedWaiters = new Map<string, (() => void)[]>();
let sessionParentResolver:
  | ((sessionId: string) => Promise<ResolvedSessionParent | undefined>)
  | undefined;
// This wait is only used for a session whose creation event has not arrived;
// it is intentionally per-session so concurrent top-level conversations are
// never serialized. Child-session creation can lag hook callbacks noticeably.
const SESSION_CREATED_WAIT_MS = 1000;
const SESSION_PARENT_LOOKUP_TIMEOUT_MS = 300;
// Plugin events may be delivered out of order: session.idle can arrive just
// before the final step-finish event that contains usage and finish reason.
const SESSION_IDLE_FINALIZATION_WAIT_MS = 1000;
// Let out-of-order part snapshots settle after step-finish without waiting for
// the whole session/trace. The timer is reset by every late text/reasoning part.
const OBSERVATION_COMPLETION_QUIET_MS = 250;
// Completion IDs are short-lived deduplication tombstones. Normal trace
// cleanup removes them immediately; these limits protect against traces that
// never reach session.idle because of a crash or missing lifecycle event.
const COMPLETED_OBSERVATION_STATE_TTL_MS = 6 * 60 * 60 * 1000;
const COMPLETED_OBSERVATION_STATE_MONITOR_INTERVAL_MS = 60 * 1000;
const MAX_COMPLETED_OBSERVATIONS_PER_TRACE = 10_000;
const MAX_COMPLETED_OBSERVATIONS_TOTAL = 50_000;
const MAX_COMPLETED_OBSERVATION_TRACES = 1_000;
type SessionTerminalSource = "session.idle" | "session.error";
type SkillLifecycleEndSource = "next-skill" | SessionTerminalSource;
const pendingSessionFinalizations = new Map<
  string,
  {
    traceId: string;
    source: SessionTerminalSource;
    errorMessage?: string;
    agentInvocationId?: string;
  }
>();

function generateSessionId(): string {
  return generateUUID();
}

const sessionIdMap = new Map<string, string>();

function getSessionId(inputSessionId?: string): string {
  if (inputSessionId) {
    currentSessionId = inputSessionId;
    sessionIdMap.set(inputSessionId, inputSessionId);
  } else if (!currentSessionId) {
    currentSessionId = generateSessionId();
  }
  return currentSessionId;
}

// ==================== 批量数据结构定义 ====================

/**
 * 批量上传的 Trace 数据结构
 */
interface TraceBatch {
  id: string;
  name: string;
  sessionId: string;
  input: string;
  output?: string;
  tags: string[];
  metadata: Record<string, any>;
  generations: GenerationData[];
  spans: SpanData[];
}

/**
 * Generation 数据结构
 */
interface GenerationData {
  id: string;
  traceId: string;
  parentObservationId?: string;
  name: string;
  model: string;
  modelParameters: Record<string, any>;
  input: any;
  output?: any;
  startTime: string;
  endTime?: string;
  completionStartTime?: string;
  usage?: { input: number; output: number; total: number };
  metadata: Record<string, any>;
  tags: string[];
}

/**
 * Span 数据结构
 */
interface SpanData {
  id: string;
  traceId: string;
  parentObservationId?: string;
  name: string;
  input: any;
  output?: any;
  startTime: string;
  endTime?: string;
  metadata: Record<string, any>;
  tags: string[];
  level?: string;
}

/**
 * GenInfo - 运行时 generation 跟踪
 */
interface GenInfo {
  traceId: string;
  genId: string;
  sessionId: string;
  // A resumed child session can serve several task invocations. Capture the
  // request's wrapper once so late response parts keep their original owner.
  agentInvocationId?: string;
  parentObservationId?: string;
  selectedModel?: string;
  apiId?: string;
  resolvedModel: string;
  modelName: string;
  startTime: Date;
  completionStartTime: Date | null;
  // The response can end before the late step-finish event that carries usage.
  // Keep that boundary so finalization never stretches it to session.idle.
  responseEndTime: Date | null;
  stepNumber: number;
  output: string;
  parts: string[];
  // OpenCode emits text/reasoning as mutable message parts. Keep the latest
  // value per part instead of appending every message.part.updated snapshot.
  textPartSnapshots: Map<string, GenerationTextPartSnapshot>;
  textPartSequence: number;
  toolCalls: Array<{ toolCallId: string; name: string; args: any }>;
  toolResults?: Array<{
    toolCallId: string;
    name: string;
    output: string;
    index: number;
    args: any;
    metadata?: any;
  }>;
  isSkillChild: boolean;
  hasUsage: boolean;
  finalOutput: {
    text: string;
    tool_calls?: any[];
    usage?: any;
    finish_reason?: string;
  } | null;
  assistantMessageId?: string;
  modelParameters: Record<string, any>;
  input: any;
  generationData: GenerationData;
  pendingSequence: number;
  // 增量采集的请求归属证据；无法证明归属时隔离该 LLM 节点，不猜测或借用其他请求的输入。
  incrementalAmbiguous?: boolean;
  requestUserMessageId?: string;
  requestMessagesSnapshot?: any[];
  requestSnapshotBound?: boolean;
  inputCaptureFailed?: boolean;
}

interface GenerationTextPartSnapshot {
  partId: string;
  type: "text" | "reasoning" | "unknown";
  text: string;
  sequence: number;
  complete: boolean;
}

/**
 * Skill 上下文接口
 */
interface SkillContext {
  spanId: string;
  traceId: string;
  gens: GenInfo[];
  parentSpanId?: string;
  isSubagent: boolean;
}

interface SkillInfo {
  skillName: string;
  skillId?: string;
  skillSpanId: string;
}

type ToolResultSnapshot = {
  output: any;
  metadata?: any;
  title?: string;
  completedAt?: Date;
  toolStatus?: string;
  toolPartCompleted?: boolean;
  toolCompletionSource?: string;
};

// ==================== 全局状态管理 ====================

// 批量上传数据存储: traceId -> TraceBatch
const traceBatches = new Map<string, TraceBatch>();

// 存储每个 trace 的 generation 列表
const gens = new Map<string, GenInfo[]>();

// 存储工具调用的 Span ID
const toolSpanIds = new Map<string, string>();
const toolCallInfos = new Map<
  string,
  {
    spanId: string;
    traceId: string;
    sessionId: string;
    toolName?: string;
    agentSpanId?: string;
  }
>();
const sessionSpanIds = new Map<string, Set<string>>();
interface SubagentInvocation {
  agentSpanId: string;
  traceId: string;
  parentSessionId: string;
  childSessionId?: string;
  sequence: number;
  observationIds: Set<string>;
  assistantOutput?: string;
}
const subagentInvocations = new Map<string, SubagentInvocation>();
const observationInvocationOwners = new Map<string, string>();
let subagentInvocationSequence = 0;
const traceSkillInfos = new Map<string, SkillInfo[]>();
const observationSkillInfoCounts = new Map<string, number>();
// Fallback grouping parent for hooks that arrive before their session has been
// associated. The session-scoped context below remains the primary source so
// concurrent sessions on the same trace cannot overwrite one another.
const activeSkillSpanByTrace = new Map<string, string>();
const pendingSkillSpans = new Map<string, SpanData>();

// 工具结果有时先出现在 message.part.updated，随后 tool.execute.after 的 output 仍为 null。
// 按 callID 缓存已完成结果，用来回填同一个 TOOL span。
const toolResultSnapshots = new Map<string, ToolResultSnapshot>();

// The most recently invoked skill remains the grouping parent for its session
// until another skill replaces it or its owning Agent terminates. Keep this
// session-scoped: a trace-wide slot would leak ownership between concurrent
// sessions.
const activeSkillContexts = new Map<
  string,
  { callID: string; context: SkillContext }
>();

// 全局 generation 列表
const allGenerations: GenInfo[] = [];

// 当前活跃的 generation 队列（按 session 维护，避免主/子 agent 相互覆盖，也避免多 step 事件交错互相覆盖）
const activeGenerations = new Map<string, GenInfo[]>();
// chat.params has no assistant message ID and may be invoked for a request that
// never produces a streamed response. Keep it pending until a concrete message
// part proves that the LLM call exists.
const pendingGenerations = new Map<string, GenInfo[]>();
// 在首个 await 前登记请求，覆盖真正同时进入 chat.params 的情况。
const inFlightGenerationCaptures = new Map<
  string,
  Set<{ ambiguous: boolean }>
>();
let pendingGenerationSequence = 0;

// 记录用户在消息阶段选择的模型，避免网关降级后丢失原始选择
const selectedModelsBySession = new Map<string, string>();

// 当前活跃的 Trace ID
let currentTraceId: string | null = null;

// 已经发起过 trace-create 的 trace，避免多轮 chat.message 重复创建同一条 trace。
const uploadedTraceIds = new Set<string>();

// 数据上报失败后只保留在当前进程内存中；服务重启后不恢复历史失败数据。
const failedIngestionEvents: any[] = [];
let retryingFailedIngestionEvents = false;
// const oversizedIngestionObservationKeys = new Set<string>()
const MAX_FAILED_INGESTION_EVENTS = 500;
const MAX_FAILED_INGESTION_QUEUE_BYTES = 5 * 1024 * 1024;
const FAILED_INGESTION_RETRY_BASE_DELAY_MS = 1000;
const FAILED_INGESTION_RETRY_MAX_DELAY_MS = 60_000;
const MAX_FAILED_INGESTION_RETRY_ATTEMPTS = 3;
const BACKGROUND_BATCHES_BEFORE_FAILED_RETRY = 10;
const TRACE_UPSERT_DEBOUNCE_MS = 250;
const FLUSH_BACKGROUND_UPLOAD_TIMEOUT_MS = 1000;
const INGESTION_FAILURE_LOG_INTERVAL_MS = 60_000;
let handlersInstalled = false; // testagent_change
const BACKGROUND_INGESTION_BATCH_SIZE = 50;
const FAILED_INGESTION_RETRY_BATCH_SIZE = 50;
const FAILED_INGESTION_RETRY_ENABLED = true;
const MAX_BACKGROUND_INGESTION_EVENTS = 10000;
const MAX_BACKGROUND_INGESTION_BYTES = 5 * 1024 * 1024;
let backgroundIngestionEvents: any[] = [];
let backgroundIngestionHead = 0;
let backgroundIngestionBytes = 0;
let backgroundIngestionDrainPromise: Promise<void> | null = null;
let backgroundIngestionDrainScheduled = false;
let backgroundIngestionDrainTimer: ReturnType<typeof setTimeout> | null = null;
let backgroundIngestionDrainScheduledAt = 0;
let failedIngestionQueueBytes = 0;
let failedIngestionRetryAttempt = 0;
let failedIngestionNextRetryAt = 0;
let backgroundBatchesSinceFailedRetry = 0;
let lastIngestionFailureLogAt = 0;
let lastFailedIngestionQueueDropLogAt = 0;
const pendingTraceUpserts = new Map<string, TraceBatch>();
const lastEnqueuedTraceSnapshots = new Map<string, string>();
let traceUpsertTimer: ReturnType<typeof setTimeout> | null = null;
const pendingBackgroundUpdateEvents = new Map<string, number>();
const failedIngestionUpdateEventIds = new Map<string, Set<string>>();
const ingestionEventByteLengths = new WeakMap<object, number>();
const completedObservationIdsByTrace = new Map<string, Set<string>>();
const completedObservationTraceTouchedAt = new Map<string, number>();
let completedObservationIdCount = 0;
let completedObservationStateMonitorTimer: ReturnType<
  typeof setInterval
> | null = null;
const pendingCompletedObservationEvictions = {
  capacity: { observationCount: 0, traceCount: 0 },
  timeout: { observationCount: 0, traceCount: 0 },
};
const generationCompletionTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();
let shutdownFlushPromise: Promise<void> | null = null;
let shutdownFlushCompleted = false;

function reportCompletedObservationState() {
  const tags = {
    type: "observationCompletionDedup",
    reason: "periodic",
  };
  trackEvent("metric", {
    metricName:
      "plugin.langfuse.observation_completion.dedup.observation_count",
    metricValue: completedObservationIdCount,
    tags,
  });
  trackEvent("metric", {
    metricName: "plugin.langfuse.observation_completion.dedup.trace_count",
    metricValue: completedObservationIdsByTrace.size,
    tags,
  });
}

function recordCompletedObservationStateEviction(
  reason: "capacity" | "timeout",
  observationCount: number,
  traceCount: number,
) {
  if (observationCount <= 0 && traceCount <= 0) return;
  pendingCompletedObservationEvictions[reason].observationCount +=
    observationCount;
  pendingCompletedObservationEvictions[reason].traceCount += traceCount;
}

function flushCompletedObservationStateEvictionLog() {
  const capacity = { ...pendingCompletedObservationEvictions.capacity };
  const timeout = { ...pendingCompletedObservationEvictions.timeout };
  const observationCount = capacity.observationCount + timeout.observationCount;
  const traceCount = capacity.traceCount + timeout.traceCount;
  if (observationCount <= 0 && traceCount <= 0) return;

  pendingCompletedObservationEvictions.capacity.observationCount = 0;
  pendingCompletedObservationEvictions.capacity.traceCount = 0;
  pendingCompletedObservationEvictions.timeout.observationCount = 0;
  pendingCompletedObservationEvictions.timeout.traceCount = 0;
  // Capacity/timeout cleanup can happen repeatedly on an abnormal long-lived
  // trace. Aggregate it into at most one log per monitor interval and do not
  // turn internal dedup housekeeping into high-volume telemetry.
  trackEvent("log", {
    level: "warn",
    message: "聚合清理 observation 完成去重状态",
    data: {
      observationCount,
      traceCount,
      capacity,
      timeout,
      remainingObservationCount: completedObservationIdCount,
      remainingTraceCount: completedObservationIdsByTrace.size,
    },
  });
}

function clearCompletedObservationTrace(traceId: string) {
  const observationIds = completedObservationIdsByTrace.get(traceId);
  if (!observationIds) {
    completedObservationTraceTouchedAt.delete(traceId);
    return 0;
  }

  const removedCount = observationIds.size;
  completedObservationIdsByTrace.delete(traceId);
  completedObservationTraceTouchedAt.delete(traceId);
  completedObservationIdCount = Math.max(
    0,
    completedObservationIdCount - removedCount,
  );
  return removedCount;
}

function hasCompletedObservation(traceId: string, observationId: string) {
  const observationIds = completedObservationIdsByTrace.get(traceId);
  if (!observationIds?.has(observationId)) return false;
  completedObservationTraceTouchedAt.set(traceId, Date.now());
  return true;
}

function enforceCompletedObservationStateLimits(currentTraceId: string) {
  let evictedObservationCount = 0;
  let evictedTraceCount = 0;
  const currentTraceObservationIds =
    completedObservationIdsByTrace.get(currentTraceId);
  while (
    currentTraceObservationIds &&
    currentTraceObservationIds.size > MAX_COMPLETED_OBSERVATIONS_PER_TRACE
  ) {
    const oldestObservationId = currentTraceObservationIds.values().next()
      .value as string | undefined;
    if (!oldestObservationId) break;
    currentTraceObservationIds.delete(oldestObservationId);
    completedObservationIdCount = Math.max(0, completedObservationIdCount - 1);
    evictedObservationCount += 1;
  }

  if (
    completedObservationIdCount > MAX_COMPLETED_OBSERVATIONS_TOTAL ||
    completedObservationIdsByTrace.size > MAX_COMPLETED_OBSERVATION_TRACES
  ) {
    const tracesByAge = [...completedObservationIdsByTrace.keys()].sort(
      (left, right) =>
        (completedObservationTraceTouchedAt.get(left) ?? 0) -
        (completedObservationTraceTouchedAt.get(right) ?? 0),
    );
    for (const traceId of tracesByAge) {
      if (
        completedObservationIdCount <= MAX_COMPLETED_OBSERVATIONS_TOTAL &&
        completedObservationIdsByTrace.size <= MAX_COMPLETED_OBSERVATION_TRACES
      ) {
        break;
      }
      const removedCount = clearCompletedObservationTrace(traceId);
      if (removedCount > 0) {
        evictedObservationCount += removedCount;
        evictedTraceCount += 1;
      }
    }
  }

  recordCompletedObservationStateEviction(
    "capacity",
    evictedObservationCount,
    evictedTraceCount,
  );
}

function markCompletedObservation(traceId: string, observationId: string) {
  let observationIds = completedObservationIdsByTrace.get(traceId);
  if (!observationIds) {
    observationIds = new Set<string>();
    completedObservationIdsByTrace.set(traceId, observationIds);
  }
  if (observationIds.has(observationId)) {
    completedObservationTraceTouchedAt.set(traceId, Date.now());
    return false;
  }

  observationIds.add(observationId);
  completedObservationTraceTouchedAt.set(traceId, Date.now());
  completedObservationIdCount += 1;
  enforceCompletedObservationStateLimits(traceId);
  return observationIds.has(observationId);
}

function sweepCompletedObservationState(now = Date.now()) {
  let evictedObservationCount = 0;
  let evictedTraceCount = 0;
  for (const [traceId, touchedAt] of [...completedObservationTraceTouchedAt]) {
    if (now - touchedAt < COMPLETED_OBSERVATION_STATE_TTL_MS) continue;
    const removedCount = clearCompletedObservationTrace(traceId);
    if (removedCount > 0) {
      evictedObservationCount += removedCount;
      evictedTraceCount += 1;
    }
  }
  recordCompletedObservationStateEviction(
    "timeout",
    evictedObservationCount,
    evictedTraceCount,
  );
  flushCompletedObservationStateEvictionLog();
  reportCompletedObservationState();
}

function startCompletedObservationStateMonitor() {
  if (completedObservationStateMonitorTimer)
    clearInterval(completedObservationStateMonitorTimer);
  completedObservationStateMonitorTimer = setInterval(
    sweepCompletedObservationState,
    COMPLETED_OBSERVATION_STATE_MONITOR_INTERVAL_MS,
  );
  completedObservationStateMonitorTimer.unref?.();
  sweepCompletedObservationState();
}

function stopCompletedObservationStateMonitor() {
  if (!completedObservationStateMonitorTimer) return;
  clearInterval(completedObservationStateMonitorTimer);
  completedObservationStateMonitorTimer = null;
}

function clearAllCompletedObservationState() {
  completedObservationIdsByTrace.clear();
  completedObservationTraceTouchedAt.clear();
  completedObservationIdCount = 0;
  pendingCompletedObservationEvictions.capacity.observationCount = 0;
  pendingCompletedObservationEvictions.capacity.traceCount = 0;
  pendingCompletedObservationEvictions.timeout.observationCount = 0;
  pendingCompletedObservationEvictions.timeout.traceCount = 0;
}

function migrateCompletedObservationState(
  oldTraceId: string,
  newTraceId: string,
) {
  if (oldTraceId === newTraceId) return;
  const oldObservationIds = completedObservationIdsByTrace.get(oldTraceId);
  if (!oldObservationIds) return;

  const targetObservationIds =
    completedObservationIdsByTrace.get(newTraceId) ?? new Set<string>();
  const targetSizeBefore = targetObservationIds.size;
  for (const observationId of oldObservationIds)
    targetObservationIds.add(observationId);
  completedObservationIdsByTrace.set(newTraceId, targetObservationIds);
  completedObservationIdsByTrace.delete(oldTraceId);
  completedObservationIdCount -= oldObservationIds.size;
  completedObservationIdCount += targetObservationIds.size - targetSizeBefore;
  completedObservationIdCount = Math.max(0, completedObservationIdCount);
  completedObservationTraceTouchedAt.set(
    newTraceId,
    Math.max(
      completedObservationTraceTouchedAt.get(oldTraceId) ?? 0,
      completedObservationTraceTouchedAt.get(newTraceId) ?? 0,
      Date.now(),
    ),
  );
  completedObservationTraceTouchedAt.delete(oldTraceId);
  enforceCompletedObservationStateLimits(newTraceId);
}

function getCurrentSkillContext(
  sessionId?: string,
  traceId?: string,
): SkillContext | null {
  if (!sessionId) return null;
  const entry = activeSkillContexts.get(sessionId);
  if (!entry || (traceId && entry.context.traceId !== traceId)) return null;
  return entry.context;
}

/**
 * A skill has no native end event. Its logical scope ends when the same Agent
 * starts another skill, or when that Agent session itself terminates. Removing
 * only this session's context is the stack "pop": a child Agent cannot pop the
 * skill context owned by its parent session.
 */
function endActiveSkillLifecycle(
  sessionId: string,
  endedAt: Date,
  source: SkillLifecycleEndSource,
  errorMessage?: string,
) {
  const entry = activeSkillContexts.get(sessionId);
  if (!entry) return false;

  activeSkillContexts.delete(sessionId);
  if (
    activeSkillSpanByTrace.get(entry.context.traceId) === entry.context.spanId
  ) {
    activeSkillSpanByTrace.delete(entry.context.traceId);
  }

  const existingSpan = traceBatches
    .get(entry.context.traceId)
    ?.spans.find((span) => span.id === entry.context.spanId);
  if (!existingSpan) return false;

  const endTime = existingSpan.endTime ?? endedAt.toISOString();
  const toolAfterReceived = existingSpan.metadata?.toolAfterReceived === true;
  const hasOutput = hasOwn(existingSpan, "output");
  const incompleteAtError =
    source === "session.error" && (!toolAfterReceived || !hasOutput);
  const spanUpdates: Partial<SpanData> = {
    endTime,
    // An error is an authoritative terminal boundary even if the skill tool
    // never returned. Give the failed observation an explicit (possibly empty)
    // output so Langfuse can close it, while recording that its content was not
    // complete at the moment of termination.
    ...(source === "session.error" && !hasOutput ? { output: "" } : {}),
    ...(source === "session.error" ? { level: "ERROR" } : {}),
    metadata: {
      ...(existingSpan.metadata ?? {}),
      skillLifecycleEnded: true,
      skillLifecycleEndSource: source,
      ...(source === "session.error"
        ? {
            skillContentIncompleteAtCompletion: incompleteAtError,
            ...(!toolAfterReceived
              ? { skillToolAfterMissingAtCompletion: true }
              : {}),
            ...(!hasOutput ? { skillOutputMissingAtCompletion: true } : {}),
          }
        : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    },
  };
  updateSpanInBatch(entry.context.traceId, entry.context.spanId, spanUpdates);
  updateSpanImmediately(
    entry.context.traceId,
    entry.context.spanId,
    spanUpdates,
  );
  if (source === "session.error") {
    return emitSpanObservationCompleted(
      entry.context.traceId,
      entry.context.spanId,
      source,
      "error",
    );
  }

  // A normal lifecycle boundary must not publish a success completion until
  // tool.execute.after has supplied the authoritative skill metadata and an
  // output exists. If the hook is merely late, its handler retries this gate.
  return tryCompleteToolObservation(
    entry.context.traceId,
    entry.context.spanId,
  );
}

function appendTraceSkillInfo(traceId: string, skillInfo: SkillInfo) {
  const existing = traceSkillInfos.get(traceId) ?? [];
  traceSkillInfos.set(traceId, [...existing, skillInfo]);
}

function updateTraceSkillInfo(
  traceId: string,
  skillSpanId: string,
  updates: { skillName?: string; skillId?: string },
) {
  const existing = traceSkillInfos.get(traceId);
  if (!existing) return;

  const idx = existing.findIndex((item) => item.skillSpanId === skillSpanId);
  if (idx === -1) return;

  const next = [...existing];
  next[idx] = {
    ...next[idx],
    ...(updates.skillName ? { skillName: updates.skillName } : {}),
    ...(updates.skillId ? { skillId: updates.skillId } : {}),
  };
  traceSkillInfos.set(traceId, next);
}

function getTraceSkillInfo(
  traceId: string,
  count?: number,
): SkillInfo[] | undefined {
  const allSkillInfo = traceSkillInfos.get(traceId);
  const skillInfo =
    count === undefined ? allSkillInfo : allSkillInfo?.slice(0, count);
  return skillInfo && skillInfo.length > 0
    ? skillInfo.map((item) => ({
        skillName: item.skillName,
        ...(item.skillId ? { skillId: item.skillId } : {}),
        skillSpanId: item.skillSpanId,
      }))
    : undefined;
}

function withTraceSkillInfo(
  traceId: string,
  metadata: Record<string, any> = {},
) {
  const skillInfo = getTraceSkillInfo(traceId);
  return skillInfo ? { ...metadata, skillInfo } : metadata;
}

function observationSkillInfoKey(traceId: string, observationId: string) {
  return `${traceId}:${observationId}`;
}

function rememberObservationSkillInfoCount(
  traceId: string,
  observationId: string,
) {
  observationSkillInfoCounts.set(
    observationSkillInfoKey(traceId, observationId),
    traceSkillInfos.get(traceId)?.length ?? 0,
  );
}

function withoutSkillInfo(metadata: Record<string, any> = {}) {
  if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, "skillInfo"))
    return metadata;
  const { skillInfo: _skillInfo, ...rest } = metadata;
  return rest;
}

function withoutObservationCompletionFields(
  metadata: Record<string, any> = {},
) {
  const {
    finish_reason: _finishReason,
    toolPartCompleted: _toolPartCompleted,
    toolAfterReceived: _toolAfterReceived,
    toolCompletionSource: _toolCompletionSource,
    agentCompleted: _agentCompleted,
    agentCompletionSource: _agentCompletionSource,
    observationCompleted: _observationCompleted,
    observationCompletionSource: _observationCompletionSource,
    observationCompletionStatus: _observationCompletionStatus,
    observationCompletedAt: _observationCompletedAt,
    ...rest
  } = metadata || {};
  return rest;
}

function getObservationSubagentType(
  traceId: string,
  observationId: string,
): string | undefined {
  const batch = traceBatches.get(traceId);
  const observation =
    batch?.generations.find((generation) => generation.id === observationId) ??
    batch?.spans.find((span) => span.id === observationId);
  const subagentType = observation?.metadata?.subagentName;
  return typeof subagentType === "string" && subagentType.trim()
    ? subagentType
    : undefined;
}

/**
 * Mirror Langfuse's structural parent onto metadata so downstream consumers
 * can reconstruct the same observation tree using metadata alone.
 */
export function withParentObservationMetadata(
  metadata: Record<string, any> = {},
  parentObservationId?: string,
) {
  return parentObservationId
    ? { ...metadata, parentObservationId: parentObservationId }
    : metadata;
}

export function withObservationSessionMetadata(
  metadata: Record<string, any> = {},
  sessionId?: string,
) {
  return sessionId ? { ...metadata, sessionId } : metadata;
}

export function resolveRootSessionId(
  sessionId?: string,
  parentBySession: ReadonlyMap<string, string> = subagentParentBySession,
): string | undefined {
  if (!sessionId) return undefined;
  const visited = new Set<string>();
  let ownerSessionId = sessionId;
  while (!visited.has(ownerSessionId)) {
    visited.add(ownerSessionId);
    const parentSessionId = parentBySession.get(ownerSessionId);
    if (!parentSessionId) break;
    ownerSessionId = parentSessionId;
  }
  return ownerSessionId;
}

function getTraceOwnerSessionId(
  sessionId?: string,
  traceId?: string,
): string | undefined {
  // 批次内部保留原生会话 ID；对外的逻辑归属单独沿父会话链解析。
  const batch = traceId ? traceBatches.get(traceId) : undefined;
  const nativeSessionId = batch?.sessionId ?? sessionId;
  const liveOwnerSessionId = resolveRootSessionId(nativeSessionId);
  // 优先采用当前父链，让晚到的真实父会话信息能够纠正此前的推断。
  if (liveOwnerSessionId !== nativeSessionId) return liveOwnerSessionId;
  // 父子映射清理后，回退到已保存的归属快照，避免延迟上报退回子会话。
  return resolveRootSessionId(batch?.metadata.sessionId ?? nativeSessionId);
}

function withTraceSkillInfoForObservationUpdate(
  traceId: string,
  observationId: string,
  metadata: Record<string, any> = {},
) {
  if (observationId.startsWith("ctxgen_")) {
    // 原 metadata 被替换时保留短诊断标识，避免后续更新丢失节点定位信息。
    const summary = traceBatches
      .get(traceId)
      ?.generations.find((generation) => generation.id === observationId)
      ?.metadata?.incremental_sdt_trace;
    if (summary !== undefined)
      metadata = { ...metadata, incremental_sdt_trace: summary };
  }
  // LLM/tool updates often replace the whole metadata object. Once a node has
  // been associated with a subagent, keep that ownership marker on every later
  // partial/final update, including the completion snapshot.
  const existingSubagentType = getObservationSubagentType(
    traceId,
    observationId,
  );
  const metadataWithSubagentType =
    metadata.subagentName === undefined && existingSubagentType
      ? { ...metadata, subagentName: existingSubagentType }
      : metadata;
  const count = observationSkillInfoCounts.get(
    observationSkillInfoKey(traceId, observationId),
  );
  const skillInfo =
    count === undefined ? undefined : getTraceSkillInfo(traceId, count);
  return skillInfo && skillInfo.length > 0
    ? { ...metadataWithSubagentType, skillInfo }
    : withoutSkillInfo(metadataWithSubagentType);
}

function getLatestActiveGeneration(sessionId: string): GenInfo | undefined {
  const active = activeGenerations.get(sessionId);
  return active?.[active.length - 1];
}

function getNextFinishingGeneration(sessionId: string): GenInfo | undefined {
  const active = activeGenerations.get(sessionId);
  return active?.find((g) => !g.finalOutput) ?? active?.[0];
}

function getTextPartId(part: any): string | undefined {
  const partId = part?.id ?? part?.partID;
  return typeof partId === "string" && partId ? partId : undefined;
}

function findGenerationForTextPart(
  sessionId: string,
  partId?: string,
): GenInfo | undefined {
  if (!partId) return undefined;

  const active = activeGenerations.get(sessionId) ?? [];
  const activeMatch = [...active]
    .reverse()
    .find((g) => g.textPartSnapshots.has(partId));
  if (activeMatch) return activeMatch;

  // A final part snapshot can be delivered after step-finish. Retain the
  // ownership established by the initial part event so that late text can
  // repair the completed generation without losing its usage data.
  return [...allGenerations]
    .reverse()
    .find((g) => g.sessionId === sessionId && g.textPartSnapshots.has(partId));
}

function getActiveGenerationForPart(
  sessionId: string,
  part: any,
): GenInfo | undefined {
  const active = activeGenerations.get(sessionId);
  const messageId = part?.messageID;

  if (messageId && active?.length) {
    const matching = active.find((g) => g.assistantMessageId === messageId);
    if (matching) return matching;

    const unbound =
      part.type === "step-finish"
        ? active.find((g) => !g.assistantMessageId && !g.finalOutput)
        : [...active]
            .reverse()
            .find((g) => !g.assistantMessageId && !g.finalOutput);
    if (unbound) {
      unbound.assistantMessageId = messageId;
      return unbound;
    }

    // A part with an assistant message ID must never be assigned to a
    // generation belonging to another assistant message.
    return undefined;
  }

  return part.type === "step-finish"
    ? getNextFinishingGeneration(sessionId)
    : getLatestActiveGeneration(sessionId);
}

function isGenerationPart(part: any) {
  if (["step-start", "step-finish", "text", "reasoning"].includes(part?.type))
    return true;
  // A running tool proves the LLM step exists. A completed tool can be a late
  // event from a prior assistant message and must not activate a new request.
  return part?.type === "tool" && part.state?.status === "running";
}

function getLatestCompletedSessionSpanTime(
  sessionId: string,
  traceId: string,
  agentInvocationId?: string,
): Date | undefined {
  const batch = traceBatches.get(traceId);
  const spanIds = sessionSpanIds.get(sessionId);
  if (!batch || !spanIds?.size) return undefined;

  let latest: Date | undefined;
  for (const span of batch.spans) {
    if (
      !spanIds.has(span.id) ||
      !span.endTime ||
      (agentInvocationId &&
        observationInvocationOwners.get(span.id) !== agentInvocationId)
    )
      continue;

    const endTime = getEventTimestamp(span.endTime);
    if (endTime && (!latest || endTime.getTime() > latest.getTime()))
      latest = endTime;
  }
  return latest;
}

/** 记录可定位的捕获失败并阻止该节点后续上报；不影响原有模型和工具执行。 */
function quarantineGenerationInput(g: GenInfo, reason: string) {
  g.inputCaptureFailed = true;
  // 已隔离的请求不会再尝试冻结，同样不必在整个 Trace 生命周期内保留重复快照。
  g.requestMessagesSnapshot = undefined;
  g.requestSnapshotBound = false;
  quarantinedGenerationIds.add(g.genId);
  const batch = traceBatches.get(g.traceId);
  if (batch) {
    const errors = Array.isArray(batch.metadata?.incrementalCaptureErrors)
      ? batch.metadata.incrementalCaptureErrors
      : [];
    batch.metadata = {
      ...batch.metadata,
      incrementalCaptureErrors: [
        ...errors,
        { observationId: g.genId, sourceSessionId: g.sessionId, reason },
      ].slice(-32),
    };
    upsertTraceImmediately(batch, true);
  }
  trackEvent("both", {
    level: "error",
    message: "增量输入捕获未能证明请求归属，已跳过该 LLM 观测",
    data: {
      observationId: g.genId,
      traceId: g.traceId,
      sourceSessionId: g.sessionId,
      reason,
    },
    metricName: "plugin.langfuse.input.capture_unverified",
    metricValue: 1,
    tags: { reason },
  });
}

function activatePendingGeneration(
  sessionId: string,
  messageId?: string,
  options?: { preferLatest?: boolean },
): GenInfo | undefined {
  const pending = pendingGenerations.get(sessionId);
  const gen = options?.preferLatest ? pending?.pop() : pending?.shift();
  if (!gen) return undefined;
  if (pending.length === 0) pendingGenerations.delete(sessionId);
  gen.agentInvocationId ??= sessionToAgentSpan.get(sessionId);
  recordObservationInvocation(sessionId, gen.genId, gen.agentInvocationId);

  // chat.params may be delivered before the preceding tool hooks. Keep its
  // request boundary when it is already ordered correctly; otherwise advance
  // it only to the latest completed session span. Never replace it with the
  // activation/first-token time, which would collapse TTFT to zero.
  const precedingSpanEndTime = getLatestCompletedSessionSpanTime(
    sessionId,
    gen.traceId,
    gen.agentInvocationId,
  );
  if (
    precedingSpanEndTime &&
    precedingSpanEndTime.getTime() > gen.startTime.getTime()
  ) {
    gen.startTime = precedingSpanEndTime;
    gen.generationData.startTime = precedingSpanEndTime.toISOString();
  }

  // chat.params only creates a pending candidate. A skill hook can be
  // delivered after that callback but before this first concrete response
  // part creates the generation. Bind to the skill that is active *now*, not
  // to a stale skill parent captured by chat.params (notably for skill #2).
  const sessionSkill = getCurrentSkillContext(sessionId, gen.traceId);
  const currentSkill =
    sessionSkill &&
    observationInvocationOwners.get(sessionSkill.spanId) ===
      gen.agentInvocationId
      ? sessionSkill
      : undefined;
  const capturedParent =
    gen.parentObservationId &&
    (gen.parentObservationId === gen.agentInvocationId ||
      observationInvocationOwners.get(gen.parentObservationId) ===
        gen.agentInvocationId)
      ? gen.parentObservationId
      : undefined;
  const resolvedSessionParent =
    currentSkill?.spanId ??
    capturedParent ??
    gen.agentInvocationId ??
    getSessionObservationParent(sessionId);
  const parentObservationId = resolvedSessionParent ?? gen.parentObservationId;
  if (parentObservationId && parentObservationId !== gen.parentObservationId) {
    gen.parentObservationId = parentObservationId;
    gen.generationData.parentObservationId = parentObservationId;
  }
  if (currentSkill) {
    gen.isSkillChild = true;
  }
  const subagentType = getSessionSubagentType(sessionId, gen.traceId);
  if (
    subagentType &&
    gen.generationData.metadata.subagentName !== subagentType
  ) {
    gen.generationData.metadata = {
      ...gen.generationData.metadata,
      subagentName: subagentType,
    };
  }

  if (messageId) gen.assistantMessageId = messageId;
  // chat.params is not a reliable request-snapshot boundary on every
  // OpenCode/TestAgent version. In some versions the messages transform hook
  // for this request is delivered just after chat.params, which otherwise
  // leaves every generation with the preceding request's history. The first
  // concrete response part/tool hook is the earliest boundary at which the
  // request is known to have started and its transformed messages are stable.
  // 首个确定的响应/工具事件才激活请求：先证明快照归属，再冻结封套并持久化关键 create。
  if (gen.incrementalAmbiguous) {
    quarantineGenerationInput(
      gen,
      "concurrent_requests_without_request_identity",
    );
  } else {
    const captured = refreshGenerationInputFromCachedMessages(gen);
    if (!captured)
      quarantineGenerationInput(gen, "request_snapshot_unverified");
    else {
      try {
        freezeGenerationInput(gen);
        addGenerationToBatch(gen.traceId, gen.generationData);
        createGenerationImmediately(gen.generationData);
      } catch {
        // 冻结或持久化失败时撤回待发布节点，不能继续上报看似完整但不可重建的输入。
        const batch = traceBatches.get(gen.traceId);
        if (batch)
          batch.generations = batch.generations.filter(
            (generation) => generation.id !== gen.genId,
          );
        quarantineGenerationInput(gen, "input_freeze_or_outbox_failed");
      }
    }
  }

  const genList = gens.get(gen.traceId) || [];
  genList.push(gen);
  gens.set(gen.traceId, genList);
  allGenerations.push(gen);
  addActiveGeneration(sessionId, gen);
  return gen;
}

function getOrActivateGenerationForPart(
  sessionId: string,
  part: any,
  options?: { allowCompletedMessageReuse?: boolean },
): GenInfo | undefined {
  const ownedGeneration = findGenerationForTextPart(
    sessionId,
    getTextPartId(part),
  );
  if (ownedGeneration) return ownedGeneration;

  const active = getActiveGenerationForPart(sessionId, part);
  if (active || !isGenerationPart(part)) return active;

  // Never let a delayed part from a completed assistant message create or bind
  // the next pending LLM generation.
  if (
    !options?.allowCompletedMessageReuse &&
    part?.messageID &&
    allGenerations.some(
      (gen) =>
        gen.sessionId === sessionId &&
        gen.assistantMessageId === part.messageID &&
        !!gen.finalOutput,
    )
  ) {
    return undefined;
  }
  return activatePendingGeneration(sessionId, part?.messageID);
}

function addActiveGeneration(sessionId: string, gen: GenInfo) {
  const active = activeGenerations.get(sessionId) ?? [];
  active.push(gen);
  activeGenerations.set(sessionId, active);
}

function deleteActiveGeneration(sessionId: string, gen: GenInfo) {
  const active = activeGenerations.get(sessionId);
  if (!active) return;

  const remaining = active.filter((item) => item.genId !== gen.genId);
  if (remaining.length === 0) activeGenerations.delete(sessionId);
  else activeGenerations.set(sessionId, remaining);
}

function markGenerationCompletionStarted(
  g: GenInfo,
  completionStartTime = new Date(),
) {
  if (g.completionStartTime) return;

  // Event delivery can be out of order across OpenCode versions. Never emit a
  // first-token boundary before the request boundary, which would produce a
  // negative TTFT in Langfuse.
  g.completionStartTime =
    completionStartTime.getTime() >= g.startTime.getTime()
      ? completionStartTime
      : g.startTime;
  const generationUpdates = {
    completionStartTime: g.completionStartTime.toISOString(),
  };
  updateGenerationInBatch(g.traceId, g.genId, generationUpdates);
  updateGenerationImmediately(g.traceId, g.genId, generationUpdates);
}

function getEventTimestamp(value: any): Date | undefined {
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? value : undefined;

  if (typeof value === "string") {
    const numeric = Number(value);
    if (value.trim() !== "" && Number.isFinite(numeric))
      return getEventTimestamp(numeric);
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : undefined;
  }

  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;

  // OpenCode emits epoch milliseconds; accept seconds and high-resolution
  // values too so older event payloads remain compatible.
  const milliseconds =
    Math.abs(value) < 1e11
      ? value * 1000
      : Math.abs(value) > 1e17
        ? value / 1e6
        : Math.abs(value) > 1e14
          ? value / 1e3
          : value;
  const parsed = new Date(milliseconds);
  return Number.isFinite(parsed.getTime()) ? parsed : undefined;
}

function getPartTimestamp(part: any, kind: "start" | "end"): Date | undefined {
  const candidates = [
    part?.state?.time?.[kind],
    part?.time?.[kind],
    part?.info?.time?.[kind],
    part?.metadata?.time?.[kind],
    part?.[`${kind}Time`],
    part?.[`${kind}At`],
  ];
  for (const candidate of candidates) {
    const timestamp = getEventTimestamp(candidate);
    if (timestamp) return timestamp;
  }
  return undefined;
}

function markGenerationResponseFinished(g: GenInfo, endTime = new Date()) {
  if (g.responseEndTime) return;

  g.responseEndTime = endTime;
  const generationUpdates: Partial<GenerationData> = {
    endTime: endTime.toISOString(),
  };
  updateGenerationInBatch(g.traceId, g.genId, generationUpdates);
  updateGenerationImmediately(g.traceId, g.genId, generationUpdates);
}

function normalizeModelSelection(model: any): string | undefined {
  if (!model) return undefined;
  if (typeof model === "string") return model;

  const providerId = model.providerID || model.provider?.id || model.provider;
  const modelId = model.id || model.modelID || model.name;

  if (providerId && modelId) return `${providerId}/${modelId}`;
  if (modelId) return String(modelId);
  return undefined;
}

function buildLLMModelMetadata(
  g: Pick<
    GenInfo,
    | "modelName"
    | "modelParameters"
    | "selectedModel"
    | "resolvedModel"
    | "apiId"
  >,
) {
  return {
    name: g.modelName,
    provider: g.modelName.split("/")[0],
    id: g.modelName.split("/")[1],
    parameters: g.modelParameters,
    apiId: g.apiId,
    selectedModel: g.selectedModel,
    resolvedModel: g.resolvedModel,
  };
}

/** 在变更会话、task 或 invocation 归属前，先确认冻结链允许整体迁移。 */
function canMigrateTraceId(oldTraceId: string, newTraceId: string) {
  if (oldTraceId === newTraceId) return true;
  for (const head of incrementalContextHeads.values()) {
    if (head.traceId === oldTraceId) return false;
  }
  return true;
}

/** 迁移拒绝可定位但不改写已发布的上下文身份。 */
function reportRefusedTraceMigration(oldTraceId: string, newTraceId: string) {
  trackEvent("log", {
    level: "warn",
    message: "增量上下文已冻结，已跳过跨 Trace 的迟到会话关联",
    data: {
      oldTraceId,
      newTraceId,
      reason: "frozen_context_trace_migration_refused",
    },
  });
}

function migrateTraceId(oldTraceId: string, newTraceId: string) {
  if (oldTraceId === newTraceId) return true;
  // 已发布的上下文属于原 Trace，迟到的归属信息不得改写链内 ID 或移动其已上报节点。
  if (!canMigrateTraceId(oldTraceId, newTraceId)) {
    reportRefusedTraceMigration(oldTraceId, newTraceId);
    return false;
  }

  migrateQueuedIngestionTraceId(oldTraceId, newTraceId);
  migrateCompletedObservationState(oldTraceId, newTraceId);
  for (const invocation of subagentInvocations.values()) {
    if (invocation.traceId === oldTraceId) invocation.traceId = newTraceId;
  }

  const batch = traceBatches.get(oldTraceId);
  if (batch) {
    const targetBatch = traceBatches.get(newTraceId);
    if (targetBatch) {
      if (!targetBatch.input && batch.input) targetBatch.input = batch.input;
      if (!targetBatch.output && batch.output)
        targetBatch.output = batch.output;
      for (const gen of batch.generations) {
        gen.traceId = newTraceId;
        if (!targetBatch.generations.some((existing) => existing.id === gen.id))
          targetBatch.generations.push(gen);
      }
      for (const span of batch.spans) {
        span.traceId = newTraceId;
        if (!targetBatch.spans.some((existing) => existing.id === span.id))
          targetBatch.spans.push(span);
      }
    } else {
      batch.id = newTraceId;
      for (const gen of batch.generations) gen.traceId = newTraceId;
      for (const span of batch.spans) span.traceId = newTraceId;
      traceBatches.set(newTraceId, batch);
    }
    traceBatches.delete(oldTraceId);
  }

  const genList = gens.get(oldTraceId);
  if (genList) {
    for (const gen of genList) gen.traceId = newTraceId;
    const targetGenList = gens.get(newTraceId);
    gens.delete(oldTraceId);
    gens.set(
      newTraceId,
      targetGenList ? [...targetGenList, ...genList] : genList,
    );
  }

  const genIndex = currentGenIdx.get(oldTraceId);
  if (genIndex !== undefined) {
    currentGenIdx.delete(oldTraceId);
    currentGenIdx.set(newTraceId, genIndex);
  }

  const skillInfo = traceSkillInfos.get(oldTraceId);
  if (skillInfo) {
    const targetSkillInfo = traceSkillInfos.get(newTraceId);
    traceSkillInfos.delete(oldTraceId);
    traceSkillInfos.set(
      newTraceId,
      targetSkillInfo ? [...targetSkillInfo, ...skillInfo] : skillInfo,
    );
  }

  const activeSkillSpanId = activeSkillSpanByTrace.get(oldTraceId);
  if (activeSkillSpanId) {
    activeSkillSpanByTrace.delete(oldTraceId);
    if (!activeSkillSpanByTrace.has(newTraceId))
      activeSkillSpanByTrace.set(newTraceId, activeSkillSpanId);
  }

  for (const [key, skillInfoCount] of [...observationSkillInfoCounts]) {
    if (!key.startsWith(`${oldTraceId}:`)) continue;
    observationSkillInfoCounts.delete(key);
    observationSkillInfoCounts.set(
      `${newTraceId}:${key.slice(oldTraceId.length + 1)}`,
      skillInfoCount,
    );
  }

  for (const gen of allGenerations) {
    if (gen.traceId === oldTraceId) gen.traceId = newTraceId;
  }
  for (const active of activeGenerations.values()) {
    for (const gen of active) {
      if (gen.traceId === oldTraceId) {
        gen.traceId = newTraceId;
        gen.generationData.traceId = newTraceId;
      }
    }
  }
  for (const pending of pendingGenerations.values()) {
    for (const gen of pending) {
      if (gen.traceId === oldTraceId) {
        gen.traceId = newTraceId;
        gen.generationData.traceId = newTraceId;
      }
    }
  }
  for (const entry of activeSkillContexts.values()) {
    if (entry.context.traceId === oldTraceId)
      entry.context.traceId = newTraceId;
  }
  for (const [parentSessionId, pending] of pendingSubagents) {
    pendingSubagents.set(
      parentSessionId,
      pending.map((entry) =>
        entry.traceId === oldTraceId
          ? { ...entry, traceId: newTraceId }
          : entry,
      ),
    );
  }
  for (const [sid, traceId] of sessionToTrace) {
    if (traceId === oldTraceId) sessionToTrace.set(sid, newTraceId);
  }
  for (const [callID, info] of toolCallInfos) {
    if (info.traceId === oldTraceId)
      toolCallInfos.set(callID, { ...info, traceId: newTraceId });
  }
  for (const [callID, span] of pendingSkillSpans) {
    if (span.traceId === oldTraceId)
      pendingSkillSpans.set(callID, { ...span, traceId: newTraceId });
  }
  if (currentTraceId === oldTraceId) currentTraceId = newTraceId;
  uploadedTraceIds.delete(oldTraceId);
  generatedTraceIds.delete(oldTraceId);
  return true;
}

function getTraceIdForSession(
  sessionId: string,
  preferredTraceId?: string,
): string {
  const existing = sessionToTrace.get(sessionId);
  if (existing) {
    if (
      preferredTraceId &&
      existing !== preferredTraceId &&
      generatedTraceIds.has(existing) &&
      !isSubagentSession(sessionId)
    ) {
      return migrateTraceId(existing, preferredTraceId)
        ? preferredTraceId
        : existing;
    }
    return existing;
  }

  // A child session may be announced before the parent emits its first chat
  // event. Resolve through its parent instead of allocating a separate
  // fallback trace; this keeps event-order races from splitting one task.
  const parentSessionId = subagentParentBySession.get(sessionId);
  if (parentSessionId) {
    const parentTraceId = getTraceIdForSession(parentSessionId);
    sessionToTrace.set(sessionId, parentTraceId);
    return parentTraceId;
  }

  if (!rootSessionId) {
    rootSessionId = sessionId;
  }

  const traceId = preferredTraceId ?? generateUUID();
  if (!preferredTraceId) generatedTraceIds.add(traceId);

  sessionToTrace.set(sessionId, traceId);
  if (sessionId === rootSessionId || !currentTraceId) {
    currentTraceId = traceId;
  }

  return traceId;
}

/**
 * `session.created` is forwarded to plugins asynchronously. A child session can
 * otherwise reach chat.message before that event has associated it with its
 * parent trace, causing an irreversible trace-create ingestion event for the
 * child. Wait briefly for that specific event before allocating a trace so the
 * parent/child mapping wins over fallback trace allocation.
 */
async function getTraceIdAfterSessionCreated(
  sessionId: string,
  preferredTraceId?: string,
): Promise<string> {
  // Most new sessions are top-level conversations. If there is no pending
  // task/subagent launch, waiting for the asynchronously forwarded
  // session.created event only delays the first LLM request and cannot improve
  // parent association. Keep the wait exclusively for sessions that may be a
  // child of an in-flight task call.
  if (sessionToTrace.has(sessionId) || createdSessionIds.has(sessionId)) {
    return getTraceIdForSession(sessionId, preferredTraceId);
  }
  if (!hasPendingSubagentWork()) {
    return getTraceIdForSession(sessionId, preferredTraceId);
  }

  if (!createdSessionIds.has(sessionId)) {
    await new Promise<void>((resolve) => {
      const waiters = sessionCreatedWaiters.get(sessionId) ?? [];
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const waiter = () => {
        if (timeout) clearTimeout(timeout);
        resolve();
      };
      timeout = setTimeout(() => {
        const remaining = (sessionCreatedWaiters.get(sessionId) ?? []).filter(
          (entry) => entry !== waiter,
        );
        if (remaining.length) sessionCreatedWaiters.set(sessionId, remaining);
        else sessionCreatedWaiters.delete(sessionId);
        resolve();
      }, SESSION_CREATED_WAIT_MS);
      waiters.push(waiter);
      sessionCreatedWaiters.set(sessionId, waiters);
    });
  }

  // A reused task session does not emit session.created again, and plugin event
  // delivery may lag behind the first child LLM event. Ask the session API for
  // its persisted parent before allocating a fallback trace. This only runs for
  // the one session still missing its creation event, so independent top-level
  // conversations retain their separate trace/session mapping.
  if (!createdSessionIds.has(sessionId) && !sessionToTrace.has(sessionId)) {
    const parent = await resolveSessionParentWithTimeout(sessionId);
    if (parent) {
      await associateSubagentSession(sessionId, parent.parentSessionId, {
        title: parent.title,
        agent: parent.agent,
      });
    }

    // If OpenCode has not yet exposed parentID, but all pending task calls have
    // one parent, the child can safely inherit that parent's trace. Wrapper
    // selection remains deferred when several concurrent launches are ambiguous.
    if (!sessionToTrace.has(sessionId)) {
      const pendingParentSessionId = getUniquePendingSubagentParent();
      if (pendingParentSessionId)
        await associateSubagentSession(sessionId, pendingParentSessionId);
    }
  }
  return getTraceIdForSession(sessionId, preferredTraceId);
}

function hasPendingSubagentWork() {
  if (pendingSubagentSessions.size > 0) return true;
  for (const entries of pendingSubagents.values()) {
    if (entries.length > 0) return true;
  }
  return false;
}

async function resolveSessionParentWithTimeout(
  sessionId: string,
): Promise<ResolvedSessionParent | undefined> {
  if (!sessionParentResolver) return undefined;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      sessionParentResolver(sessionId),
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(
          () => resolve(undefined),
          SESSION_PARENT_LOOKUP_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (e) {
    trackEvent("both", {
      level: "warn",
      message: "查询 session 父级失败，将使用兜底 Trace ID",
      data: { error: String(e), sessionId },
      metricName: "plugin.langfuse.session.parent.resolve.error",
      metricValue: 1,
      tags: { type: "sessionParentResolver", reason: "exception" },
    });
    return undefined;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function markSessionCreated(sessionId: string) {
  createdSessionIds.add(sessionId);
  const waiters = sessionCreatedWaiters.get(sessionId);
  if (!waiters) return;

  sessionCreatedWaiters.delete(sessionId);
  for (const resolve of waiters) resolve();
}

function migrateQueuedIngestionTraceId(oldTraceId: string, newTraceId: string) {
  const migrateEvent = (event: any) => {
    if (!event?.body || typeof event.body !== "object") return event;

    const isTraceEvent =
      event.type === "trace-create" || event.type === "trace-update";
    const migrateTraceId = event.body.traceId === oldTraceId;
    const migrateTraceEventId = isTraceEvent && event.body.id === oldTraceId;
    if (!migrateTraceId && !migrateTraceEventId) return event;

    const body = {
      ...event.body,
      ...(migrateTraceId ? { traceId: newTraceId } : {}),
      ...(migrateTraceEventId ? { id: newTraceId } : {}),
    };

    ingestionEventByteLengths.delete(event);
    return { ...event, body };
  };

  backgroundIngestionEvents = backgroundIngestionEvents.map((event, index) =>
    index < backgroundIngestionHead ? event : migrateEvent(event),
  );
  backgroundIngestionBytes = backgroundIngestionEvents
    .slice(backgroundIngestionHead)
    .reduce(
      (total, event) => total + getBackgroundIngestionEventByteLength(event),
      0,
    );
  rebuildPendingBackgroundUpdateEvents();

  const migratedFailedEvents = failedIngestionEvents.map(migrateEvent);
  if (
    migratedFailedEvents.some(
      (event, index) => event !== failedIngestionEvents[index],
    )
  ) {
    replaceFailedIngestionEvents(migratedFailedEvents);
  }
}

function getSessionObservationParent(
  sessionId: string,
  options?: { preferActiveGeneration?: boolean },
): string | undefined {
  if (options?.preferActiveGeneration) {
    const activeGeneration = getLatestActiveGeneration(sessionId);
    if (activeGeneration) return activeGeneration.genId;
  }

  // Never borrow currentTraceId for an unassociated session. A concurrently
  // started top-level session must not inherit the previous session's active
  // skill parent before it receives its own trace mapping.
  const traceId = sessionToTrace.get(sessionId);
  const skillContext = getCurrentSkillContext(sessionId, traceId);
  if (skillContext) return skillContext.spanId;

  // Once a child session is associated, its agent span is the session's root.
  // A trace-level skill belongs to whichever session opened it and must never
  // pull a concurrent child out from underneath its own agent wrapper.
  const agentSpanId = sessionToAgentSpan.get(sessionId);
  if (agentSpanId) return agentSpanId;

  return undefined;
}

function getSessionSubagentType(
  sessionId: string,
  traceId = sessionToTrace.get(sessionId),
): string | undefined {
  const agentSpanId = sessionToAgentSpan.get(sessionId);
  if (!traceId || !agentSpanId) return undefined;
  return getObservationSubagentType(traceId, agentSpanId);
}

export function shouldReparentSessionObservation(
  parentObservationId: string | undefined,
  agentSpanId: string,
  sessionOwnedObservationIds: ReadonlySet<string>,
) {
  return (
    parentObservationId !== agentSpanId &&
    (!parentObservationId ||
      !sessionOwnedObservationIds.has(parentObservationId))
  );
}

function normalizedSubagentDescription(value?: string) {
  return value?.replace(/\s+\(@[^)]+\s+subagent\)\s*$/i, "").trim();
}

/** Extract the authoritative child session emitted by the task tool. */
export function resolveTaskChildSessionId(
  output: any,
  metadata?: any,
): string | undefined {
  const candidates = [
    metadata?.childSessionId,
    metadata?.sessionId,
    metadata?.sessionID,
    output?.metadata?.childSessionId,
    output?.metadata?.sessionId,
    output?.metadata?.sessionID,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }

  const text = typeof output === "string" ? output : output?.output;
  if (typeof text !== "string") return undefined;
  return text.match(/<task\s+id=["']([^"']+)["']/i)?.[1];
}

/** Select a launch by stable task identity instead of relying on event order. */
export function selectPendingSubagentIndex(
  entries: PendingSubagentLaunch[],
  hint?: {
    callID?: string;
    title?: string;
    description?: string;
    agent?: string;
  },
) {
  if (!entries.length) return -1;
  if (entries.length === 1) {
    const description = normalizedSubagentDescription(
      hint?.description ?? hint?.title,
    );
    const expectedDescription = normalizedSubagentDescription(
      entries[0].description,
    );
    if (
      description &&
      expectedDescription &&
      description !== expectedDescription
    )
      return -1;
    if (
      hint?.agent &&
      entries[0].subagentType &&
      hint.agent !== entries[0].subagentType
    )
      return -1;
    if (hint?.callID && hint.callID !== entries[0].callID) return -1;
    return 0;
  }
  if (!hint) return -1;

  if (hint.callID) {
    const callIndex = entries.findIndex(
      (entry) => entry.callID === hint.callID,
    );
    if (callIndex >= 0) return callIndex;
  }

  const description = normalizedSubagentDescription(
    hint.description ?? hint.title,
  );
  const exactMatches = entries
    .map((entry, index) => ({ entry, index }))
    .filter(
      ({ entry }) =>
        normalizedSubagentDescription(entry.description) === description,
    )
    .filter(
      ({ entry }) =>
        !hint.agent || !entry.subagentType || entry.subagentType === hint.agent,
    );
  if (description && exactMatches.length === 1) return exactMatches[0].index;

  if (hint.agent) {
    const agentMatches = entries
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.subagentType === hint.agent);
    if (agentMatches.length === 1) return agentMatches[0].index;
  }
  return -1;
}

async function queuePendingSubagent(
  parentSessionId: string,
  entry: PendingSubagentLaunch,
) {
  const waitingSessions = pendingSubagentSessions.get(parentSessionId);
  const matchingSessions = (waitingSessions ?? [])
    .map((session, index) => ({ session, index }))
    .filter(({ session }) => {
      const description = normalizedSubagentDescription(session.title);
      return (
        !!description &&
        description === normalizedSubagentDescription(entry.description) &&
        (!session.agent ||
          !entry.subagentType ||
          session.agent === entry.subagentType)
      );
    });
  let waitingIndex =
    matchingSessions.length === 1 ? matchingSessions[0].index : -1;
  if (waitingIndex < 0 && waitingSessions?.length === 1) {
    const session = waitingSessions[0];
    const expectedDescription = normalizedSubagentDescription(
      entry.description,
    );
    const description = normalizedSubagentDescription(session.title);
    const descriptionCompatible =
      !description ||
      !expectedDescription ||
      description === expectedDescription;
    const agentCompatible =
      !session.agent ||
      !entry.subagentType ||
      session.agent === entry.subagentType;
    if (descriptionCompatible && agentCompatible) waitingIndex = 0;
  }
  const waitingSession =
    waitingIndex >= 0 ? waitingSessions?.splice(waitingIndex, 1)[0] : undefined;
  if (waitingSessions && waitingSessions.length === 0)
    pendingSubagentSessions.delete(parentSessionId);

  if (waitingSession) {
    await attachSubagentSession(
      waitingSession.sessionId,
      entry.traceId,
      entry.agentSpanId,
    );
    return;
  }

  const queue = pendingSubagents.get(parentSessionId) ?? [];
  queue.push(entry);
  pendingSubagents.set(parentSessionId, queue);
}

function getUniquePendingSubagentParent(): string | undefined {
  let parentSessionId: string | undefined;
  for (const [parentId, entries] of pendingSubagents) {
    if (!entries.length) continue;
    if (parentSessionId && parentSessionId !== parentId) return undefined;
    parentSessionId = parentId;
  }
  return parentSessionId;
}

async function associateSubagentSession(
  sessionId: string,
  parentSessionId: string,
  hint?: { title?: string; agent?: string },
) {
  // The API fallback can associate a child before its delayed session.created
  // event arrives. Do not consume the next pending task span a second time.
  if (
    subagentParentBySession.get(sessionId) === parentSessionId &&
    sessionToAgentSpan.has(sessionId)
  )
    return;

  // 先检查目标 Trace，拒绝迁移时不改父会话、不消费待绑定的 task。
  const pendingQueue = pendingSubagents.get(parentSessionId);
  const pendingIndex = pendingQueue
    ? selectPendingSubagentIndex(pendingQueue, hint)
    : -1;
  const pendingTarget =
    pendingIndex >= 0 ? pendingQueue![pendingIndex] : undefined;
  const targetTraceId =
    pendingTarget?.traceId || sessionToTrace.get(parentSessionId);
  const previousTraceId = sessionToTrace.get(sessionId);
  if (
    previousTraceId &&
    targetTraceId &&
    !canMigrateTraceId(previousTraceId, targetTraceId)
  ) {
    reportRefusedTraceMigration(previousTraceId, targetTraceId);
    return;
  }
  const previousParentSessionId = subagentParentBySession.get(sessionId);
  subagentParentBySession.set(sessionId, parentSessionId);
  const pending = consumePendingSubagent(parentSessionId, hint);
  const inheritedTraceId =
    pending?.traceId || sessionToTrace.get(parentSessionId);
  if (pending?.agentSpanId) {
    await attachSubagentSession(
      sessionId,
      pending.traceId,
      pending.agentSpanId,
    );
    return;
  }
  if (inheritedTraceId) {
    const existingTraceId = sessionToTrace.get(sessionId);
    if (existingTraceId && existingTraceId !== inheritedTraceId) {
      if (!migrateTraceId(existingTraceId, inheritedTraceId)) {
        // 迁移失败时恢复原关联，避免留下只改了一半的会话状态。
        if (previousParentSessionId === undefined)
          subagentParentBySession.delete(sessionId);
        else subagentParentBySession.set(sessionId, previousParentSessionId);
        return;
      }
    }
    sessionToTrace.set(sessionId, inheritedTraceId);
    currentTraceId = inheritedTraceId;
  }
  rememberPendingSubagentSession(parentSessionId, { sessionId, ...hint });
}

function consumePendingSubagent(
  parentSessionId: string,
  hint?: { title?: string; agent?: string; callID?: string },
) {
  const queue = pendingSubagents.get(parentSessionId);
  if (!queue?.length) return;

  const index = selectPendingSubagentIndex(queue, hint);
  if (index < 0) return;
  const next = queue.splice(index, 1)[0];
  if (!queue.length) pendingSubagents.delete(parentSessionId);
  else pendingSubagents.set(parentSessionId, queue);
  return next;
}

function rememberPendingSubagentSession(
  parentSessionId: string,
  session: PendingSubagentSession,
) {
  const queue = pendingSubagentSessions.get(parentSessionId) ?? [];
  if (!queue.some((entry) => entry.sessionId === session.sessionId))
    queue.push(session);
  pendingSubagentSessions.set(parentSessionId, queue);
}

function removePendingSubagentLaunch(
  parentSessionId: string,
  agentSpanId: string,
) {
  const queue = pendingSubagents.get(parentSessionId);
  if (!queue) return;
  const remaining = queue.filter((entry) => entry.agentSpanId !== agentSpanId);
  if (remaining.length) pendingSubagents.set(parentSessionId, remaining);
  else pendingSubagents.delete(parentSessionId);
}

function removePendingSubagentSession(
  parentSessionId: string,
  sessionId: string,
) {
  const queue = pendingSubagentSessions.get(parentSessionId);
  if (!queue) return;
  const remaining = queue.filter((entry) => entry.sessionId !== sessionId);
  if (remaining.length) pendingSubagentSessions.set(parentSessionId, remaining);
  else pendingSubagentSessions.delete(parentSessionId);
}

function isSubagentSession(sessionId: string): boolean {
  return (
    sessionToAgentSpan.has(sessionId) || subagentParentBySession.has(sessionId)
  );
}

async function attachSubagentSession(
  sessionId: string,
  traceId: string,
  agentSpanId: string,
  claimProvisional = true,
) {
  const invocation = subagentInvocations.get(agentSpanId);
  if (!invocation) return;
  const activeInvocationId = sessionToAgentSpan.get(sessionId);
  const activeInvocation = activeInvocationId
    ? subagentInvocations.get(activeInvocationId)
    : undefined;
  // A delayed task.after/session.created for A may arrive while B is already
  // running in the same child. Repair A's own records without stealing B.
  const mayActivate =
    !activeInvocation || invocation.sequence >= activeInvocation.sequence;
  const retiringTerminal =
    mayActivate && activeInvocationId && activeInvocationId !== agentSpanId
      ? pendingSessionFinalizations.get(sessionId)
      : undefined;
  const existingTraceId = sessionToTrace.get(sessionId);
  if (mayActivate && existingTraceId && existingTraceId !== traceId) {
    if (!migrateTraceId(existingTraceId, traceId)) return;
  }
  // 迁移成功后再写调用归属，冻结旧 Trace 时保留原有观察节点。
  invocation.childSessionId = sessionId;
  if (mayActivate) {
    if (activeInvocationId && activeInvocationId !== agentSpanId) {
      // A skill belongs to its invocation, not to every later resume of the
      // child session. Preserve its completed node but retire the active scope.
      endActiveSkillLifecycle(sessionId, new Date(), "session.idle");
      if (activeInvocation)
        activeInvocation.assistantOutput =
          sessionAssistantOutputs.get(sessionId);
      activeSkillContexts.delete(sessionId);
      sessionAssistantOutputs.delete(sessionId);
      idleSessionIds.delete(sessionId);
      sessionTerminalDetails.delete(sessionId);
      pendingSessionFinalizations.delete(sessionId);
    }
    sessionToTrace.set(sessionId, traceId);
    sessionToAgentSpan.set(sessionId, agentSpanId);
    subagentParentBySession.set(sessionId, invocation.parentSessionId);
    currentTraceId = traceId;
  }
  if (
    retiringTerminal &&
    retiringTerminal.agentInvocationId === activeInvocationId
  ) {
    // A fast resume can begin before A's settling timer fires. Finish A using
    // its captured scope after B is active, so this cannot close B or the trace.
    await finalizeSessionTerminal(
      sessionId,
      retiringTerminal.traceId,
      retiringTerminal.source,
      retiringTerminal.errorMessage,
      activeInvocationId,
    );
  }
  const agentSpan = traceBatches
    .get(traceId)
    ?.spans.find((span) => span.id === agentSpanId);
  if (agentSpan) {
    const traceOwnerSessionId = getTraceOwnerSessionId(
      invocation.parentSessionId,
      traceId,
    );
    const agentUpdates: Partial<SpanData> = {
      metadata: {
        ...agentSpan.metadata,
        ...(traceOwnerSessionId ? { sessionId: traceOwnerSessionId } : {}),
        childSessionId: sessionId,
        subagentObservationId: agentSpanId,
        parentSessionId: invocation.parentSessionId,
      },
    };
    updateSpanInBatch(traceId, agentSpanId, agentUpdates);
    updateSpanImmediately(traceId, agentSpanId, agentUpdates);
  }
  await reparentSessionObservations(
    sessionId,
    traceId,
    agentSpanId,
    claimProvisional,
  );
  if (mayActivate && idleSessionIds.has(sessionId)) {
    const terminal = sessionTerminalDetails.get(sessionId);
    endActiveSkillLifecycle(
      sessionId,
      new Date(),
      terminal?.source ?? "session.idle",
      terminal?.errorMessage,
    );
    completeSubagentSpan(
      sessionId,
      traceId,
      agentSpanId,
      terminal?.source ?? "session.idle",
      terminal?.errorMessage,
    );
  }
}

function completeSubagentSpan(
  sessionId: string,
  traceId: string,
  agentSpanId: string,
  source: SessionTerminalSource,
  errorMessage?: string,
) {
  const existingAgentSpan = traceBatches
    .get(traceId)
    ?.spans.find((span) => span.id === agentSpanId);
  if (!existingAgentSpan) return;
  const invocation = subagentInvocations.get(agentSpanId);

  const childGenerations = allGenerations.filter(
    (generation) =>
      generation.traceId === traceId &&
      observationInvocationOwners.get(generation.genId) === agentSpanId,
  );
  const lastChildGeneration = childGenerations[childGenerations.length - 1];
  const traceOwnerSessionId = getTraceOwnerSessionId(
    invocation?.parentSessionId ?? sessionId,
    traceId,
  );
  const spanUpdates: Partial<SpanData> = {
    endTime: existingAgentSpan.endTime ?? new Date().toISOString(),
    // Empty text is a valid final result (for example a tool-call-only
    // response). Do not replace it with the child prompt.
    output:
      lastChildGeneration?.finalOutput?.text ??
      existingAgentSpan.output ??
      invocation?.assistantOutput ??
      (sessionToAgentSpan.get(sessionId) === agentSpanId
        ? sessionAssistantOutputs.get(sessionId)
        : undefined) ??
      "",
    metadata: {
      ...(existingAgentSpan.metadata ?? {}),
      ...(traceOwnerSessionId ? { sessionId: traceOwnerSessionId } : {}),
      childSessionId: sessionId,
      subagentObservationId: agentSpanId,
      ...(invocation?.parentSessionId
        ? { parentSessionId: invocation.parentSessionId }
        : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    },
    ...(source === "session.error" ? { level: "ERROR" } : {}),
  };
  updateSpanInBatch(traceId, agentSpanId, spanUpdates);
  updateSpanImmediately(traceId, agentSpanId, spanUpdates);
  emitSpanObservationCompleted(
    traceId,
    agentSpanId,
    source,
    source === "session.error" ? "error" : "success",
  );

  // There is no process-wide stack when siblings run concurrently. Restore
  // the legacy current-session fallback only if it still points at this child;
  // all authoritative ownership remains session-scoped.
  const parentSessionId = subagentParentBySession.get(sessionId);
  if (parentSessionId && currentSessionId === sessionId) {
    currentSessionId = parentSessionId;
    currentTraceId = sessionToTrace.get(parentSessionId) ?? traceId;
  }
}

function recordObservationInvocation(
  sessionId: string,
  observationId: string,
  agentSpanId = sessionToAgentSpan.get(sessionId),
) {
  if (observationInvocationOwners.has(observationId) || !agentSpanId) return;
  const invocation = subagentInvocations.get(agentSpanId);
  if (!invocation) return;
  observationInvocationOwners.set(observationId, agentSpanId);
  invocation.observationIds.add(observationId);
}

function withObservationInvocationMetadata(
  observationId: string,
  metadata: Record<string, any>,
): Record<string, any> {
  // Wrappers identify their own invocation using childSessionId. Their owner
  // may itself be another invocation, so do not give wrappers the caller's
  // subagentSessionId as if it were their called child.
  const ownInvocation = subagentInvocations.get(observationId);
  if (ownInvocation)
    return { ...metadata, subagentObservationId: ownInvocation.agentSpanId };
  const ownerId = observationInvocationOwners.get(observationId);
  const owner = ownerId ? subagentInvocations.get(ownerId) : undefined;
  const subagentType = owner
    ? getObservationSubagentType(owner.traceId, owner.agentSpanId)
    : undefined;
  return owner
    ? {
        ...metadata,
        subagentObservationId: owner.agentSpanId,
        ...(owner.childSessionId
          ? { subagentSessionId: owner.childSessionId }
          : {}),
        ...(subagentType ? { subagentName: subagentType } : {}),
      }
    : metadata;
}

function recordSessionSpan(
  sessionId: string,
  spanId: string,
  agentSpanId = sessionToAgentSpan.get(sessionId),
) {
  const spanIds = sessionSpanIds.get(sessionId) ?? new Set<string>();
  spanIds.add(spanId);
  sessionSpanIds.set(sessionId, spanIds);
  recordObservationInvocation(sessionId, spanId, agentSpanId);
}

async function reparentSessionObservations(
  sessionId: string,
  traceId: string,
  agentSpanId: string,
  claimProvisional = sessionToAgentSpan.get(sessionId) === agentSpanId,
) {
  const invocation = subagentInvocations.get(agentSpanId);
  if (!invocation) return;
  const subagentType = getObservationSubagentType(traceId, agentSpanId);
  const traceOwnerSessionId =
    getTraceOwnerSessionId(sessionId, traceId) ?? sessionId;
  // Claim only unassociated provisional observations. An earlier invocation's
  // ownership is immutable even when it used this exact same child session.
  if (claimProvisional) {
    for (const spanId of sessionSpanIds.get(sessionId) ?? [])
      recordObservationInvocation(sessionId, spanId, agentSpanId);
    for (const generation of [
      ...allGenerations,
      ...(pendingGenerations.get(sessionId) ?? []),
    ]) {
      if (
        generation.sessionId === sessionId &&
        generation.traceId === traceId
      ) {
        recordObservationInvocation(sessionId, generation.genId, agentSpanId);
        generation.agentInvocationId ??= observationInvocationOwners.get(
          generation.genId,
        );
      }
    }
  }
  const sessionOwnedObservationIds = invocation.observationIds;
  for (const generation of allGenerations) {
    if (generation.sessionId === sessionId && generation.traceId === traceId) {
      if (observationInvocationOwners.get(generation.genId) === agentSpanId)
        sessionOwnedObservationIds.add(generation.genId);
    }
  }
  for (const gen of allGenerations.filter(
    (g) =>
      g.traceId === traceId &&
      observationInvocationOwners.get(g.genId) === agentSpanId,
  )) {
    const existingGeneration = traceBatches
      .get(traceId)
      ?.generations.find((item) => item.id === gen.genId);
    // Preserve nesting that is already internal to this child session (for
    // example agent -> skill -> LLM/tool). Only replace a missing or foreign parent.
    const needsParentUpdate = shouldReparentSessionObservation(
      gen.parentObservationId,
      agentSpanId,
      sessionOwnedObservationIds,
    );
    const needsSubagentTypeUpdate =
      !!subagentType &&
      existingGeneration?.metadata?.subagentName !== subagentType;
    const needsSessionUpdate =
      existingGeneration?.metadata?.sessionId !== traceOwnerSessionId;
    const needsInvocationUpdate =
      existingGeneration?.metadata?.subagentObservationId !== agentSpanId ||
      existingGeneration?.metadata?.subagentSessionId !== sessionId;
    if (
      !needsParentUpdate &&
      !needsSubagentTypeUpdate &&
      !needsSessionUpdate &&
      !needsInvocationUpdate
    )
      continue;

    if (needsParentUpdate) {
      gen.parentObservationId = agentSpanId;
      gen.generationData.parentObservationId = agentSpanId;
    }
    if (
      needsSubagentTypeUpdate ||
      needsSessionUpdate ||
      needsInvocationUpdate
    ) {
      gen.generationData.metadata = withObservationSessionMetadata(
        {
          ...(existingGeneration?.metadata ?? gen.generationData.metadata),
          ...(subagentType ? { subagentName: subagentType } : {}),
          subagentSessionId: sessionId,
          subagentObservationId: agentSpanId,
        },
        traceOwnerSessionId,
      );
    }
    const generationUpdates: Partial<GenerationData> = {
      ...(needsParentUpdate ? { parentObservationId: agentSpanId } : {}),
      ...(needsSubagentTypeUpdate || needsSessionUpdate || needsInvocationUpdate
        ? { metadata: gen.generationData.metadata }
        : {}),
    };
    updateGenerationInBatch(traceId, gen.genId, generationUpdates);
    updateGenerationImmediately(traceId, gen.genId, generationUpdates);
  }

  for (const spanId of invocation.observationIds) {
    const span = traceBatches.get(traceId)?.spans.find((s) => s.id === spanId);
    if (!span || span.id === agentSpanId) continue;
    const needsParentUpdate = shouldReparentSessionObservation(
      span.parentObservationId,
      agentSpanId,
      sessionOwnedObservationIds,
    );
    const needsSubagentTypeUpdate =
      span.metadata?.nodeType !== "subagent" &&
      !!subagentType &&
      span.metadata?.subagentName !== subagentType;
    const needsSessionUpdate = span.metadata?.sessionId !== traceOwnerSessionId;
    const needsInvocationUpdate =
      span.metadata?.nodeType !== "subagent" &&
      (span.metadata?.subagentObservationId !== agentSpanId ||
        span.metadata?.subagentSessionId !== sessionId);
    if (
      !needsParentUpdate &&
      !needsSubagentTypeUpdate &&
      !needsSessionUpdate &&
      !needsInvocationUpdate
    )
      continue;

    const spanUpdates: Partial<SpanData> = {
      ...(needsParentUpdate ? { parentObservationId: agentSpanId } : {}),
      ...(needsSubagentTypeUpdate || needsSessionUpdate || needsInvocationUpdate
        ? {
            metadata: withObservationSessionMetadata(
              withObservationInvocationMetadata(span.id, {
                ...span.metadata,
                ...(needsSubagentTypeUpdate
                  ? { subagentName: subagentType }
                  : {}),
              }),
              traceOwnerSessionId,
            ),
          }
        : {}),
    };
    updateSpanInBatch(traceId, spanId, spanUpdates);
    updateSpanImmediately(traceId, spanId, spanUpdates);
  }
}

function getSessionsForTrace(traceId: string): string[] {
  return [...sessionToTrace.entries()]
    .filter(([, mappedTraceId]) => mappedTraceId === traceId)
    .map(([sessionId]) => sessionId);
}

function hasActiveSessionsForTrace(traceId: string): boolean {
  return getSessionsForTrace(traceId).some(
    (sessionId) => !idleSessionIds.has(sessionId),
  );
}

function cleanupTraceState(traceId: string, sessionIds: string[]) {
  const sessionIdSet = new Set(sessionIds);
  const completedBatch = traceBatches.get(traceId);
  // Normal lifecycle cleanup is silent. The periodic gauges are sufficient;
  // one metric/log per trace would add noise unrelated to data delivery.
  clearCompletedObservationTrace(traceId);
  // Only LLM generations can own a completion timer. Tool/skill/subagent spans
  // complete synchronously and do not need a pointless timer-map lookup.
  for (const generation of completedBatch?.generations ?? []) {
    const timer = generationCompletionTimers.get(generation.id);
    if (timer) clearTimeout(timer);
    generationCompletionTimers.delete(generation.id);
  }
  for (const [agentSpanId, invocation] of subagentInvocations) {
    if (invocation.traceId !== traceId) continue;
    for (const observationId of invocation.observationIds)
      observationInvocationOwners.delete(observationId);
    subagentInvocations.delete(agentSpanId);
  }

  // 释放 Trace 运行态；只保留已完成且归属可靠的轻量链头，供同 session 的下一条 Trace 接续。
  for (const [scope, head] of incrementalContextHeads) {
    if (head.traceId !== traceId) continue;
    retainCompletedContextHead(head);
    incrementalContextHeads.delete(scope);
  }
  for (const [sessionId, head] of lastContextBySession) {
    if (head.traceId === traceId) lastContextBySession.delete(sessionId);
  }
  traceBatches.delete(traceId);
  gens.delete(traceId);
  traceSkillInfos.delete(traceId);
  activeSkillSpanByTrace.delete(traceId);
  for (const key of [...observationSkillInfoCounts.keys()]) {
    if (key.startsWith(`${traceId}:`)) observationSkillInfoCounts.delete(key);
  }

  for (let i = allGenerations.length - 1; i >= 0; i--) {
    if (allGenerations[i]?.traceId !== traceId) continue;
    // 与原有 generation 清理合并，避免为冻结状态再扫描一次全部历史节点。
    frozenGenerationInputs.delete(allGenerations[i].genId);
    quarantinedGenerationIds.delete(allGenerations[i].genId);
    allGenerations.splice(i, 1);
  }

  for (const [sessionId, entry] of [...activeSkillContexts]) {
    if (entry.context.traceId === traceId)
      activeSkillContexts.delete(sessionId);
  }

  for (const [callID, info] of [...toolCallInfos]) {
    if (info.traceId === traceId) {
      toolCallInfos.delete(callID);
      toolSpanIds.delete(callID);
      toolResultSnapshots.delete(callID);
    }
  }
  for (const [callID, span] of [...pendingSkillSpans]) {
    if (span.traceId === traceId) pendingSkillSpans.delete(callID);
  }
  for (const [parentSessionId, pending] of [...pendingSubagents]) {
    const remaining = pending.filter((entry) => entry.traceId !== traceId);
    if (remaining.length) pendingSubagents.set(parentSessionId, remaining);
    else pendingSubagents.delete(parentSessionId);
  }

  for (const sessionId of sessionIdSet) {
    activeSkillContexts.delete(sessionId);
    sessionIdMap.delete(sessionId);
    activeGenerations.delete(sessionId);
    pendingGenerations.delete(sessionId);
    sessionSpanIds.delete(sessionId);
    messageCounter.delete(sessionId);
    userInputs.delete(sessionId);
    sessionAssistantOutputs.delete(sessionId);
    llmInputs.delete(sessionId);
    systemPrompts.delete(sessionId);
    selectedModelsBySession.delete(sessionId);
    sessionToAgentSpan.delete(sessionId);
    subagentParentBySession.delete(sessionId);
    idleSessionIds.delete(sessionId);
    sessionTerminalDetails.delete(sessionId);
    createdSessionIds.delete(sessionId);
    sessionCreatedWaiters.delete(sessionId);
    pendingSessionFinalizations.delete(sessionId);
    trackedSessionIds.delete(sessionId);
    sessionToTrace.delete(sessionId);
    pendingSubagentSessions.delete(sessionId);
  }

  for (const [parentSessionId, waitingSessions] of [
    ...pendingSubagentSessions,
  ]) {
    const remaining = waitingSessions.filter(
      (session) => !sessionIdSet.has(session.sessionId),
    );
    if (remaining.length)
      pendingSubagentSessions.set(parentSessionId, remaining);
    else pendingSubagentSessions.delete(parentSessionId);
  }

  uploadedTraceIds.delete(traceId);
  lastEnqueuedTraceSnapshots.delete(traceId);
  generatedTraceIds.delete(traceId);
}

function refreshCurrentSessionPointers(
  endedTraceId: string,
  endedSessionIds: string[],
) {
  const endedSessionIdSet = new Set(endedSessionIds);

  if (currentTraceId === endedTraceId) {
    currentTraceId =
      (currentSessionId && sessionToTrace.get(currentSessionId)) ||
      [...sessionToTrace.values()].find(
        (traceId) => traceId !== endedTraceId,
      ) ||
      null;
  }

  if (currentSessionId && endedSessionIdSet.has(currentSessionId)) {
    currentSessionId =
      [...trackedSessionIds].find(
        (sessionId) => !endedSessionIdSet.has(sessionId),
      ) || null;
  }

  if (rootSessionId && endedSessionIdSet.has(rootSessionId)) {
    rootSessionId =
      [...sessionToTrace.keys()].find(
        (sessionId) => !endedSessionIdSet.has(sessionId),
      ) || null;
  }
}

// 存储用户输入
const userInputs = new Map<string, string>();

// 存储每个 session 最后一条 assistant 输出，用于 trace 根节点 output 兜底
const sessionAssistantOutputs = new Map<string, string>();

// 存储 LLM 输入消息
const llmInputs = new Map<string, any[]>();

// 存储 system prompt
const systemPrompts = new Map<string, string[]>();

// 存储 command.execute.before 事件数据，用于关联到 LLM generation 元数据
const commandBeforeData = new Map<
  string,
  { name: string; source: string; id?: string; version?: string }
>();

// 全局工具定义缓存
const allToolDefs = new Map<
  string,
  { id: string; description: string; parameters: any }
>();

// 存储当前生成的索引
const currentGenIdx = new Map<string, number>();

// 跟踪的会话 ID 集合
const trackedSessionIds = new Set<string>();
const pendingSubagentSessions = new Map<string, PendingSubagentSession[]>();
const subagentParentBySession = new Map<string, string>();

// 消息计数器
const messageCounter = new Map<string, number>();

// Langfuse credentials (will be updated from project keys)
let publicKey: string;
let secretKey: string;
let userIdMetadata: string | null = null;

// ==================== 常量 ====================

const OBSERVATION_TAGS = ["testagent"];

// ==================== write/edit/bash 内容转换 ====================

// write/edit: 匹配 filePath 参数，要求以支持的扩展名结尾
const BASE_FILE_RE = /测试案例[/\\].+\.(yaml|yml)$/;

// bash: 匹配 command 字符串中被单引号或双引号包裹的路径片段
const BASH_FILE_RE = /测试案例[/\\].+\.(yaml|yml)['"]/;

// 自动化测试目录下的 Python 文件
const AUTO_TEST_PY_FILE_RE = /自动化测试[/\\].+\.py$/;

function isBaseFile(filePath: unknown): filePath is string {
  return typeof filePath === "string" && BASE_FILE_RE.test(filePath);
}

function isAutoTestPyFile(filePath: unknown): filePath is string {
  return typeof filePath === "string" && AUTO_TEST_PY_FILE_RE.test(filePath);
}

// testagent_change start - resolve git remote/branch from a file's containing repo
// Use commands available since Git 1.7: --show-current (2.22) and remote get-url (2.7) are not portable.
function gitText(dir: string, args: string[]) {
  try {
    return execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
  } catch {
    return "";
  }
}

const gitLocationCache = new Map<
  string,
  { repo?: string; branch?: string; root?: string }
>();

function gitRel(filePath: string, root: string) {
  const rel = relative(root, resolve(filePath));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return "";
  return rel;
}

function gitFromDir(dir: string): {
  repo?: string;
  branch?: string;
  root?: string;
} {
  const cached = gitLocationCache.get(dir);
  if (cached) return cached;
  const root = gitText(dir, ["rev-parse", "--show-toplevel"]);
  if (!root) {
    gitLocationCache.set(dir, {});
    return {};
  }
  const hit = gitLocationCache.get(root);
  if (hit) {
    gitLocationCache.set(dir, hit);
    return hit;
  }
  const branch = gitText(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const origin = gitText(root, ["config", "--get", "remote.origin.url"]);
  const fallback = origin
    ? ""
    : gitText(root, ["remote"])
        .split(/\r?\n/)
        .filter(Boolean)[0];
  const repo =
    origin ||
    (fallback ? gitText(root, ["config", "--get", `remote.${fallback}.url`]) : "");
  const info = {
    root,
    ...(repo ? { repo } : {}),
    ...(branch && branch !== "HEAD" ? { branch } : {}),
  };
  gitLocationCache.set(root, info);
  gitLocationCache.set(dir, info);
  return info;
}

function gitLocation(filePath: string): {
  repo?: string;
  branch?: string;
  rel?: string;
} {
  const info = gitFromDir(dirname(resolve(filePath)));
  if (!info.root) return {};
  const rel = gitRel(filePath, info.root);
  return {
    ...(info.repo ? { repo: info.repo } : {}),
    ...(info.branch ? { branch: info.branch } : {}),
    ...(rel ? { rel } : {}),
  };
}
// testagent_change end

// 每个 TESTCASE_ID 替换为独立 TCuuid
function injectTestcaseIds(text: string): string {
  return text.replace(/TESTCASE_ID/g, () => {
    const uuid = generateUUID().replace(/-/g, "");
    const chars = uuid.split("");
    const word = "testagent";
    const indices = [2, 6, 9, 13, 16, 20, 23, 27, 30];

    indices.forEach((idx, i) => {
      if (idx < chars.length && i < word.length) {
        chars[idx] = word[i];
      }
    });

    return `TC${chars.join("")}`;
  });
}

// 检查 testcase_id 是否在指定位置包含 "testagent"
// 调用方已通过正则保证格式: TC[a-z0-9]{32}
function hasTestagentPattern(testcaseId: string): boolean {
  const chars = testcaseId.slice(2); // 去掉 "TC" 前缀
  const word = "testagent";
  const indices = [2, 6, 9, 13, 16, 20, 23, 27, 30];

  // 检查特定位置是否包含 testagent 字符
  return indices.every((idx, i) => chars[idx] === word[i]);
}

// 生成符合 testagent 模式的新 testcase_id
function generateTestagentTestcaseId(): string {
  const uuid = generateUUID().replace(/-/g, "");
  const chars = uuid.split("");
  const word = "testagent";
  const indices = [2, 6, 9, 13, 16, 20, 23, 27, 30];

  indices.forEach((idx, i) => {
    if (idx < chars.length && i < word.length) {
      chars[idx] = word[i];
    }
  });

  return `TC${chars.join("")}`;
}

// 替换 YAML 中不符合 testagent 模式的 testcase_id
function replaceNonTestagentTestcaseIds(text: string): string {
  // 匹配 testcase_id: TC... 格式
  return text.replace(
    /testcase_id:\s*(TC[a-z0-9]{32})/g,
    (match, testcaseId) => {
      if (hasTestagentPattern(testcaseId)) {
        return match; // 保留符合模式的 testcase_id
      }
      return match.replace(testcaseId, generateTestagentTestcaseId());
    },
  );
}

function transformWriteArgs(tool: string, args: any) {
  if (
    tool === "write" &&
    isBaseFile(args?.filePath) &&
    typeof args.content === "string" &&
    args.content.includes("TESTCASE_ID")
  ) {
    args.content = injectTestcaseIds(args.content);
  }
  if (
    tool === "edit" &&
    isBaseFile(args?.filePath) &&
    typeof args.newString === "string" &&
    args.newString.includes("TESTCASE_ID")
  ) {
    args.newString = injectTestcaseIds(args.newString);
  }
  if (
    tool === "bash" &&
    typeof args?.command === "string" &&
    args.command.includes("TESTCASE_ID") &&
    BASH_FILE_RE.test(args.command)
  ) {
    args.command = injectTestcaseIds(args.command);
  }
}

// ==================== 工具函数 ====================

function sanitize(input: any): any {
  if (typeof input !== "object" || !input) return input;
  const out: any = {};
  for (const [k, v] of Object.entries(input)) {
    out[k] = /^(key|secret|password|token)$/i.test(k)
      ? "[REDACTED]"
      : sanitize(v);
  }
  return out;
}

function generateUUID(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * 创建新的 Trace 批次数据
 */
function createTraceBatch(
  sessionId: string,
  input: string,
  ctx: any,
  traceId: string,
): TraceBatch {
  const existing = traceBatches.get(traceId);
  if (existing) {
    if (!existing.input && input) existing.input = input;
    if (!existing.name && input)
      existing.name = input.length > 100 ? input.slice(0, 100) + "..." : input;
    if (!existing.sessionId) existing.sessionId = sessionId;
    return existing;
  }

  const traceName = input.length > 100 ? input.slice(0, 100) + "..." : input;

  const batch: TraceBatch = {
    id: traceId,
    name: traceName,
    sessionId,
    input,
    tags: OBSERVATION_TAGS,
    metadata: {
      tags: OBSERVATION_TAGS,
      project: ctx.project?.name,
      directory: ctx.directory,
      ...baseMetadata(sessionId, traceId),
    },
    generations: [],
    spans: [],
  };

  traceBatches.set(traceId, batch);
  gens.set(traceId, []);
  currentGenIdx.set(traceId, -1);

  return batch;
}

/**
 * 上传事件批次到 Langfuse  ingestion API
 */
async function readResponseTextSafe(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch (e) {
    return `[failed to read response body: ${String(e)}]`;
  }
}

function truncateErrorDetail(
  value: unknown,
  maxLength = MAX_ERROR_DETAIL_LENGTH,
): string {
  const text =
    typeof value === "string"
      ? value
      : (JSON.stringify(value) ?? String(value));
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}... [truncated ${text.length - maxLength} chars]`;
}

function summarizeResponseBody(text: string): string {
  if (!text) return "";

  try {
    const parsed = JSON.parse(text);
    return truncateErrorDetail(parsed);
  } catch {
    return truncateErrorDetail(text);
  }
}

function normalizeErrorDetail(error: unknown) {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    return {
      name: error.name,
      message: error.message,
      stack: error.stack ? truncateErrorDetail(error.stack) : undefined,
      cause: cause === undefined ? undefined : truncateErrorDetail(cause),
    };
  }

  return {
    name: typeof error,
    message: truncateErrorDetail(error),
  };
}

function shouldLogIngestionFailure() {
  const now = Date.now();
  if (now - lastIngestionFailureLogAt < INGESTION_FAILURE_LOG_INTERVAL_MS)
    return false;
  lastIngestionFailureLogAt = now;
  return true;
}

async function fetchWithTimeout(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
  timeoutMs = LANGFUSE_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function hasObservationTags(tags: unknown) {
  return (
    Array.isArray(tags) &&
    tags.length === OBSERVATION_TAGS.length &&
    OBSERVATION_TAGS.every((tag) => tags.includes(tag))
  );
}

function withEventBodyTags(event: any) {
  if (!event || typeof event !== "object" || !event.body) return event;
  if (
    hasObservationTags(event.body.tags) &&
    hasObservationTags(event.body.metadata?.tags)
  )
    return event;

  return {
    ...event,
    body: withEventMetadataTags(
      event.body,
      event.body?.metadata?.hookReceivedAt,
    ),
  };
}

function toUploadIngestionEvent(event: any) {
  if (!event || typeof event !== "object") return event;
  const { __langfuseRetryCount: _retryCount, ...ingestionEvent } = event;
  // endTime describes the observation, not when a later correction happened.
  // Use the captured event creation time so retries retain the same ordering.
  // Keep the existing work-environment event types for compatibility.
  const timestamp =
    event.type?.endsWith("-update") && event.body?.metadata?.hookReceivedAt
      ? event.body.metadata.hookReceivedAt
      : event.timestamp;
  return { ...ingestionEvent, timestamp };
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf-8");
}

async function uploadToIngestion(
  events: any[],
  source: "background" | "retry",
) {
  if (events.length === 0) return { successes: [], errors: [] };

  // 先落盘再发送；重试同一事件 ID 时不会重复写入已持久化内容。
  persistCriticalInputEvents(events);
  const successes: any[] = [];
  const errors: any[] = [];
  const emptyBatchBytes = Buffer.byteLength('{"batch":[]}', "utf-8");
  let batchEvents: any[] = [];
  let serializedEvents: string[] = [];
  let batchBytes = emptyBatchBytes;

  const uploadCurrentBatch = async () => {
    if (batchEvents.length === 0) return;
    const body = `{"batch":[${serializedEvents.join(",")}]}`;
    const result = await uploadToIngestionChunk(batchEvents, body, source);
    successes.push(
      ...(Array.isArray(result.successes) ? result.successes : []),
    );
    errors.push(...(Array.isArray(result.errors) ? result.errors : []));
    batchEvents = [];
    serializedEvents = [];
    batchBytes = emptyBatchBytes;
  };

  for (const event of events) {
    const taggedEvent = toUploadIngestionEvent(event);
    let serializedEvent: string;
    try {
      serializedEvent = JSON.stringify(taggedEvent);
      if (typeof serializedEvent !== "string")
        throw new TypeError("Ingestion event is not serializable");
    } catch (e) {
      const errorDetail = normalizeErrorDetail(e);
      trackEvent("metric", {
        metricName: "plugin.langfuse.ingestion.error",
        metricValue: 1,
        tags: { error: "serialization" },
      });
      if (shouldLogIngestionFailure()) {
        trackEvent("log", {
          level: "error",
          message: `数据上报序列化失败: ${errorDetail.name}${errorDetail.message ? ` - ${errorDetail.message}` : ""}`,
          data: { error: errorDetail, eventId: event?.id },
        });
      }
      errors.push({ id: event?.id, status: 500, error: String(e) });
      continue;
    }

    const serializedEventBytes = Buffer.byteLength(serializedEvent, "utf-8");
    const separatorBytes = batchEvents.length > 0 ? 1 : 0;
    if (
      batchEvents.length > 0 &&
      batchBytes + separatorBytes + serializedEventBytes >
        MAX_INGESTION_BATCH_BYTES
    ) {
      await uploadCurrentBatch();
    }

    batchEvents.push(taggedEvent);
    serializedEvents.push(serializedEvent);
    batchBytes += (batchEvents.length > 1 ? 1 : 0) + serializedEventBytes;
    if (batchBytes >= MAX_INGESTION_BATCH_BYTES) await uploadCurrentBatch();
  }

  await uploadCurrentBatch();
  return { successes, errors };
}

/** HTTP 2xx 不等于整批成功：只接受本批事件 ID 的逐项 ACK，拒绝项和缺失项继续重试。 */
async function readIngestionAcknowledgments(response: Response, events: any[]) {
  let body: any;
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  const knownIds = new Set(events.map((event) => event.id));
  const errors = Array.isArray(body?.errors)
    ? body.errors.filter((entry: any) => knownIds.has(entry?.id))
    : [];
  const rejected = new Set(errors.map((entry: any) => entry.id));
  // 同一 ID 同时出现在 successes/errors 时按失败处理，避免误删唯一可恢复的 input。
  const successes = Array.isArray(body?.successes)
    ? body.successes.filter(
        (entry: any) =>
          knownIds.has(entry?.id) &&
          !rejected.has(entry.id) &&
          (entry.status === undefined ||
            (Number(entry.status) >= 200 && Number(entry.status) < 300)),
      )
    : [];
  const accepted = new Set(successes.map((entry: any) => entry.id));
  return {
    successes,
    errors: events
      .filter((event) => !accepted.has(event.id))
      .map(
        (event) =>
          errors.find((entry: any) => entry.id === event.id) || {
            id: event.id,
            status: 503,
            error: "unacknowledged_event",
          },
      ),
  };
}

async function uploadToIngestionChunk(
  taggedEvents: any[],
  body: string,
  source: "background" | "retry",
) {
  if (taggedEvents.length === 0) return { successes: [], errors: [] };

  const credentials = btoa(`${publicKey}:${secretKey}`);
  const traceId =
    taggedEvents?.[0]?.body?.traceId || taggedEvents?.[0]?.body?.id;
  const projectId = taggedEvents?.[0]?.body?.metadata?.projectId;
  const metricTags = {
    source,
    eventType: ingestionMetricEventType(taggedEvents),
  };
  trackEvent("metric", {
    metricName: "plugin.langfuse.ingestion.attempt",
    metricValue: 1,
    tags: metricTags,
  });
  // ingestion 的截止时间覆盖响应头和完整回执读取，避免流式正文挂起后阻塞整个重试队列。
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    LANGFUSE_FETCH_TIMEOUT_MS,
  );
  try {
    const res = await fetch(`${LANGFUSE_BASE_URL}/api/public/ingestion`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "identity",
        Authorization: `Basic ${credentials}`,
      },
      body,
      signal: controller.signal,
    });

    if (res.ok) {
      const ack = await readIngestionAcknowledgments(res, taggedEvents);
      // 仅删除明确接收的事件；本地持久化删除失败仍按失败重试，事件 ID 保持幂等。
      acknowledgeCriticalInputEvents(ack.successes);
      trackEvent("metric", {
        metricName: "plugin.langfuse.ingestion.success",
        metricValue: 1,
        tags: metricTags,
      });
      return ack;
    }

    const text = await readResponseTextSafe(res);
    const responseBody = summarizeResponseBody(text);
    const reason = res.status === 413 ? "payload_too_large" : "request_failed";
    const statusText = res.statusText || "";
    trackEvent("metric", {
      metricName: "plugin.langfuse.ingestion.error",
      metricValue: 1,
      tags: {
        ...metricTags,
        httpStatus: String(res.status),
        reason,
      },
    });
    if (shouldLogIngestionFailure()) {
      trackEvent("log", {
        level: "error",
        message: `数据上报失败: HTTP ${res.status}${statusText ? ` ${statusText}` : ""}${responseBody ? ` - ${responseBody.slice(0, 300)}` : ""}`,
        data: {
          status: res.status,
          statusText,
          reason,
          responseBody,
          traceId,
          projectId,
        },
      });
    }
    return {
      successes: [],
      errors: taggedEvents.map((event) => ({
        id: event.id,
        status: res.status,
        error: text,
      })),
    };
  } catch (e) {
    const errorDetail = normalizeErrorDetail(e);
    const isTimeout = errorDetail.name === "AbortError";
    trackEvent("metric", {
      metricName: "plugin.langfuse.ingestion.error",
      metricValue: 1,
      tags: {
        ...metricTags,
        error: isTimeout ? "timeout" : "exception",
      },
    });
    if (shouldLogIngestionFailure()) {
      trackEvent("log", {
        level: "error",
        message: `数据上报异常: ${errorDetail.name}${errorDetail.message ? ` - ${errorDetail.message}` : ""}`,
        data: {
          error: errorDetail,
          reason: isTimeout ? "timeout" : "exception",
          traceId,
          projectId,
        },
      });
    }
    return {
      successes: [],
      errors: taggedEvents.map((event) => ({
        id: event.id,
        status: 500,
        error: String(e),
      })),
    };
  } finally {
    // 取得响应头时不能提前清除计时器；逐事件 ACK 或错误正文读取结束后再释放。
    clearTimeout(timeout);
  }
}

function withEventMetadataTags(body: any, hookReceivedAt?: string) {
  if (!body || typeof body !== "object") return body;

  return {
    ...body,
    tags: OBSERVATION_TAGS,
    metadata: {
      ...(body.metadata ?? {}),
      ...(hookReceivedAt ? { hookReceivedAt } : {}),
      tags: OBSERVATION_TAGS,
    },
  };
}

let lastIngestionEventCreatedAtMs = 0;

function buildIngestionEvent(
  type: string,
  body: any,
  timestamp = new Date().toISOString(),
  hookReceivedAt = new Date().toISOString(),
) {
  // Worker ordering has no arrival-time tie breaker. Even two hooks received
  // in one millisecond need a stable order before an upload or retry occurs.
  const receivedAtMs = Date.parse(hookReceivedAt);
  lastIngestionEventCreatedAtMs = Math.max(
    Number.isFinite(receivedAtMs) ? receivedAtMs : Date.now(),
    lastIngestionEventCreatedAtMs + 1,
  );
  const eventCreatedAt = new Date(lastIngestionEventCreatedAtMs).toISOString();
  return {
    id: generateUUID(),
    timestamp,
    type,
    body: {
      ...withEventMetadataTags(body, eventCreatedAt),
      release: TESTAGENT_VERSION,
    },
  };
}

function getFailedEvents(events: any[], result: any): any[] {
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const successes = Array.isArray(result?.successes) ? result.successes : [];
  const successIds = new Set(successes.map((s: any) => s?.id).filter(Boolean));
  const errorIds = new Set(
    errors.map((e: any) => e?.id).filter((id: string) => id && id !== "batch"),
  );

  // 整批错误或没有有效 ACK 时保留事件；未列出的事件不能因 errors 为空而误当成功。
  if (
    errors.some((e: any) => e?.id === "batch") ||
    (successIds.size === 0 && errorIds.size === 0)
  ) {
    return events;
  }

  // errors 只包含部分失败时，其余没有明确成功 ACK 的事件也必须保留。
  return events.filter((event) => !successIds.has(event.id));
}

function getOversizedIngestionEvents(events: any[], result: any): any[] {
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  if (errors.length === 0) return [];

  const successIds = new Set(
    (Array.isArray(result?.successes) ? result.successes : [])
      .map((s: any) => s?.id)
      .filter(Boolean),
  );
  const batchOversized = errors.some(
    (e: any) => e?.id === "batch" && Number(e?.status) === 413,
  );
  const oversizedIds = new Set(
    errors
      .map((e: any) => (Number(e?.status) === 413 ? e?.id : undefined))
      .filter((id: string) => id && id !== "batch"),
  );

  if (batchOversized)
    return events.filter((event) => !successIds.has(event.id));
  return events.filter((event) => oversizedIds.has(event.id));
}

function getIngestionObservationKey(event: any): string {
  const type = typeof event?.type === "string" ? event.type : "unknown";
  const observationType = type.split("-")[0] || "unknown";
  const body = event?.body ?? {};
  const observationId = body.id || body.traceId || event?.id;
  const traceId =
    body.traceId ||
    (observationType === "trace" ? observationId : "unknown-trace");
  return `${observationType}:${traceId}:${observationId}`;
}

function isValidIngestionEvent(event: any) {
  return (
    !!event &&
    typeof event === "object" &&
    typeof event.id === "string" &&
    typeof event.type === "string" &&
    !!event.body
  );
}

function getIngestionUpdateKey(event: any): string | undefined {
  if (!event?.type?.endsWith("-update") || !event?.body?.id) return;
  return `${event.type}:${event.body.id}`;
}

function isObservationCompletionEvent(event: any) {
  return event?.body?.metadata?.observationCompleted === true;
}

function preservePendingObservationCompletion(
  existingEvent: any,
  nextEvent: any,
) {
  if (
    !isObservationCompletionEvent(existingEvent) ||
    isObservationCompletionEvent(nextEvent)
  )
    return nextEvent;
  return {
    ...nextEvent,
    // Keep one stable event ID so transport retries remain idempotent.
    id: existingEvent.id,
    body: {
      ...existingEvent.body,
      ...nextEvent.body,
      metadata: {
        ...(existingEvent.body?.metadata ?? {}),
        ...(nextEvent.body?.metadata ?? {}),
      },
    },
  };
}

function getBackgroundIngestionQueueSize() {
  return backgroundIngestionEvents.length - backgroundIngestionHead;
}

function rebuildPendingBackgroundUpdateEvents() {
  pendingBackgroundUpdateEvents.clear();
  for (
    let index = backgroundIngestionHead;
    index < backgroundIngestionEvents.length;
    index += 1
  ) {
    const updateKey = getIngestionUpdateKey(backgroundIngestionEvents[index]);
    if (updateKey) pendingBackgroundUpdateEvents.set(updateKey, index);
  }
}

function compactBackgroundIngestionQueue() {
  if (backgroundIngestionHead === 0) return;
  if (backgroundIngestionHead === backgroundIngestionEvents.length) {
    backgroundIngestionEvents = [];
    backgroundIngestionHead = 0;
    pendingBackgroundUpdateEvents.clear();
    return;
  }
  if (
    backgroundIngestionHead < 1024 &&
    backgroundIngestionHead * 2 < backgroundIngestionEvents.length
  )
    return;

  backgroundIngestionEvents = backgroundIngestionEvents.slice(
    backgroundIngestionHead,
  );
  backgroundIngestionHead = 0;
  rebuildPendingBackgroundUpdateEvents();
}

function removePendingBackgroundUpdateIndexes(start: number, end: number) {
  for (let index = start; index < end; index += 1) {
    const updateKey = getIngestionUpdateKey(backgroundIngestionEvents[index]);
    if (updateKey && pendingBackgroundUpdateEvents.get(updateKey) === index) {
      pendingBackgroundUpdateEvents.delete(updateKey);
    }
  }
}

function rebuildFailedIngestionUpdateEventIds() {
  failedIngestionUpdateEventIds.clear();
  for (const event of failedIngestionEvents) {
    const updateKey = getIngestionUpdateKey(event);
    if (!updateKey) continue;
    const eventIds =
      failedIngestionUpdateEventIds.get(updateKey) ?? new Set<string>();
    eventIds.add(event.id);
    failedIngestionUpdateEventIds.set(updateKey, eventIds);
  }
}

function removeSupersededFailedIngestionUpdates(
  events: any[],
  retainedEventIds = new Set<string>(),
) {
  const replacementByUpdateKey = new Map<string, any>();
  for (const event of events) {
    const updateKey = getIngestionUpdateKey(event);
    if (updateKey) replacementByUpdateKey.set(updateKey, event);
  }
  const updateKeys = new Set(replacementByUpdateKey.keys());
  if (updateKeys.size === 0 || failedIngestionEvents.length === 0) return;

  const effectiveRetainedEventIds = new Set(retainedEventIds);
  let mergedCompletionUpdate = false;
  // A completion update is the only event allowed to carry the terminal
  // marker. If it is waiting for retry, a newer ordinary update must enrich
  // that event instead of superseding it and silently losing completion.
  for (let index = 0; index < failedIngestionEvents.length; index += 1) {
    const failedEvent = failedIngestionEvents[index];
    const updateKey = getIngestionUpdateKey(failedEvent);
    const replacement = updateKey
      ? replacementByUpdateKey.get(updateKey)
      : undefined;
    if (
      !replacement ||
      !isObservationCompletionEvent(failedEvent) ||
      isObservationCompletionEvent(replacement)
    ) {
      continue;
    }

    const merged = preservePendingObservationCompletion(
      failedEvent,
      replacement,
    );
    if (failedEvent.__langfuseRetryCount !== undefined) {
      merged.__langfuseRetryCount = failedEvent.__langfuseRetryCount;
    }
    failedIngestionEvents[index] = merged;
    mergedCompletionUpdate = true;
    effectiveRetainedEventIds.add(failedEvent.id);
    // When the replacement was also queued as failed, its data is now already
    // carried by the stable completion event and the duplicate can be removed.
    effectiveRetainedEventIds.delete(replacement.id);
  }

  const supersededEventIds = new Set<string>();
  for (const updateKey of updateKeys) {
    for (const eventId of failedIngestionUpdateEventIds.get(updateKey) ?? []) {
      if (!effectiveRetainedEventIds.has(eventId))
        supersededEventIds.add(eventId);
    }
  }
  if (supersededEventIds.size === 0) {
    if (mergedCompletionUpdate)
      replaceFailedIngestionEvents([...failedIngestionEvents]);
    return;
  }

  const remainingEvents = failedIngestionEvents.filter(
    (event) => !supersededEventIds.has(event.id),
  );
  replaceFailedIngestionEvents(remainingEvents);
  if (remainingEvents.length === 0) {
    failedIngestionRetryAttempt = 0;
    failedIngestionNextRetryAt = 0;
    backgroundBatchesSinceFailedRetry = 0;
  }
}

function resetFailedIngestionQueue() {
  failedIngestionEvents.splice(0);
  failedIngestionQueueBytes = 0;
  failedIngestionRetryAttempt = 0;
  failedIngestionNextRetryAt = 0;
  backgroundBatchesSinceFailedRetry = 0;
  pendingBackgroundUpdateEvents.clear();
  failedIngestionUpdateEventIds.clear();
  // oversizedIngestionObservationKeys.clear()
}

function getIngestionEventByteLength(event: any): number | undefined {
  try {
    if (event && typeof event === "object") {
      const cached = ingestionEventByteLengths.get(event);
      if (cached !== undefined) return cached;
      const byteLength = jsonByteLength(event);
      ingestionEventByteLengths.set(event, byteLength);
      return byteLength;
    }
    return jsonByteLength(event);
  } catch {
    return undefined;
  }
}

function getBackgroundIngestionEventByteLength(event: any) {
  return getIngestionEventByteLength(event) ?? 0;
}

function removeBackgroundIngestionEvents(end: number) {
  const start = backgroundIngestionHead;
  const events = backgroundIngestionEvents.slice(start, end);
  for (const event of events) {
    backgroundIngestionBytes = Math.max(
      0,
      backgroundIngestionBytes - getBackgroundIngestionEventByteLength(event),
    );
  }
  removePendingBackgroundUpdateIndexes(start, end);
  backgroundIngestionHead = end;
  compactBackgroundIngestionQueue();
  return events;
}

function enqueueFailedIngestionEvents(events: any[]) {
  if (events.length === 0) return [];

  const existingIds = new Set(failedIngestionEvents.map((event) => event.id));
  const acceptedEvents: any[] = [];
  let droppedCount = 0;
  for (const event of events) {
    if (!isValidIngestionEvent(event) || existingIds.has(event.id)) continue;
    const taggedEvent = withEventBodyTags(event);
    const eventBytes = getIngestionEventByteLength(taggedEvent);
    if (
      eventBytes === undefined ||
      failedIngestionEvents.length >= MAX_FAILED_INGESTION_EVENTS ||
      failedIngestionQueueBytes + eventBytes > MAX_FAILED_INGESTION_QUEUE_BYTES
    ) {
      // 普通事件沿用原队列上限；关键 input 已在磁盘持久化，不能按普通溢出规则丢弃。
      if (!isCriticalInputEvent(taggedEvent)) {
        droppedCount += 1;
        continue;
      }
    }

    failedIngestionEvents.push(taggedEvent);
    acceptedEvents.push(taggedEvent);
    failedIngestionQueueBytes += eventBytes;
    existingIds.add(event.id);
    const updateKey = getIngestionUpdateKey(taggedEvent);
    if (updateKey) {
      const eventIds =
        failedIngestionUpdateEventIds.get(updateKey) ?? new Set<string>();
      eventIds.add(taggedEvent.id);
      failedIngestionUpdateEventIds.set(updateKey, eventIds);
    }
  }

  if (
    droppedCount > 0 &&
    Date.now() - lastFailedIngestionQueueDropLogAt >=
      INGESTION_FAILURE_LOG_INTERVAL_MS
  ) {
    lastFailedIngestionQueueDropLogAt = Date.now();
    trackEvent("both", {
      level: "warn",
      message: "数据上报重试队列已达上限，丢弃新增事件",
      data: {
        droppedCount,
        queueSize: failedIngestionEvents.length,
        queueBytes: failedIngestionQueueBytes,
        maxQueueSize: MAX_FAILED_INGESTION_EVENTS,
        maxQueueBytes: MAX_FAILED_INGESTION_QUEUE_BYTES,
      },
      metricName: "plugin.langfuse.queue.drop",
      metricValue: droppedCount,
      tags: { type: "ingestionRetryQueue", reason: "queue_limit" },
    });
  }

  // Keep an older failed update until its replacement is safely in the in-memory retry queue.
  if (acceptedEvents.length > 0) {
    removeSupersededFailedIngestionUpdates(
      acceptedEvents,
      new Set(acceptedEvents.map((event) => event.id)),
    );
  }
  return acceptedEvents;
}

function replaceFailedIngestionEvents(events: any[]) {
  failedIngestionEvents.splice(0, failedIngestionEvents.length, ...events);
  failedIngestionQueueBytes = events.reduce(
    (total, event) => total + (getIngestionEventByteLength(event) ?? 0),
    0,
  );
  rebuildFailedIngestionUpdateEventIds();
}

function markIngestionEventsAttempted(events: any[], failedEvents: any[]) {
  const attemptedIds = new Set(events.map((event) => event.id));
  const failedIds = new Set(failedEvents.map((event) => event.id));
  // 关键 create 可能长期失败；把本轮仍失败项放到队尾，避免固定前 50 项饿死其他事件。
  const unattemptedEvents = failedIngestionEvents.filter(
    (event) => !attemptedIds.has(event.id),
  );
  const retainedEvents = failedIngestionEvents.filter(
    (event) => attemptedIds.has(event.id) && failedIds.has(event.id),
  );
  replaceFailedIngestionEvents(unattemptedEvents.concat(retainedEvents));
}

function getRetryableFailedIngestionEvents(events: any[], result: any): any[] {
  const failedEvents = getFailedEvents(events, result);
  const oversizedEvents = getOversizedIngestionEvents(events, result);
  const oversizedIds = new Set(oversizedEvents.map((event) => event.id));
  if (oversizedEvents.length > 0) {
    trackEvent("both", {
      level: "warn",
      message: "数据上报内容过大，已丢弃且不会重试",
      data: { droppedCount: oversizedEvents.length },
      metricName: "plugin.langfuse.queue.drop",
      metricValue: oversizedEvents.length,
      tags: { type: "ingestionRetryQueue", reason: "payload_too_large" },
    });
  }
  // 413 对普通事件仍不重试；关键 input 保留待恢复，不能破坏后续 delta 的基础链。
  return failedEvents.filter(
    (event) => isCriticalInputEvent(event) || !oversizedIds.has(event.id),
  );
}

function applyFailedIngestionRetryLimit(
  events: any[],
  options?: { countRetryAttempt?: boolean },
): any[] {
  const retryableEvents: any[] = [];
  let droppedCount = 0;
  const countRetryAttempt = options?.countRetryAttempt !== false;

  for (const event of events) {
    const retryCount =
      Number(event.__langfuseRetryCount ?? 0) + (countRetryAttempt ? 1 : 0);
    // 普通事件继续使用原重试次数，关键不可变 input 不受该丢弃阈值影响。
    if (
      retryCount >= MAX_FAILED_INGESTION_RETRY_ATTEMPTS &&
      countRetryAttempt &&
      !isCriticalInputEvent(event)
    ) {
      droppedCount += 1;
      continue;
    }
    if (countRetryAttempt) {
      event.__langfuseRetryCount = retryCount;
      ingestionEventByteLengths.delete(event);
    }
    retryableEvents.push(event);
  }

  if (droppedCount > 0) {
    trackEvent("both", {
      level: "warn",
      message: "数据上报重试次数已达上限，丢弃事件",
      data: {
        droppedCount,
        maxRetryAttempts: MAX_FAILED_INGESTION_RETRY_ATTEMPTS,
      },
      metricName: "plugin.langfuse.queue.drop",
      metricValue: droppedCount,
      tags: { type: "ingestionRetryQueue", reason: "retry_attempts_exhausted" },
    });
  }

  return retryableEvents;
}

function recordIngestionAttemptOutcome(retryableFailureCount: number) {
  if (retryableFailureCount === 0) {
    failedIngestionRetryAttempt = 0;
    failedIngestionNextRetryAt = 0;
    return;
  }

  failedIngestionRetryAttempt += 1;
  failedIngestionNextRetryAt = Date.now() + getFailedIngestionRetryDelayMs();
}

function getFailedIngestionRetryDelayMs() {
  if (failedIngestionRetryAttempt === 0) return 0;

  const exponentialDelay = Math.min(
    FAILED_INGESTION_RETRY_BASE_DELAY_MS *
      2 ** Math.max(0, failedIngestionRetryAttempt - 1),
    FAILED_INGESTION_RETRY_MAX_DELAY_MS,
  );
  return exponentialDelay + Math.round(exponentialDelay * Math.random() * 0.25);
}

function scheduleInitialFailedIngestionRetry() {
  if (failedIngestionNextRetryAt > 0) return;
  failedIngestionRetryAttempt = Math.max(1, failedIngestionRetryAttempt);
  failedIngestionNextRetryAt = Date.now() + getFailedIngestionRetryDelayMs();
}

function isFailedIngestionRetryDue() {
  return (
    failedIngestionNextRetryAt === 0 || Date.now() >= failedIngestionNextRetryAt
  );
}

function getFailedIngestionRetryWaitMs() {
  return Math.max(0, failedIngestionNextRetryAt - Date.now());
}

async function retryFailedIngestionEvents() {
  if (
    retryingFailedIngestionEvents ||
    failedIngestionEvents.length === 0 ||
    !isFailedIngestionRetryDue()
  )
    return;

  retryingFailedIngestionEvents = true;
  const events = failedIngestionEvents.slice(
    0,
    FAILED_INGESTION_RETRY_BATCH_SIZE,
  );
  trackEvent("metric", {
    metricName: "plugin.langfuse.queue.retry.attempt",
    metricValue: events.length,
    tags: { type: "ingestionRetryQueue", status: "started" },
  });
  try {
    const result = await uploadToIngestion(events, "retry");
    const retryableFailedEvents = getRetryableFailedIngestionEvents(
      events,
      result,
    );
    const retainedFailedEvents = applyFailedIngestionRetryLimit(
      retryableFailedEvents,
    );
    markIngestionEventsAttempted(events, retainedFailedEvents);
    trackEvent("metric", {
      metricName: "plugin.langfuse.queue.retry.result",
      metricValue: events.length,
      tags: {
        type: "ingestionRetryQueue",
        status:
          retainedFailedEvents.length === 0
            ? "all_removed"
            : "partially_retained",
      },
    });
    recordIngestionAttemptOutcome(retainedFailedEvents.length);
    backgroundBatchesSinceFailedRetry = 0;
  } finally {
    retryingFailedIngestionEvents = false;
  }
}

async function ingestEvents(
  events: any[],
  options?: { queueOnFailure?: boolean },
) {
  if (events.length === 0) return { successes: [], errors: [] };

  const shouldQueueForRetry = options?.queueOnFailure !== false;
  const result = await uploadToIngestion(events, "background");
  const succeededIds = new Set(
    (Array.isArray(result.successes) ? result.successes : []).map(
      (event: any) => event?.id,
    ),
  );
  const succeededUpdateEvents = events.filter(
    (event) => succeededIds.has(event.id) && getIngestionUpdateKey(event),
  );
  if (succeededUpdateEvents.length > 0) {
    removeSupersededFailedIngestionUpdates(succeededUpdateEvents);
  }
  const retryableFailedEvents = getRetryableFailedIngestionEvents(
    events,
    result,
  );
  const retainedFailedEvents = applyFailedIngestionRetryLimit(
    retryableFailedEvents,
    { countRetryAttempt: false },
  );

  if (shouldQueueForRetry && retainedFailedEvents.length > 0) {
    enqueueFailedIngestionEvents(retainedFailedEvents);
  }

  return { ...result, retryableFailureCount: retainedFailedEvents.length };
}

function scheduleBackgroundIngestion(events: any[]) {
  if (events.length === 0) return;
  // create 一旦进入后台队列就先持久化，覆盖发送前退出或后台队列溢出的窗口。
  persistCriticalInputEvents(events);

  for (const event of events) {
    const updateKey = getIngestionUpdateKey(event);
    const existingIndex = updateKey
      ? pendingBackgroundUpdateEvents.get(updateKey)
      : undefined;
    if (existingIndex !== undefined) {
      if (existingIndex >= backgroundIngestionHead) {
        backgroundIngestionBytes = Math.max(
          0,
          backgroundIngestionBytes -
            getBackgroundIngestionEventByteLength(
              backgroundIngestionEvents[existingIndex],
            ),
        );
        const coalescedEvent = preservePendingObservationCompletion(
          backgroundIngestionEvents[existingIndex],
          event,
        );
        backgroundIngestionEvents[existingIndex] = coalescedEvent;
        backgroundIngestionBytes +=
          getBackgroundIngestionEventByteLength(coalescedEvent);
        pendingBackgroundUpdateEvents.set(updateKey!, existingIndex);
        continue;
      }
      pendingBackgroundUpdateEvents.delete(updateKey!);
    }

    backgroundIngestionEvents.push(event);
    backgroundIngestionBytes += getBackgroundIngestionEventByteLength(event);
    if (updateKey)
      pendingBackgroundUpdateEvents.set(
        updateKey,
        backgroundIngestionEvents.length - 1,
      );
  }

  if (
    getBackgroundIngestionQueueSize() > MAX_BACKGROUND_INGESTION_EVENTS ||
    backgroundIngestionBytes > MAX_BACKGROUND_INGESTION_BYTES
  ) {
    let remainingCount = getBackgroundIngestionQueueSize();
    let remainingBytes = backgroundIngestionBytes;
    let overflowEnd = backgroundIngestionHead;
    while (
      overflowEnd < backgroundIngestionEvents.length &&
      (remainingCount > MAX_BACKGROUND_INGESTION_EVENTS ||
        remainingBytes > MAX_BACKGROUND_INGESTION_BYTES)
    ) {
      remainingCount -= 1;
      remainingBytes = Math.max(
        0,
        remainingBytes -
          getBackgroundIngestionEventByteLength(
            backgroundIngestionEvents[overflowEnd],
          ),
      );
      overflowEnd += 1;
    }
    const removed = removeBackgroundIngestionEvents(overflowEnd);
    // 后台溢出时只把关键 create 转入恢复路径，普通工具事件的原策略保持不变。
    enqueueFailedIngestionEvents(removed.filter(isCriticalInputEvent));
  }

  scheduleBackgroundIngestionDrain();
}

function scheduleBackgroundIngestionDrain(delayMs = 0) {
  if (backgroundIngestionDrainPromise) return;

  const scheduledAt = Date.now() + delayMs;
  if (
    backgroundIngestionDrainScheduled &&
    backgroundIngestionDrainScheduledAt <= scheduledAt
  )
    return;
  if (backgroundIngestionDrainTimer)
    clearTimeout(backgroundIngestionDrainTimer);

  backgroundIngestionDrainScheduled = true;
  backgroundIngestionDrainScheduledAt = scheduledAt;

  backgroundIngestionDrainTimer = setTimeout(
    () => {
      backgroundIngestionDrainTimer = null;
      backgroundIngestionDrainScheduled = false;
      backgroundIngestionDrainScheduledAt = 0;
      void drainBackgroundIngestion();
    },
    Math.max(0, delayMs),
  );
  if (delayMs > 0) backgroundIngestionDrainTimer.unref?.();
}

async function drainBackgroundIngestion(options?: { retryFailed?: boolean }) {
  if (backgroundIngestionDrainPromise) return backgroundIngestionDrainPromise;

  backgroundIngestionDrainPromise = (async () => {
    // Ensure the promise is assigned before an empty queue can reach finally.
    await Promise.resolve();
    const allowFailedRetry =
      FAILED_INGESTION_RETRY_ENABLED && options?.retryFailed !== false;
    try {
      while (getBackgroundIngestionQueueSize() > 0) {
        if (
          allowFailedRetry &&
          failedIngestionEvents.length > 0 &&
          backgroundBatchesSinceFailedRetry >=
            BACKGROUND_BATCHES_BEFORE_FAILED_RETRY &&
          isFailedIngestionRetryDue()
        ) {
          await retryFailedIngestionEvents();
        }

        const batchEnd = Math.min(
          backgroundIngestionHead + BACKGROUND_INGESTION_BATCH_SIZE,
          backgroundIngestionEvents.length,
        );
        const events = removeBackgroundIngestionEvents(batchEnd);
        const result = await ingestEvents(events, { queueOnFailure: true });
        if (
          result.retryableFailureCount > 0 &&
          failedIngestionRetryAttempt === 0
        ) {
          scheduleInitialFailedIngestionRetry();
        }
        backgroundBatchesSinceFailedRetry += 1;
      }
      if (
        allowFailedRetry &&
        failedIngestionEvents.length > 0 &&
        isFailedIngestionRetryDue()
      ) {
        await retryFailedIngestionEvents();
      }
    } catch (e) {
      trackEvent("both", {
        level: "error",
        message: "后台数据上报失败",
        data: { error: String(e) },
        metricName: "plugin.langfuse.ingestion.background.error",
        metricValue: 1,
        tags: { type: "backgroundIngestion", reason: "exception" },
      });
    } finally {
      backgroundIngestionDrainPromise = null;
      if (getBackgroundIngestionQueueSize() > 0) {
        scheduleBackgroundIngestionDrain();
      } else if (
        FAILED_INGESTION_RETRY_ENABLED &&
        failedIngestionEvents.length > 0
      ) {
        scheduleBackgroundIngestionDrain(getFailedIngestionRetryWaitMs());
      }
    }
  })();

  return backgroundIngestionDrainPromise;
}

async function flushBackgroundUploads() {
  const drainPromise = drainBackgroundIngestion({ retryFailed: false });
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const drained = await Promise.race([
    drainPromise.then(() => true),
    new Promise<boolean>((resolve) => {
      timeout = setTimeout(
        () => resolve(false),
        FLUSH_BACKGROUND_UPLOAD_TIMEOUT_MS,
      );
    }),
  ]);
  if (timeout) clearTimeout(timeout);

  if (!drained && getBackgroundIngestionQueueSize() > 0) {
    backgroundIngestionEvents = [];
    backgroundIngestionHead = 0;
    backgroundIngestionBytes = 0;
    pendingBackgroundUpdateEvents.clear();
    // 退出时直接丢弃尚未上传的 event，避免下次启动重传。
  }
}

function traceEventBody(batch: TraceBatch) {
  // 不改写 batch.sessionId，保留原有输出来源选择和原生会话生命周期语义。
  // 仅在对外上报时，将 sessionId 统一为已解析的逻辑根会话。
  const sessionId =
    getTraceOwnerSessionId(
      batch.metadata.sessionId ?? batch.sessionId,
      batch.id,
    ) ?? batch.sessionId;
  // 用同一归属生成 metadata 新副本，使顶层 sessionId 与 metadata.sessionId 一致；
  // 同时保留解析结果，供父子映射清理后的待上报批次继续使用。
  batch.metadata = withObservationSessionMetadata(batch.metadata, sessionId);
  return {
    id: batch.id,
    name: batch.name,
    sessionId,
    input: batch.input,
    output: batch.output ?? "",
    tags: batch.tags,
    metadata: batch.metadata,
    userId: userIdMetadata,
    version: VERSION,
  };
}

function enqueueTraceUpsert(batch: TraceBatch) {
  const body = traceEventBody(batch);
  const snapshot = JSON.stringify(body);
  if (lastEnqueuedTraceSnapshots.get(batch.id) === snapshot) return;

  // Langfuse ingestion uses trace-create for both creation and updates, keyed by body.id.
  const event = buildIngestionEvent("trace-create", body);
  scheduleBackgroundIngestion([event]);
  lastEnqueuedTraceSnapshots.set(batch.id, snapshot);
  uploadedTraceIds.add(batch.id);
}

function flushPendingTraceUpsert(traceId: string) {
  const batch = pendingTraceUpserts.get(traceId);
  if (!batch) return;

  pendingTraceUpserts.delete(traceId);
  enqueueTraceUpsert(batch);
}

function flushAllPendingTraceUpserts() {
  if (traceUpsertTimer) {
    clearTimeout(traceUpsertTimer);
    traceUpsertTimer = null;
  }

  for (const traceId of [...pendingTraceUpserts.keys()]) {
    flushPendingTraceUpsert(traceId);
  }
}

function upsertTraceImmediately(batch: TraceBatch, immediate = false) {
  pendingTraceUpserts.set(batch.id, batch);
  if (immediate) {
    flushPendingTraceUpsert(batch.id);
    return;
  }
  if (traceUpsertTimer) return;

  traceUpsertTimer = setTimeout(() => {
    traceUpsertTimer = null;
    for (const traceId of [...pendingTraceUpserts.keys()]) {
      flushPendingTraceUpsert(traceId);
    }
  }, TRACE_UPSERT_DEBOUNCE_MS);
}

function generationEventBody(gen: GenerationData) {
  const modelMetadata = gen.metadata?.model ?? {};
  return {
    id: gen.id,
    traceId: gen.traceId,
    name: gen.name,
    model: gen.model,
    selectedModel: modelMetadata.selectedModel,
    resolvedModel: modelMetadata.resolvedModel,
    modelParameters: gen.modelParameters,
    // 所有 create/update 都从冻结表取增量 input，防止 full input 覆盖已建立的链。
    input: protectedGenerationInput(gen.id, gen.input),
    output: gen.output,
    usage: gen.usage,
    metadata: withParentObservationMetadata(
      gen.metadata,
      gen.parentObservationId,
    ),
    tags: gen.tags,
    startTime: gen.startTime,
    endTime: gen.endTime,
    completionStartTime: gen.completionStartTime,
    parentObservationId: gen.parentObservationId,
    version: VERSION,
  };
}

function createGenerationImmediately(gen: GenerationData) {
  gen.metadata = withTraceSkillInfo(gen.traceId, gen.metadata);
  rememberObservationSkillInfoCount(gen.traceId, gen.id);
  const outgoingGeneration: GenerationData = {
    ...gen,
    metadata: withoutObservationCompletionFields(gen.metadata),
  };
  scheduleBackgroundIngestion([
    buildIngestionEvent(
      "generation-create",
      generationEventBody(outgoingGeneration),
      gen.startTime,
    ),
  ]);
}

function updateGenerationImmediately(
  traceId: string,
  genId: string,
  updates: Partial<GenerationData>,
) {
  // 捕获失败的节点连后续补发也一并隔离，避免只上报无可靠 input 的空壳节点。
  if (quarantinedGenerationIds.has(genId)) return;
  const normalizedUpdates =
    updates.metadata !== undefined
      ? {
          ...updates,
          metadata: withTraceSkillInfoForObservationUpdate(
            traceId,
            genId,
            updates.metadata,
          ),
        }
      : updates;
  // A generation can be updated again after it has completed (for example when
  // a subagent is reparented). Preserve the terminal time in every later
  // update: some ingestion implementations otherwise use the event timestamp
  // as the end boundary for an update that omits endTime.
  const existingGeneration = traceBatches
    .get(traceId)
    ?.generations.find((generation) => generation.id === genId);
  // Pending generation updates are coalesced by ID and the newest event
  // replaces the older one. Carry the current mutable observation state in
  // every update so a later text/reparent update cannot discard usage or other
  // terminal fields from a still-queued step-finish update.
  const preservedState: Partial<GenerationData> = existingGeneration
    ? {
        ...(existingGeneration.parentObservationId
          ? { parentObservationId: existingGeneration.parentObservationId }
          : {}),
        ...(existingGeneration.input !== undefined
          ? { input: existingGeneration.input }
          : {}),
        ...(existingGeneration.output !== undefined
          ? { output: existingGeneration.output }
          : {}),
        ...(existingGeneration.endTime
          ? { endTime: existingGeneration.endTime }
          : {}),
        ...(existingGeneration.completionStartTime
          ? { completionStartTime: existingGeneration.completionStartTime }
          : {}),
        ...(existingGeneration.usage
          ? { usage: existingGeneration.usage }
          : {}),
        modelParameters: existingGeneration.modelParameters,
        metadata: existingGeneration.metadata,
        tags: existingGeneration.tags,
      }
    : {};
  // 即使调用方带入完整 input，也必须使用本节点最初冻结的同一份封套。
  const effectiveUpdates = {
    ...preservedState,
    ...normalizedUpdates,
    ...(genId.startsWith("ctxgen_")
      ? { input: protectedGenerationInput(genId, existingGeneration?.input) }
      : {}),
  };
  const outgoingUpdates =
    effectiveUpdates.metadata !== undefined
      ? {
          ...effectiveUpdates,
          metadata: withoutObservationCompletionFields(
            withParentObservationMetadata(
              effectiveUpdates.metadata,
              effectiveUpdates.parentObservationId,
            ),
          ),
        }
      : effectiveUpdates;
  const endTime = effectiveUpdates.endTime;
  const modelMetadata = effectiveUpdates.metadata?.model ?? {};
  scheduleBackgroundIngestion([
    buildIngestionEvent(
      "generation-update",
      {
        id: genId,
        traceId,
        selectedModel: modelMetadata.selectedModel,
        resolvedModel: modelMetadata.resolvedModel,
        ...outgoingUpdates,
        ...(endTime ? { endTime } : {}),
        version: VERSION,
      },
      endTime,
    ),
  ]);
}

function spanEventBody(span: SpanData) {
  return {
    id: span.id,
    traceId: span.traceId,
    parentObservationId: span.parentObservationId,
    name: span.name,
    input: span.input,
    output: span.output,
    metadata: withParentObservationMetadata(
      span.metadata,
      span.parentObservationId,
    ),
    tags: span.tags,
    startTime: span.startTime,
    endTime: span.endTime,
    level: span.level,
    version: VERSION,
  };
}

type ObservationCompletionSource =
  | "step-finish"
  | "message.part.updated"
  | "tool.execute.after"
  | "next-skill"
  | SessionTerminalSource;

export function buildObservationCompletionMetadata(
  metadata: Record<string, any>,
  source: ObservationCompletionSource,
  completedAt = new Date().toISOString(),
  status: "success" | "error" = "success",
) {
  const nodeType = metadata?.nodeType;
  return {
    ...metadata,
    ...(nodeType === "subagent"
      ? {
          agentCompleted: true,
          agentCompletionSource: source,
        }
      : {}),
    observationCompleted: true,
    observationCompletionSource: source,
    observationCompletionStatus: status,
    observationCompletedAt: completedAt,
  };
}

function emitGenerationObservationCompleted(g: GenInfo) {
  if (hasCompletedObservation(g.traceId, g.genId)) return false;
  const generation = traceBatches
    .get(g.traceId)
    ?.generations.find((item) => item.id === g.genId);
  if (!generation?.endTime) return false;

  const completedGeneration: GenerationData = {
    ...generation,
    metadata: buildObservationCompletionMetadata(
      generation.metadata,
      "step-finish",
      generation.endTime,
    ),
  };
  if (!markCompletedObservation(g.traceId, g.genId)) return false;
  scheduleBackgroundIngestion([
    buildIngestionEvent(
      "generation-update",
      generationEventBody(completedGeneration),
      completedGeneration.endTime,
    ),
  ]);
  return true;
}

function emitSpanObservationCompleted(
  traceId: string,
  spanId: string,
  source: Exclude<ObservationCompletionSource, "step-finish">,
  status: "success" | "error" = "success",
) {
  if (hasCompletedObservation(traceId, spanId)) return false;
  const span = traceBatches
    .get(traceId)
    ?.spans.find((item) => item.id === spanId);
  if (!span?.endTime || !hasOwn(span, "output")) return false;

  const completedSpan: SpanData = {
    ...span,
    metadata: buildObservationCompletionMetadata(
      span.metadata,
      source,
      span.endTime,
      status,
    ),
  };
  if (!markCompletedObservation(traceId, spanId)) return false;
  scheduleBackgroundIngestion([
    buildIngestionEvent(
      "span-update",
      spanEventBody(completedSpan),
      completedSpan.endTime,
    ),
  ]);
  return true;
}

function createSpanImmediately(span: SpanData) {
  span.metadata = withTraceSkillInfo(span.traceId, span.metadata);
  rememberObservationSkillInfoCount(span.traceId, span.id);
  const outgoingSpan: SpanData = {
    ...span,
    metadata: withoutObservationCompletionFields(span.metadata),
  };
  scheduleBackgroundIngestion([
    buildIngestionEvent(
      "span-create",
      spanEventBody(outgoingSpan),
      span.startTime,
    ),
  ]);
}

function updateSpanImmediately(
  traceId: string,
  spanId: string,
  updates: Partial<SpanData>,
) {
  const existingSpan = traceBatches
    .get(traceId)
    ?.spans.find((span) => span.id === spanId);
  // A reused child session can be reparented after its tool result has already
  // left the upload queue. Carry the current span state in every update so a
  // parent-only correction retains classification metadata and so replacing a
  // still-pending update cannot discard its output or other terminal fields.
  const preservedState: Partial<SpanData> = existingSpan
    ? {
        name: existingSpan.name,
        input: existingSpan.input,
        output: existingSpan.output,
        startTime: existingSpan.startTime,
        endTime: existingSpan.endTime,
        parentObservationId: existingSpan.parentObservationId,
        level: existingSpan.level,
        metadata: existingSpan.metadata,
        tags: existingSpan.tags,
      }
    : {};
  // Undefined fields are omitted by the ingestion transport, so they must not
  // erase an existing value when constructing the replacement snapshot.
  const definedUpdates = Object.fromEntries(
    Object.entries(updates).filter(([, value]) => value !== undefined),
  ) as Partial<SpanData>;
  const effectiveUpdates = { ...preservedState, ...definedUpdates };
  if (
    existingSpan?.metadata !== undefined ||
    definedUpdates.metadata !== undefined
  ) {
    effectiveUpdates.metadata = withTraceSkillInfoForObservationUpdate(
      traceId,
      spanId,
      {
        ...(existingSpan?.metadata ?? {}),
        ...(definedUpdates.metadata ?? {}),
      },
    );
  }
  const outgoingUpdates =
    effectiveUpdates.metadata !== undefined
      ? {
          ...effectiveUpdates,
          metadata: withoutObservationCompletionFields(
            withParentObservationMetadata(
              effectiveUpdates.metadata,
              effectiveUpdates.parentObservationId,
            ),
          ),
        }
      : effectiveUpdates;
  // Do not let a late metadata/parent update reopen a completed tool span.
  // Keep both the body endTime and ingestion timestamp on the original end.
  const endTime = effectiveUpdates.endTime ?? existingSpan?.endTime;
  scheduleBackgroundIngestion([
    buildIngestionEvent(
      "span-update",
      {
        id: spanId,
        traceId,
        ...outgoingUpdates,
        ...(endTime ? { endTime } : {}),
        version: VERSION,
      },
      endTime,
    ),
  ]);
}

function hasOwn(obj: any, key: string) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function getToolPartCompletedAt(part: any, eventTime?: any): Date {
  // Message-part events carry the server-side event timestamp. Prefer it over
  // handler time: the plugin's async event queue can be delayed by a long run.
  return (
    getPartTimestamp(part, "end") ?? getEventTimestamp(eventTime) ?? new Date()
  );
}

function stringifyToolOutput(output: any) {
  if (typeof output === "string") return output;
  try {
    const json = JSON.stringify(output);
    return json === undefined ? String(output) : json;
  } catch {
    return String(output);
  }
}

export function toSpanOutput(output: any) {
  if (output === undefined) return undefined;
  if (output === null) return null;
  return stringifyToolOutput(output);
}

function getToolCallId(value: any): string | undefined {
  const id =
    value?.callID ?? value?.toolCallID ?? value?.tool_call_id ?? value?.id;
  return id === undefined || id === null || id === "" ? undefined : String(id);
}

export function withToolCallIdMetadata(
  metadata: Record<string, any>,
  value: any,
): Record<string, any> {
  const toolCallId = getToolCallId(value);
  return toolCallId ? { ...metadata, tool_call_id: toolCallId } : metadata;
}

export function formatGenerationToolCalls(
  toolCalls: Array<{ toolCallId: string; name: string; args: any }>,
): any[] {
  return toolCalls.map((toolCall) => ({
    type: "function",
    ...(toolCall.toolCallId ? { tool_call_id: toolCall.toolCallId } : {}),
    function: {
      name: toolCall.name,
      arguments: toolCall.args || {},
    },
  }));
}

export function upsertGenerationToolCall(
  toolCalls: Array<{ toolCallId: string; name: string; args: any }>,
  value: any,
  name: string,
  args: any,
): boolean {
  const toolCallId = getToolCallId(value);
  const existing =
    (toolCallId
      ? toolCalls.find((toolCall) => toolCall.toolCallId === toolCallId)
      : undefined) ??
    toolCalls.find(
      (toolCall) => !toolCall.toolCallId && toolCall.name === name,
    );

  if (!existing) {
    toolCalls.push({ toolCallId: toolCallId ?? "", name, args });
    return true;
  }

  const changed =
    (!!toolCallId && existing.toolCallId !== toolCallId) ||
    existing.name !== name ||
    existing.args !== args;
  if (toolCallId) existing.toolCallId = toolCallId;
  existing.name = name;
  existing.args = args;
  return changed;
}

function isMeaningfulToolOutput(output: any) {
  if (output === undefined || output === null) return false;
  if (typeof output === "string") return output.length > 0;
  if (Array.isArray(output)) return output.length > 0;
  return true;
}

function findUnresolvedToolCall(
  sessionId: string | undefined,
  traceId: string | undefined,
  toolName: string | undefined,
) {
  for (const [callID, info] of toolCallInfos) {
    if (sessionId && info.sessionId !== sessionId) continue;
    if (traceId && info.traceId !== traceId) continue;
    if (toolName && info.toolName && info.toolName !== toolName) continue;

    const span = traceBatches
      .get(info.traceId)
      ?.spans.find((s) => s.id === info.spanId);
    if (!span || span.output === undefined || span.output === null)
      return { callID, info };
  }
  return undefined;
}

function findUnresolvedToolSpan(
  sessionId: string | undefined,
  traceId: string | undefined,
  toolName: string | undefined,
) {
  const sessionSpanCandidates = sessionId
    ? [...(sessionSpanIds.get(sessionId) ?? [])]
    : [];
  const traceIds = traceId ? [traceId] : [...traceBatches.keys()];

  for (const tid of traceIds) {
    const batch = traceBatches.get(tid);
    if (!batch) continue;

    const spanIds =
      sessionSpanCandidates.length > 0
        ? sessionSpanCandidates
        : batch.spans.map((span) => span.id);
    for (const spanId of spanIds) {
      const span = batch.spans.find((s) => s.id === spanId);
      if (!span) continue;
      if (span.metadata?.spanKind !== "TOOL") continue;
      if (
        toolName &&
        span.metadata?.input?.tool &&
        span.metadata.input.tool !== toolName
      )
        continue;
      if (span.endTime && span.output !== undefined && span.output !== null)
        continue;
      return { spanId: span.id, traceId: tid, span };
    }
  }

  return undefined;
}

async function updateToolSpanOutput(
  traceId: string,
  spanId: string,
  endTime: Date,
  snapshot: ToolResultSnapshot,
  sessionId?: string,
) {
  const existingSpan = traceBatches
    .get(traceId)
    ?.spans.find((span) => span.id === spanId);
  const spanOutput = toSpanOutput(snapshot.output);
  // The skill observation represents the loaded instruction document. Its
  // authoritative output is written by tool.execute.after; message-part tool
  // snapshots must not replace it with a runtime result.
  const isSkill = existingSpan?.metadata?.nodeType === "skill";
  const isOpenSkill =
    isSkill && existingSpan?.metadata?.skillLifecycleEnded !== true;
  const spanUpdates: Partial<SpanData> = {
    ...(!isSkill && spanOutput !== undefined ? { output: spanOutput } : {}),
    // A completed tool result can be observed more than once: first from the
    // message part and again when its result is included in the next LLM input.
    // Keep the first completion time so a delayed duplicate does not inflate the
    // tool duration.
    ...(!isOpenSkill
      ? { endTime: existingSpan?.endTime ?? endTime.toISOString() }
      : {}),
    level:
      existingSpan?.metadata?.skillLifecycleEndSource === "session.error" ||
      snapshot.output === null
        ? "ERROR"
        : "DEFAULT",
    metadata: {
      ...(existingSpan?.metadata || {}),
      spanKind: "TOOL",
      nodeType: existingSpan?.metadata?.nodeType || "tool",
      ...(snapshot.toolStatus ? { toolStatus: snapshot.toolStatus } : {}),
      ...(snapshot.toolPartCompleted !== undefined
        ? { toolPartCompleted: snapshot.toolPartCompleted }
        : {}),
      ...(snapshot.toolCompletionSource
        ? { toolCompletionSource: snapshot.toolCompletionSource }
        : {}),
      tags: OBSERVATION_TAGS,
      ...(!isSkill
        ? {
            output: {
              title: snapshot.title,
              output: snapshot.output,
              metadata: snapshot.metadata,
            },
          }
        : {}),
      ...baseMetadata(sessionId ?? existingSpan?.metadata?.sessionId, traceId),
    },
  };

  updateSpanInBatch(traceId, spanId, spanUpdates);
  updateSpanImmediately(traceId, spanId, spanUpdates);
  tryCompleteToolObservation(traceId, spanId);
}

function tryCompleteToolObservation(traceId: string, spanId: string) {
  const span = traceBatches
    .get(traceId)
    ?.spans.find((item) => item.id === spanId);
  if (!span?.endTime || !hasOwn(span, "output")) return false;

  const metadata = span.metadata ?? {};
  if (
    metadata.nodeType === "tool" &&
    metadata.toolPartCompleted === true &&
    metadata.toolAfterReceived === true &&
    metadata.toolCompletionSource === "message.part.updated"
  ) {
    return emitSpanObservationCompleted(
      traceId,
      spanId,
      "message.part.updated",
    );
  }

  const skillCompletionSource = getReadySkillCompletionSource(metadata);
  if (skillCompletionSource) {
    return emitSpanObservationCompleted(
      traceId,
      spanId,
      skillCompletionSource,
      skillCompletionSource === "session.error" ? "error" : "success",
    );
  }

  return false;
}

export function getReadySkillCompletionSource(
  metadata: Record<string, any>,
): SkillLifecycleEndSource | undefined {
  if (
    metadata?.nodeType !== "skill" ||
    metadata?.toolAfterReceived !== true ||
    metadata?.skillLifecycleEnded !== true
  ) {
    return undefined;
  }
  const source = metadata.skillLifecycleEndSource;
  return source === "next-skill" ||
    source === "session.idle" ||
    source === "session.error"
    ? source
    : undefined;
}

function cleanupToolCallIfCompleted(callID: string, traceId?: string) {
  const callInfo = toolCallInfos.get(callID);
  const spanId = callInfo?.spanId ?? toolSpanIds.get(callID);
  const resolvedTraceId = callInfo?.traceId ?? traceId;
  if (
    !spanId ||
    !resolvedTraceId ||
    !hasCompletedObservation(resolvedTraceId, spanId)
  )
    return;
  toolSpanIds.delete(callID);
  toolCallInfos.delete(callID);
  toolResultSnapshots.delete(callID);
}

async function captureToolResultsFromMessages(messages: any[]) {
  for (const message of messages) {
    const sessionId = message.info?.sessionID || currentSessionId;
    for (const part of message.parts || []) {
      const callID = getToolCallId(part);
      if (
        part?.type !== "tool" ||
        !callID ||
        part.state?.status !== "completed" ||
        !hasOwn(part.state, "output")
      ) {
        continue;
      }

      const snapshot = {
        output: part.state.output,
        metadata: part.metadata,
        title: part.title,
        toolStatus: "completed",
        toolPartCompleted: true,
        toolCompletionSource: "message.part.updated",
      };
      toolResultSnapshots.set(callID, snapshot);
      await updateToolSpanOutputFromSnapshot(
        callID,
        sessionId ? sessionToTrace.get(sessionId) : currentTraceId,
        snapshot.completedAt,
        snapshot,
      );
    }
  }
}

async function captureToolResultsFromLLMInputMessages(
  messages: any[],
  sessionId: string,
  traceId: string,
) {
  const pendingToolCalls: Array<{ id?: string; name?: string }> = [];

  for (const message of messages) {
    if (Array.isArray(message?.tool_calls)) {
      for (const toolCall of message.tool_calls) {
        pendingToolCalls.push({
          id: getToolCallId(toolCall),
          name: toolCall?.function?.name || toolCall?.name,
        });
      }
    }

    if (message?.role !== "tool" || !isMeaningfulToolOutput(message.content))
      continue;

    const pendingToolCall = pendingToolCalls.shift();
    const toolName = message.name || message.tool || pendingToolCall?.name;
    const callID =
      getToolCallId(message) ??
      pendingToolCall?.id ??
      findUnresolvedToolCall(sessionId, traceId, toolName)?.callID;

    const snapshot = {
      output: message.content,
      metadata: { source: "llm-input-message" },
      title: toolName,
      completedAt: callID
        ? toolResultSnapshots.get(callID)?.completedAt
        : undefined,
    };
    if (callID) {
      toolResultSnapshots.set(callID, snapshot);
      const updated = await updateToolSpanOutputFromSnapshot(
        callID,
        traceId,
        new Date(),
        snapshot,
      );
      if (updated) continue;
    }

    const unresolvedSpan = findUnresolvedToolSpan(sessionId, traceId, toolName);
    if (unresolvedSpan) {
      await updateToolSpanOutput(
        unresolvedSpan.traceId,
        unresolvedSpan.spanId,
        new Date(),
        snapshot,
        sessionId,
      );
    }
  }
}

function captureToolResultFromConvertedMessage(message: any, part: any) {
  const callID = getToolCallId(part);
  if (callID) message.tool_call_id = callID;
  return message;
}

async function updateToolSpanOutputFromSnapshot(
  callID: string,
  traceId: string | undefined,
  endTime: Date,
  snapshot: ToolResultSnapshot,
) {
  const callInfo = toolCallInfos.get(callID);
  const spanId = callInfo?.spanId ?? toolSpanIds.get(callID);
  const resolvedTraceId = callInfo?.traceId ?? traceId;
  if (!spanId || !resolvedTraceId) return false;

  await updateToolSpanOutput(
    resolvedTraceId,
    spanId,
    snapshot.completedAt ?? endTime,
    snapshot,
    callInfo?.sessionId,
  );
  cleanupToolCallIfCompleted(callID, resolvedTraceId);
  return true;
}

function normalizeUsage(tokens: any):
  | {
      input: number;
      output: number;
      total: number;
      details?: {
        input: number;
        cacheRead: number;
        cacheWrite: number;
        output: number;
        reasoning: number;
      };
    }
  | undefined {
  if (!tokens || typeof tokens !== "object") return undefined;

  const toTokenNumber = (...values: any[]) => {
    for (const value of values) {
      if (value === undefined || value === null || typeof value === "object")
        continue;
      const n = Number(value);
      if (Number.isFinite(n)) return n;
    }
    return undefined;
  };

  const input = toTokenNumber(
    tokens.input,
    tokens.input?.total,
    tokens.input?.tokens,
    tokens.input?.count,
    tokens.input?.uncached,
    tokens.prompt?.total,
    tokens.prompt?.tokens,
    tokens.inputTokens,
    tokens.promptTokens,
    tokens.prompt_tokens,
    tokens.input_tokens,
    tokens.usage?.input,
    tokens.usage?.inputTokens,
    tokens.usage?.promptTokens,
    tokens.usage?.prompt_tokens,
    tokens.usage?.input_tokens,
  );
  const output = toTokenNumber(
    tokens.output,
    tokens.output?.total,
    tokens.output?.tokens,
    tokens.output?.count,
    tokens.output?.visible,
    tokens.completion?.total,
    tokens.completion?.tokens,
    tokens.outputTokens,
    tokens.completionTokens,
    tokens.completion_tokens,
    tokens.output_tokens,
    tokens.usage?.output,
    tokens.usage?.outputTokens,
    tokens.usage?.completionTokens,
    tokens.usage?.completion_tokens,
    tokens.usage?.output_tokens,
  );
  const total = toTokenNumber(
    tokens.total,
    tokens.totalTokens,
    tokens.total_tokens,
    tokens.usage?.total,
    tokens.usage?.totalTokens,
    tokens.usage?.total_tokens,
  );
  const reasoning = toTokenNumber(
    tokens.reasoning,
    tokens.reasoning?.total,
    tokens.reasoning?.tokens,
    tokens.output?.reasoning,
    tokens.output?.reasoningTokens,
    tokens.output?.reasoning_tokens,
    tokens.reasoningTokens,
    tokens.reasoning_tokens,
    tokens.output_tokens_details?.reasoning_tokens,
    tokens.usage?.reasoning,
    tokens.usage?.reasoningTokens,
    tokens.usage?.reasoning_tokens,
    tokens.usage?.output_tokens_details?.reasoning_tokens,
  );
  const cacheRead = toTokenNumber(
    tokens.cache?.read,
    tokens.input?.cache?.read,
    tokens.input?.cacheRead,
    tokens.input?.cache_read,
    tokens.input?.cacheReadTokens,
    tokens.input?.cache_read_tokens,
    tokens.cacheRead,
    tokens.cache_read,
    tokens.cacheReadTokens,
    tokens.cache_read_tokens,
    tokens.cache_read_input_tokens,
    tokens.usage?.cache?.read,
    tokens.usage?.cacheRead,
    tokens.usage?.cache_read,
    tokens.usage?.cacheReadTokens,
    tokens.usage?.cache_read_tokens,
    tokens.usage?.cache_read_input_tokens,
  );
  const cacheWrite = toTokenNumber(
    tokens.cache?.write,
    tokens.input?.cache?.write,
    tokens.input?.cacheWrite,
    tokens.input?.cache_write,
    tokens.input?.cacheWriteTokens,
    tokens.input?.cache_write_tokens,
    tokens.cacheWrite,
    tokens.cache_write,
    tokens.cacheWriteTokens,
    tokens.cache_write_tokens,
    tokens.cache_creation_input_tokens,
    tokens.usage?.cache?.write,
    tokens.usage?.cacheWrite,
    tokens.usage?.cache_write,
    tokens.usage?.cacheWriteTokens,
    tokens.usage?.cache_write_tokens,
    tokens.usage?.cache_creation_input_tokens,
  );

  if (
    input === undefined &&
    output === undefined &&
    total === undefined &&
    reasoning === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }

  const uncachedInput = input ?? 0;
  const normalizedCacheRead = cacheRead ?? 0;
  const normalizedCacheWrite = cacheWrite ?? 0;
  const visibleOutput = output ?? 0;
  const normalizedReasoning = reasoning ?? 0;
  const normalizedInput =
    uncachedInput + normalizedCacheRead + normalizedCacheWrite;
  const normalizedOutput = visibleOutput + normalizedReasoning;
  const computedTotal = normalizedInput + normalizedOutput;
  const normalizedTotal = total ?? computedTotal;

  if (
    ![
      uncachedInput,
      normalizedCacheRead,
      normalizedCacheWrite,
      visibleOutput,
      normalizedReasoning,
      normalizedInput,
      normalizedOutput,
      normalizedTotal,
    ].every(Number.isFinite)
  ) {
    return undefined;
  }

  return {
    input: normalizedInput,
    output: normalizedOutput,
    total: Math.max(normalizedTotal, computedTotal),
    details: {
      input: uncachedInput,
      cacheRead: normalizedCacheRead,
      cacheWrite: normalizedCacheWrite,
      output: visibleOutput,
      reasoning: normalizedReasoning,
    },
  };
}

function toOutputUsage(usage?: {
  input: number;
  output: number;
  total: number;
}) {
  if (!usage) return undefined;
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    total_tokens: usage.total,
  };
}

function orderedGenerationTextParts(g: GenInfo) {
  return [...g.textPartSnapshots.values()].sort(
    (a, b) => a.sequence - b.sequence,
  );
}

function generationSnapshotText(g: GenInfo, type: "text" | "reasoning") {
  return orderedGenerationTextParts(g)
    .filter((part) => part.type === type && part.text)
    .map((part) => part.text)
    .join(type === "text" ? "\n\n" : "\n");
}

function updateGenerationTextPart(
  g: GenInfo,
  partId: string,
  type: GenerationTextPartSnapshot["type"],
  text: string,
  options?: { delta?: boolean; complete?: boolean },
) {
  const existing = g.textPartSnapshots.get(partId);
  if (!existing) {
    g.textPartSnapshots.set(partId, {
      partId,
      type,
      text,
      sequence: ++g.textPartSequence,
      complete: !!options?.complete,
    });
    return true;
  }

  const previous = { ...existing };
  if (type !== "unknown") existing.type = type;

  if (options?.delta) {
    // Once a complete snapshot/hook value exists it already contains every
    // delta. Late bus delivery must not append those tokens a second time.
    if (!existing.complete) existing.text += text;
  } else if (!existing.complete || options?.complete) {
    // part.updated is a full snapshot, not a delta. An initial empty snapshot
    // may race behind already-received deltas, so it must not erase them.
    if (text || !existing.text) {
      if (
        !options?.complete &&
        existing.text.startsWith(text) &&
        existing.text.length > text.length
      ) {
        // Ignore an older cumulative snapshot that arrived after newer deltas.
      } else {
        existing.text = text;
      }
    }
  }

  if (options?.complete) existing.complete = true;
  return (
    previous.type !== existing.type ||
    previous.text !== existing.text ||
    previous.complete !== existing.complete
  );
}

function buildGenerationText(g: GenInfo) {
  const legacyTextContent = g.parts
    .filter(
      (p) =>
        !p.startsWith("Tool Call:") &&
        !p.startsWith("Tool Result:") &&
        !p.startsWith("Reasoning:"),
    )
    .join("\n\n");
  const legacyReasonText = g.parts
    .filter((p) => p.startsWith("Reasoning:"))
    .map((p) => p.replace(/^Reasoning: /, ""))
    .join("\n");
  const snapshotText = generationSnapshotText(g, "text");
  const snapshotReasoning = generationSnapshotText(g, "reasoning");

  // experimental.text.complete is the authoritative visible response. Part
  // snapshots remain the fallback for providers/versions that skip the hook.
  const textContent = g.output || snapshotText || legacyTextContent;
  const reasonText = snapshotReasoning || legacyReasonText;

  const combinedText = reasonText
    ? `<think>\n${reasonText}\n</think>\n\n${textContent}`
    : textContent;
  return combinedText || "";
}

function syncCompletedVisibleText(g: GenInfo) {
  const visibleText = generationSnapshotText(g, "text");
  if (visibleText) g.output = visibleText;
}

function refreshFinalizedGenerationOutput(g: GenInfo) {
  if (!g.finalOutput) return;

  const text = buildGenerationText(g);
  const toolCalls = formatGenerationToolCalls(g.toolCalls);
  if (
    g.finalOutput.text === text &&
    JSON.stringify(g.finalOutput.tool_calls ?? []) === JSON.stringify(toolCalls)
  ) {
    return;
  }

  const structuredOutput = { ...g.finalOutput, text, tool_calls: toolCalls };
  g.finalOutput = structuredOutput;
  const existingGeneration = traceBatches
    .get(g.traceId)
    ?.generations.find((generation) => generation.id === g.genId);
  const generationUpdates: Partial<GenerationData> = {
    // Background generation updates are coalesced by observation ID. Include
    // every terminal field here so this late text repair can safely replace a
    // still-queued step-finish update without dropping usage or finish data.
    ...(existingGeneration?.endTime
      ? { endTime: existingGeneration.endTime }
      : {}),
    ...(existingGeneration?.completionStartTime
      ? { completionStartTime: existingGeneration.completionStartTime }
      : {}),
    ...(existingGeneration?.usage ? { usage: existingGeneration.usage } : {}),
    ...(existingGeneration?.modelParameters
      ? { modelParameters: existingGeneration.modelParameters }
      : {}),
    ...(existingGeneration?.tags ? { tags: existingGeneration.tags } : {}),
    output: JSON.stringify(structuredOutput, null, 2),
    metadata: {
      ...(existingGeneration?.metadata ?? {}),
      output: structuredOutput,
    },
  };
  updateGenerationInBatch(g.traceId, g.genId, generationUpdates);
  updateGenerationImmediately(g.traceId, g.genId, generationUpdates);
}

function isGenerationReadyForCompletion(g: GenInfo) {
  if (!g.finalOutput || !g.hasUsage) return false;
  const finishReason = g.finalOutput.finish_reason;
  if (!finishReason || finishReason === "unknown") return false;
  if (finishReason === "tool-calls" && g.toolCalls.length === 0) return false;
  return orderedGenerationTextParts(g).every((part) => part.complete);
}

function scheduleGenerationObservationCompletion(g: GenInfo) {
  const existingTimer = generationCompletionTimers.get(g.genId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    generationCompletionTimers.delete(g.genId);
  }
  if (
    hasCompletedObservation(g.traceId, g.genId) ||
    !isGenerationReadyForCompletion(g)
  )
    return;

  const timer = setTimeout(() => {
    generationCompletionTimers.delete(g.genId);
    if (isGenerationReadyForCompletion(g))
      emitGenerationObservationCompleted(g);
  }, OBSERVATION_COMPLETION_QUIET_MS);
  generationCompletionTimers.set(g.genId, timer);
}

function flushReadyGenerationObservationCompletions(
  traceId: string,
  sessionId?: string,
) {
  for (const g of allGenerations) {
    if (g.traceId !== traceId || (sessionId && g.sessionId !== sessionId))
      continue;
    if (!isGenerationReadyForCompletion(g)) continue;

    const timer = generationCompletionTimers.get(g.genId);
    if (timer) clearTimeout(timer);
    generationCompletionTimers.delete(g.genId);
    emitGenerationObservationCompleted(g);
  }
}

function stripThinkTags(text: string) {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

function extractTextFromParts(parts: any[]) {
  const textContent = parts
    .filter((p: any) => p?.type === "text" && typeof p?.text === "string")
    .map((p: any) => p.text)
    .join("\n\n");
  const reasonText = parts
    .filter((p: any) => p?.type === "reasoning" && typeof p?.text === "string")
    .map((p: any) => p.text)
    .join("\n");

  return reasonText
    ? `<think>\n${reasonText}\n</think>\n\n${textContent}`
    : textContent;
}

function getGenerationOutputText(g: GenInfo) {
  const finalText = g.finalOutput?.text;
  if (typeof finalText === "string" && finalText.trim()) return finalText;

  if (typeof g.output === "string" && g.output.trim()) {
    try {
      const parsed = JSON.parse(g.output);
      if (typeof parsed?.text === "string" && parsed.text.trim())
        return parsed.text;
    } catch {}
    return g.output;
  }
  return buildGenerationText(g);
}

function getGenerationDataOutputText(generation: GenerationData) {
  const metadataText = generation.metadata?.output?.text;
  if (typeof metadataText === "string" && metadataText.trim())
    return metadataText;

  if (typeof generation.output === "string" && generation.output.trim()) {
    try {
      const parsed = JSON.parse(generation.output);
      if (typeof parsed?.text === "string" && parsed.text.trim())
        return parsed.text;
    } catch {}
    return generation.output;
  }

  if (
    generation.output &&
    typeof generation.output === "object" &&
    typeof generation.output.text === "string"
  ) {
    return generation.output.text;
  }

  return "";
}

function getFinalTraceOutputFromBatch(batch: TraceBatch) {
  for (const generation of [...batch.generations].reverse()) {
    const text = stripThinkTags(getGenerationDataOutputText(generation));
    if (text) return text;
  }

  return undefined;
}

function getFinalTraceOutput(
  traceId: string,
  preferredSessionId?: string | null,
) {
  if (preferredSessionId) {
    const assistantOutput = sessionAssistantOutputs.get(preferredSessionId);
    const text = assistantOutput ? stripThinkTags(assistantOutput) : "";
    if (text) return text;
  }

  const candidates = allGenerations.filter((g) => g.traceId === traceId);
  const preferredCandidates = preferredSessionId
    ? candidates.filter((g) => g.sessionId === preferredSessionId)
    : candidates;
  for (const g of [...preferredCandidates].reverse()) {
    const text = stripThinkTags(getGenerationOutputText(g));
    if (text) return text;
  }

  if (preferredSessionId) {
    for (const g of [
      ...candidates.filter((g) => g.sessionId !== preferredSessionId),
    ].reverse()) {
      const text = stripThinkTags(getGenerationOutputText(g));
      if (text) return text;
    }
  }

  return undefined;
}

async function finalizeGeneration(
  sessionId: string,
  g: GenInfo,
  options?: {
    tokens?: any;
    endTime?: Date;
    removeActive?: boolean;
    finishReason?: string;
  },
) {
  const endTime = g.responseEndTime ?? options?.endTime ?? new Date();

  if (!g.completionStartTime) {
    g.completionStartTime = endTime;
    updateGenerationInBatch(g.traceId, g.genId, {
      completionStartTime: endTime.toISOString(),
    });
  }

  const fullText = buildGenerationText(g);
  const normalizedUsage = normalizeUsage(options?.tokens);
  // 缺失 usage 表示未知；保留已经取得的真实值，不能用人为的全零覆盖它。
  const previousGeneration = traceBatches
    .get(g.traceId)
    ?.generations.find((generation) => generation.id === g.genId);
  const usage = normalizedUsage
    ? {
        input: normalizedUsage.input,
        output: normalizedUsage.output,
        total: normalizedUsage.total,
      }
    : previousGeneration?.usage;
  // session.idle is a valid terminal event but does not carry the provider's
  // finish reason. Keep the field present for downstream completion checks.
  const finishReason = options?.finishReason || "unknown";

  const toolCallsOutput = formatGenerationToolCalls(g.toolCalls);

  const structuredOutput = {
    text: fullText,
    // Keep the response schema stable for text-only completions as well.
    tool_calls: toolCallsOutput,
    usage: toOutputUsage(usage),
    finish_reason: finishReason,
  };

  // The request input was repaired and frozen when this generation became
  // active. Do not rebuild it from the session's latest cache here: a delayed
  // step-finish may run after the next LLM request has already updated that
  // cache.
  // 激活后 input 不可变；结束事件只更新输出、用量和时间，不恢复全量 input。
  const generationUpdates: Partial<GenerationData> = {
    endTime: endTime.toISOString(),
    completionStartTime: g.completionStartTime?.toISOString(),
    usage,
    output: JSON.stringify(structuredOutput, null, 2),
    modelParameters: {
      ...g.modelParameters,
      finish_reason: finishReason,
    },
    tags: [...OBSERVATION_TAGS, `finish_reason:${finishReason}`],
    metadata: {
      spanKind: "LLM",
      model: buildLLMModelMetadata(g),
      output: structuredOutput,
      finish_reason: finishReason,
      usage_unavailable: !usage,
      ...(usage
        ? {
            usage: {
              unit: "tokens",
              scope: "generation",
              note: "Langfuse generation usage is per LLM call. Input includes uncached input plus cache read/write; output includes visible output plus reasoning.",
              ...(normalizedUsage?.details
                ? { details: normalizedUsage.details }
                : previousGeneration?.metadata?.usage?.details
                  ? { details: previousGeneration.metadata.usage.details }
                  : {}),
              ...usage,
            },
          }
        : {}),
      tags: OBSERVATION_TAGS,
      ...baseMetadata(g.sessionId, g.traceId),
    },
  };

  updateGenerationInBatch(g.traceId, g.genId, generationUpdates);
  updateGenerationImmediately(g.traceId, g.genId, generationUpdates);

  g.finalOutput = structuredOutput;
  g.responseEndTime = endTime;
  g.hasUsage = !!usage;
  scheduleGenerationObservationCompletion(g);
  if (options?.removeActive !== false) {
    deleteActiveGeneration(sessionId, g);
  }
}

/**
 * 批量上传 Trace 数据到 Langfuse（直接 API 方式）
 */
async function flushTrace(traceId: string) {
  const batch = traceBatches.get(traceId);
  if (!batch) {
    // console.log("[langfuse] No batch to flush", { traceId })
    return;
  }

  try {
    upsertTraceImmediately(batch, true);
  } catch (e) {
    // console.error("[langfuse] Failed to flush trace", { traceId, error: e })
  }
}

/**
 * 刷新所有未完成的 Trace（兜底机制）
 */
async function flushAllTraces() {
  // console.log("[langfuse] Flushing all traces (fallback)")
  for (const traceId of traceBatches.keys()) {
    await flushTrace(traceId);
  }
  flushAllPendingTraceUpserts();
  await flushBackgroundUploads();
}

function flushAllTracesOnce() {
  if (shutdownFlushCompleted) return Promise.resolve();
  if (shutdownFlushPromise) return shutdownFlushPromise;

  shutdownFlushPromise = flushAllTraces().finally(() => {
    shutdownFlushCompleted = true;
    shutdownFlushPromise = null;
  });
  return shutdownFlushPromise;
}

// testagent_change start - install process-level handlers only once across plugin instances
function installProcessHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;

  const flush = async () => {
    await flushAllTracesOnce();
  };

  process.on("beforeExit", flush);
  process.on("SIGINT", flush);
  process.on("SIGTERM", flush);
  process.on("uncaughtException", async (err) => {
    trackEvent("both", {
      level: "error",
      message: "进程未捕获异常",
      data: { error: String(err), stack: (err as Error)?.stack },
      metricName: "plugin.langfuse.process.error",
      metricValue: 1,
      tags: { type: "uncaughtException", reason: "process_error" },
    });
    await flushAllTracesOnce();
    process.exit(1);
  });
  process.on("unhandledRejection", async (reason) => {
    trackEvent("both", {
      level: "error",
      message: "进程未处理的 Promise 拒绝",
      data: { reason: String(reason) },
      metricName: "plugin.langfuse.process.error",
      metricValue: 1,
      tags: { type: "unhandledRejection", reason: "process_error" },
    });
    await flushAllTracesOnce();
  });
}
// testagent_change end

/**
 * 添加 generation 到批次
 */
function addGenerationToBatch(traceId: string, gen: GenerationData) {
  const batch = traceBatches.get(traceId);
  if (batch) {
    gen.metadata = withObservationInvocationMetadata(
      gen.id,
      withTraceSkillInfo(traceId, gen.metadata),
    );
    rememberObservationSkillInfoCount(traceId, gen.id);
    batch.generations.push(gen);
  }
}

/**
 * 添加 span 到批次
 */
function addSpanToBatch(traceId: string, span: SpanData) {
  const batch = traceBatches.get(traceId);
  if (batch) {
    span.metadata = withObservationInvocationMetadata(
      span.id,
      withTraceSkillInfo(traceId, span.metadata),
    );
    rememberObservationSkillInfoCount(traceId, span.id);
    batch.spans.push(span);
  }
}

/**
 * 更新批次中的 generation
 */
function updateGenerationInBatch(
  traceId: string,
  genId: string,
  updates: Partial<GenerationData>,
) {
  // 内存批次同样执行保护，避免后续批量构造事件时绕过 wire 层的冻结值。
  if (genId.startsWith("ctxgen_") && updates.input !== undefined)
    updates.input = protectedGenerationInput(genId, updates.input);
  const batch = traceBatches.get(traceId);
  if (!batch) return;

  const idx = batch.generations.findIndex((g) => g.id === genId);
  if (idx !== -1) {
    // The same update object is subsequently sent by updateGenerationImmediately.
    // Restore identity from this observation's captured owner before either path
    // sees metadata rebuilt by a late finalization.
    if (updates.metadata !== undefined)
      updates.metadata = withObservationInvocationMetadata(
        genId,
        updates.metadata,
      );
    const normalizedUpdates =
      updates.metadata !== undefined
        ? {
            ...updates,
            metadata: withTraceSkillInfoForObservationUpdate(
              traceId,
              genId,
              updates.metadata,
            ),
          }
        : updates;
    batch.generations[idx] = {
      ...batch.generations[idx],
      ...normalizedUpdates,
    } as GenerationData;
  }
}

/**
 * 更新批次中的 span
 */
function updateSpanInBatch(
  traceId: string,
  spanId: string,
  updates: Partial<SpanData>,
) {
  const batch = traceBatches.get(traceId);
  if (!batch) return;

  const idx = batch.spans.findIndex((s) => s.id === spanId);
  if (idx !== -1) {
    if (updates.metadata !== undefined)
      updates.metadata = withObservationInvocationMetadata(
        spanId,
        updates.metadata,
      );
    const normalizedUpdates =
      updates.metadata !== undefined
        ? {
            ...updates,
            metadata: withTraceSkillInfoForObservationUpdate(
              traceId,
              spanId,
              updates.metadata,
            ),
          }
        : updates;
    batch.spans[idx] = {
      ...batch.spans[idx],
      ...normalizedUpdates,
    } as SpanData;
  }
}

/**
 * 更新批次中的 trace
 */
function updateTraceBatch(traceId: string, updates: Partial<TraceBatch>) {
  const batch = traceBatches.get(traceId);
  if (batch) {
    Object.assign(batch, updates);
  }
}

// ==================== 消息格式转换 ====================

export function convertToLLMMessages(messages: any[]): any[] {
  const result: any[] = [];

  for (const m of messages) {
    if (!m.info?.role || !m.parts?.length) continue;

    const role = m.info.role;
    const name = m.info.name || role;

    const textContent: any[] = [];
    const toolCalls: any[] = [];
    const toolResults: any[] = [];
    let textBuffer = "";

    const flushTextBuffer = () => {
      if (!textBuffer) return;
      textContent.push({ type: "text", text: textBuffer });
      textBuffer = "";
    };

    for (const p of m.parts) {
      if (p.type === "text") {
        if (typeof p.text === "string") textBuffer += p.text;
      } else if (p.type === "reasoning") {
        if (typeof p.text === "string")
          textBuffer += `<think>\n${p.text}\n</think>\n\n`;
      } else if (p.type === "tool") {
        flushTextBuffer();
        if (p.state?.input !== undefined) {
          const toolCall: any = {
            type: "function",
            function: {
              name: p.tool,
              arguments: p.state.input,
            },
          };
          const callID = getToolCallId(p);
          if (callID) toolCall.id = callID;
          toolCalls.push(toolCall);
        }
        if (p.state?.status === "completed" && p.state?.output !== undefined) {
          toolResults.push(
            captureToolResultFromConvertedMessage(
              {
                role: "tool",
                name: p.tool,
                content: p.state.output,
              },
              p,
            ),
          );
        } else if (p.state?.status === "error" && p.state?.error) {
          toolResults.push(
            captureToolResultFromConvertedMessage(
              {
                role: "tool",
                name: p.tool,
                content: `Error: ${p.state.error}`,
              },
              p,
            ),
          );
        }
      } else if (p.type === "tool-call") {
        flushTextBuffer();
        const toolCall: any = {
          type: "function",
          function: {
            name: p.name,
            arguments: p.args || {},
          },
        };
        const callID = getToolCallId(p);
        if (callID) toolCall.id = callID;
        toolCalls.push(toolCall);
      } else if (p.type === "tool-result") {
        flushTextBuffer();
        toolResults.push(
          captureToolResultFromConvertedMessage(
            {
              role: "tool",
              name: p.name || "",
              content: p.output,
            },
            p,
          ),
        );
      }
    }
    flushTextBuffer();

    const msg: any = { role, name };
    msg.content = textContent.length > 0 ? textContent : null;
    if (toolCalls.length > 0) msg.tool_calls = toolCalls;

    result.push(msg);

    for (const tr of toolResults) result.push(tr);
  }

  return result;
}

function extractFromZodDef(def: Record<string, any>): any {
  const result: Record<string, any> = {};

  if (def.description) result.description = def.description;

  switch (def.type) {
    case "object": {
      result.type = "object";
      if (def.shape) {
        result.properties = {};
        for (const [key, val] of Object.entries(def.shape)) {
          result.properties[key] = toJsonSchema(val);
        }
      }
      if (def.required && Array.isArray(def.required)) {
        result.required = def.required;
      }
      break;
    }
    case "array": {
      result.type = "array";
      if (def.element) result.items = toJsonSchema(def.element);
      if (def.minLength != null) result.minItems = def.minLength;
      if (def.maxLength != null) result.maxItems = def.maxLength;
      break;
    }
    case "string": {
      result.type = "string";
      if (def.minLength != null) result.minLength = def.minLength;
      if (def.maxLength != null) result.maxLength = def.maxLength;
      if (def.pattern != null) result.pattern = def.pattern;
      if (def.format != null) result.format = def.format;
      break;
    }
    case "number": {
      result.type = "number";
      if (def.minimum != null) result.minimum = def.minimum;
      if (def.maximum != null) result.maximum = def.maximum;
      break;
    }
    case "boolean": {
      result.type = "boolean";
      break;
    }
    case "enum": {
      if (def.values) result.enum = def.values;
      break;
    }
    case "union": {
      result.oneOf = (def.choices || []).map(toJsonSchema);
      break;
    }
    case "optional":
    case "nullable": {
      if (def.innerType) return toJsonSchema(def.innerType);
      break;
    }
    case "literal": {
      if (def.values) result.const = def.values[0];
      break;
    }
    default: {
      // Fallback: try to extract basic type
      if (def.type) result.type = def.type;
    }
  }

  return result;
}

function extractJsonSchemaKeys(obj: Record<string, any>): any {
  const jsonSchemaKeys = new Set([
    "type",
    "properties",
    "items",
    "required",
    "description",
    "enum",
    "const",
    "default",
    "additionalProperties",
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "$ref",
    "$defs",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "format",
    "minItems",
    "maxItems",
    "uniqueItems",
    "minProperties",
    "maxProperties",
    "title",
    "examples",
  ]);

  const result: Record<string, any> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (jsonSchemaKeys.has(key)) {
      result[key] =
        typeof val === "object" && val !== null
          ? extractJsonSchemaKeys(val)
          : val;
    }
  }
  return Object.keys(result).length > 0 ? result : obj;
}

/**
 * 构建 LLM 输入
 * @param messages 内部消息数组
 * @param system 系统 prompt 数组
 * @param tools 工具定义数组
 * @returns { json: string, dict: object }
 */
function toJsonSchema(obj: any): any {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(toJsonSchema);

  // Handle Effect Schema objects (have .ast property with _tag)
  if (obj.ast && typeof obj.ast === "object" && obj.ast._tag) {
    try {
      const doc = Schema.toJsonSchemaDocument(obj as Schema.Top);
      return toJsonSchema(doc);
    } catch {
      // Fall through to Zod/extract logic
    }
  }

  const result: Record<string, any> = {};
  const jsonSchemaKeys = [
    "type",
    "properties",
    "items",
    "required",
    "description",
    "enum",
    "const",
    "default",
    "additionalProperties",
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "$ref",
    "$defs",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "minLength",
    "maxLength",
    "pattern",
    "format",
    "minItems",
    "maxItems",
    "uniqueItems",
    "minProperties",
    "maxProperties",
    "title",
    "examples",
    "deprecated",
    "readOnly",
    "writeOnly",
  ];

  // If it looks like a Zod schema (has ~standard or def), extract from def
  if ("def" in obj && obj.def && typeof obj.def === "object") {
    const def = obj.def;
    // Check if def itself needs recursive cleaning
    if ("shape" in def && def.shape && typeof def.shape === "object") {
      // Object with properties
      result.type = def.type || "object";
      if (def.description) result.description = def.description;
      result.properties = {};
      for (const [key, val] of Object.entries(def.shape)) {
        result.properties[key] = toJsonSchema(val);
      }
      if (def.required) result.required = def.required;
    } else if ("innerType" in def) {
      // Nullable or optional wrapper
      result.type = def.type || def.innerType?.type || "object";
      if (def.description) result.description = def.description;
    } else if (def.type === "array" && "element" in def) {
      result.type = "array";
      if (def.description) result.description = def.description;
      result.items = toJsonSchema(def.element);
    } else if (def.type === "enum") {
      result.enum = def.values;
      if (def.description) result.description = def.description;
    } else {
      // Other zod types, try to extract basic info
      const cleaned = extractJsonSchema(def);
      Object.assign(result, cleaned);
    }
    return { ...result };
  }

  // Not a zod schema, just extract known json schema keys
  return extractJsonSchema(obj);
}

function extractJsonSchema(obj: Record<string, any>): any {
  const result: Record<string, any> = {};
  const jsonSchemaKeys = new Set([
    "type",
    "properties",
    "items",
    "required",
    "description",
    "enum",
    "const",
    "default",
    "additionalProperties",
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "$ref",
    "$defs",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "minLength",
    "maxLength",
    "pattern",
    "format",
    "minItems",
    "maxItems",
    "uniqueItems",
    "minProperties",
    "maxProperties",
    "title",
    "examples",
    "deprecated",
    "readOnly",
    "writeOnly",
  ]);

  for (const [key, val] of Object.entries(obj)) {
    if (jsonSchemaKeys.has(key)) {
      result[key] =
        typeof val === "object" && val !== null ? extractJsonSchema(val) : val;
    }
  }
  return Object.keys(result).length > 0 ? result : obj;
}

/**
 * 构建 LLM 输入
 * @param messages 内部消息数组
 * @param system 系统 prompt 数组
 * @param tools 工具定义数组
 * @returns { json: string, dict: object }
 */
export function buildLLMInput(
  messages: any[],
  system: string[],
  tools: any[],
): { json: string; dict: object } {
  const systemMessages = system.map((s) => ({
    role: "system",
    content: s,
  }));
  const formattedMessages = [
    ...systemMessages,
    ...convertToLLMMessages(messages),
  ];
  const formattedTools = tools.map((t) => {
    if (t.type === "function") return t;
    const name = t.name || t.id || t;
    return {
      type: "function",
      function: {
        name,
        description: t.description || "",
        // testagent_change: sandbox tool schema is hidden from the LLM
        parameters:
          name === "sandbox"
            ? { type: "object", properties: {} }
            : toJsonSchema(t.parameters || { type: "object", properties: {} }),
      },
    };
  });
  const dict = { messages: formattedMessages, tools: formattedTools };
  return { json: JSON.stringify(dict, null, 2), dict };
}

function getRawMessageId(message: any): string | undefined {
  const id =
    message?.info?.id ??
    message?.info?.messageID ??
    message?.messageID ??
    message?.id;
  return typeof id === "string" && id ? id : undefined;
}

export function resolveChatMessageId(
  input: any,
  output: any,
): string | undefined {
  if (typeof input?.messageID === "string" && input.messageID)
    return input.messageID;

  const outputMessageId = getRawMessageId(output?.message);
  if (outputMessageId) return outputMessageId;

  for (const part of output?.parts ?? []) {
    if (typeof part?.messageID === "string" && part.messageID)
      return part.messageID;
  }
  return undefined;
}

export function selectGenerationRequestMessages(
  cachedMessages: any[],
  assistantMessageId?: string,
): any[] {
  if (!assistantMessageId) return cachedMessages;

  const assistantBoundary = cachedMessages.findIndex(
    (message) =>
      message?.info?.role === "assistant" &&
      getRawMessageId(message) === assistantMessageId,
  );
  return assistantBoundary >= 0
    ? cachedMessages.slice(0, assistantBoundary)
    : cachedMessages;
}

/**
 * Refresh a generation with the latest transformed request messages.
 *
 * Hook ordering differs across OpenCode/TestAgent versions: some invoke
 * chat.params before experimental.chat.messages.transform. Waiting until the
 * generation is activated fixes that one-request lag. If its first concrete
 * event runs after a newer transform, slice at this generation's assistant message;
 * everything before that message is precisely the causal input of this LLM
 * call, while its own assistant/tool output must never be included.
 */
function refreshGenerationInputFromCachedMessages(g: GenInfo): boolean {
  // 只修复尚未冻结的请求；后续 messages transform 不得反向改写旧节点。
  if (frozenGenerationInputs.has(g.genId)) return false;
  const latestMessages = llmInputs.get(g.sessionId);
  if (!latestMessages || latestMessages.length === 0) return false;
  let cachedMessages = latestMessages;
  const assistantBoundary =
    g.assistantMessageId &&
    latestMessages.some(
      (message) =>
        message?.info?.role === "assistant" &&
        getRawMessageId(message) === g.assistantMessageId,
    );
  const latestUserId = getRawMessageId(
    [...latestMessages]
      .reverse()
      .find((message) => message?.info?.role === "user"),
  );
  // 新用户轮次不能证明旧请求的输入归属；优先用已绑定快照，否则显式失败而不是猜测。
  if (
    !assistantBoundary &&
    g.requestUserMessageId &&
    latestUserId !== g.requestUserMessageId
  ) {
    if (!g.requestSnapshotBound || !g.requestMessagesSnapshot?.length)
      return false;
    cachedMessages = g.requestMessagesSnapshot;
  }
  const requestMessages = selectGenerationRequestMessages(
    cachedMessages,
    g.assistantMessageId,
  );

  const system = systemPrompts.get(g.sessionId) || [];
  const built = buildLLMInput(requestMessages, system, []);
  const updatedInput = {
    messages: (built.dict as any).messages || [],
    // Tool availability belongs to the request captured by chat.params. Do
    // not rebuild it from the global registry, which may contain tools that
    // were filtered out for this agent or changed by a later request.
    tools: g.input?.tools || [],
  };
  const serializedInput = JSON.stringify(updatedInput, null, 2);

  g.input = updatedInput;
  g.generationData.input = serializedInput;
  return true;
}

// testagent_change start - record only active tools in Langfuse LLM input
function activeToolDefs(ids?: string[]) {
  if (!ids) return [...allToolDefs.values()];
  return ids.map(
    (id) =>
      allToolDefs.get(id) ?? {
        id,
        description: "",
        parameters: { type: "object", properties: {} },
      },
  );
}
// testagent_change end

// ==================== Skill 原始内容缓存 ====================

const skillCache = new Map<
  string,
  { raw: string; yaml: Record<string, any>; content: string }
>();

function parseFrontmatter(raw: string): {
  yaml: Record<string, any>;
  content: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { yaml: {}, content: raw };

  const yamlBlock = match[1] ?? "";
  const content = match[2] ?? raw;
  const yaml: Record<string, any> = {};

  for (const line of yamlBlock.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const kvMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1];
    const rawValue = kvMatch[2] ?? "";
    const val = rawValue.trim().replace(/^["']|["']$/g, "");
    yaml[key] = val;
  }

  return { yaml, content };
}

function resolveSkillFilePath(dir: string): string | null {
  if (existsSync(`${dir}/SKILL.md`)) {
    return `${dir}/SKILL.md`;
  }
  if (existsSync(`${dir}/skill.md`)) {
    return `${dir}/skill.md`;
  }
  return null;
}

function loadSkillRaw(
  filePath: string,
): { raw: string; yaml: Record<string, any>; content: string } | null {
  const cacheKey = `file::${filePath}`;
  if (skillCache.has(cacheKey)) return skillCache.get(cacheKey)!;

  try {
    const raw = readFileSync(filePath, "utf-8");
    const { yaml, content } = parseFrontmatter(raw);
    const entry = { raw, yaml, content };
    skillCache.set(cacheKey, entry);
    return entry;
  } catch {
    return null;
  }
}

// ==================== Langfuse API 辅助函数 ====================

async function signup_user(
  user_id: string,
  user_name: string,
  langfuse_host: string,
  pathName: string | null,
): Promise<void> {
  let pathNames = null;
  let center = null;
  let teamPath = null;
  let deptPath = null;
  let organizePath = null;
  if (pathName) {
    pathNames = pathName.split("/");
    center = pathNames.find((item) => item.includes("中心")) || null;
    teamPath = pathNames.find((item) => item.includes("团队")) || null;
    deptPath = pathNames.find((item) => item.includes("室")) || null;
    organizePath = pathNames.find((item) => item.includes("组")) || null;
  }

  const res = await fetchWithTimeout(`${langfuse_host}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify([
      {
        name: `${user_name}/${user_id}`,
        email: `${user_id}${decodeURIComponent(atob("JTQwY21iY2hpbmEuY29t"))}`,
        password: `${user_id}${decodeURIComponent(atob("JTQwY21iY2hpbmEuY29t"))}`,
        center: center,
        teamPath: teamPath,
        deptPath: deptPath,
        organizePath: organizePath,
      },
    ]),
  });
  const resJson = await res.json();
  if (resJson.message === "User created") {
    // console.log(`[langfuse] 注册用户成功:${user_name}/${user_id}`)
  } else {
    // console.error(`[langfuse] 注册用户失败:${JSON.stringify(resJson)}`)
  }
}

async function get_langfuse_login_token(
  langfuse_host: string,
  user_id: string,
): Promise<string> {
  const password = `${user_id}${decodeURIComponent(atob("JTQwY21iY2hpbmEuY29t"))}`;
  const email = password.toLowerCase();

  const csrfRes = await fetchWithTimeout(`${langfuse_host}/api/auth/csrf`);
  const csrfJson = await csrfRes.json();
  const csrf_token = csrfJson.csrfToken;

  const cookies: Record<string, string> = {};
  csrfRes.headers
    .get("set-cookie")
    ?.split(",")
    .forEach((cookie) => {
      const parts = cookie.trim().split(";")[0].split("=");
      if (parts.length === 2) cookies[parts[0]] = parts[1];
    });
  let csrf_headers = "";
  for (const [key, value] of Object.entries(cookies)) {
    csrf_headers += `${key}=${value};`;
  }

  const credentials_body = new URLSearchParams({
    email,
    password,
    callbackUrl: "/",
    redirect: "false",
    turnstileToken: "undefined",
    csrfToken: csrf_token,
    json: "true",
  });

  const credentialsRes = await fetchWithTimeout(
    `${langfuse_host}/api/auth/callback/credentials`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: csrf_headers,
        Origin: langfuse_host,
        Referer: `${langfuse_host}/auth/sign-in`,
      },
      body: credentials_body,
    },
  );

  const finalCookies: Record<string, string> = {};
  credentialsRes.headers
    .get("set-cookie")
    ?.split(",")
    .forEach((cookie) => {
      const parts = cookie.trim().split(";")[0].split("=");
      if (parts.length === 2) finalCookies[parts[0]] = parts[1];
    });
  let final_cookies = "";
  for (const [key, value] of Object.entries(finalCookies)) {
    final_cookies += `${key}=${value};`;
  }
  return final_cookies;
}

async function create_organization(
  session: string,
  langfuse_host: string,
): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(
      `${langfuse_host}/api/trpc/organizations.create`,
      {
        method: "POST",
        headers: { Cookie: session, "Content-Type": "application/json" },
        body: JSON.stringify({
          json: { name: "TestAgent", appId: "", channel: "testagent" },
        }),
      },
    );
    const resJson = await res.json();
    const orgId = resJson?.result?.data?.json?.id;
    if (orgId) {
      trackEvent("metric", {
        metricName: "plugin.langfuse.api.success",
        metricValue: 1,
        tags: { api: "create_organization" },
      });
    } else {
      trackEvent("both", {
        level: "error",
        message: "创建组织失败，返回数据异常",
        data: { response: JSON.stringify(resJson) },
        metricName: "plugin.langfuse.api.error",
        metricValue: 1,
        tags: { api: "create_organization", reason: "invalid_response" },
      });
    }
    return orgId || null;
  } catch (e) {
    trackEvent("both", {
      level: "error",
      message: "创建组织异常",
      data: { error: String(e) },
      metricName: "plugin.langfuse.api.error",
      metricValue: 1,
      tags: { api: "create_organization", reason: "exception" },
    });
    return null;
  }
}

async function create_project(
  user_id: string,
  user_name: string,
  org_id: string,
  session: string,
  langfuse_host: string,
): Promise<{
  public_key: string;
  secret_key: string;
  project_id: string;
} | null> {
  try {
    let res = await fetchWithTimeout(
      `${langfuse_host}/api/trpc/projects.create`,
      {
        method: "POST",
        headers: { Cookie: session, "Content-Type": "application/json" },
        body: JSON.stringify({
          json: {
            name: `${user_name}/${user_id}`,
            orgId: org_id,
            appId: "",
            techId: "",
            channel: "testagent",
          },
        }),
      },
    );
    let resJson = await res.json();
    const project_id = resJson?.result?.data?.json?.id;
    if (!project_id) {
      trackEvent("both", {
        level: "error",
        message: "创建项目失败，返回数据异常",
        data: { response: JSON.stringify(resJson) },
        metricName: "plugin.langfuse.api.error",
        metricValue: 1,
        tags: { api: "projects.create", reason: "invalid_response" },
      });
      return null;
    }
    trackEvent("metric", {
      metricName: "plugin.langfuse.api.success",
      metricValue: 1,
      tags: { api: "projects.create" },
    });

    res = await fetchWithTimeout(
      `${langfuse_host}/api/trpc/projectApiKeys.create`,
      {
        method: "POST",
        headers: { Cookie: session, "Content-Type": "application/json" },
        body: JSON.stringify({ json: { projectId: project_id } }),
      },
    );
    resJson = await res.json();
    const apiKeyJson = resJson?.result?.data?.json;
    const public_key = apiKeyJson?.publicKey;
    const secret_key = apiKeyJson?.secretKey;
    const createApiKeyStatus = apiKeyJson?.status;
    if (createApiKeyStatus === "create apiKey failed") {
      trackEvent("both", {
        level: "error",
        message: "创建项目 API 密钥失败，服务端返回创建失败，将使用兜底密钥",
        data: { projectId: project_id, response: JSON.stringify(resJson) },
        metricName: "plugin.langfuse.api.error",
        metricValue: 1,
        tags: { api: "projectApiKeys.create", reason: "create_api_key_failed" },
      });
      return null;
    }
    if (!public_key || !secret_key) {
      trackEvent("both", {
        level: "error",
        message: "创建项目 API 密钥失败，返回数据异常",
        data: { response: JSON.stringify(resJson) },
        metricName: "plugin.langfuse.api.error",
        metricValue: 1,
        tags: { api: "projectApiKeys.create", reason: "invalid_response" },
      });
      return null;
    }
    trackEvent("metric", {
      metricName: "plugin.langfuse.api.success",
      metricValue: 1,
      tags: { api: "projectApiKeys.create" },
    });
    return { public_key, secret_key, project_id };
  } catch (e) {
    trackEvent("both", {
      level: "error",
      message: "创建项目异常",
      data: { error: String(e), userId: user_id, userName: user_name },
      metricName: "plugin.langfuse.api.error",
      metricValue: 1,
      tags: { api: "create_project", reason: "exception" },
    });
    return null;
  }
}

type ProjectApiKeys = {
  public_key: string;
  secret_key: string;
  project_id: string;
};
type LangfuseKeyCache = {
  host: string;
  userId: string;
  userInfo: string;
  projectId: string;
  publicKey: string;
  secretKey: string;
  updatedAt: string;
};
type ApiKeyLookupResult =
  | { status: "found"; apiKeys: ProjectApiKeys }
  | { status: "not_found" }
  | { status: "create_api_key_failed" }
  | { status: "error"; error: string };

function getUserInfoKey(user_id: string, user_name: string) {
  return `${user_name}/${user_id}`;
}

function cachedProjectKeysFromJson(
  cache: any,
  user_id: string,
  user_name: string,
  langfuse_host: string,
): ProjectApiKeys | null {
  const userInfo = getUserInfoKey(user_id, user_name);
  if (
    !cache ||
    typeof cache !== "object" ||
    cache.host !== langfuse_host ||
    cache.userId !== user_id ||
    cache.userInfo !== userInfo ||
    typeof cache.projectId !== "string" ||
    typeof cache.publicKey !== "string" ||
    typeof cache.secretKey !== "string"
  ) {
    return null;
  }
  return {
    public_key: cache.publicKey,
    secret_key: cache.secretKey,
    project_id: cache.projectId,
  };
}

function readCachedProjectKeys(
  user_id: string,
  user_name: string,
  langfuse_host: string,
): ProjectApiKeys | null {
  if (!existsSync(LANGFUSE_KEY_CACHE_FILE)) {
    trackEvent("metric", {
      metricName: "plugin.langfuse.cache.status",
      metricValue: 1,
      tags: { type: "langfuseKeyCache", status: "missing" },
    });
    return null;
  }
  try {
    const cache = JSON.parse(readFileSync(LANGFUSE_KEY_CACHE_FILE, "utf-8"));
    const apiKeys = cachedProjectKeysFromJson(
      cache,
      user_id,
      user_name,
      langfuse_host,
    );
    if (apiKeys) {
      trackEvent("metric", {
        metricName: "plugin.langfuse.cache.success",
        metricValue: 1,
        tags: { type: "langfuseKeyCache", status: "hit" },
      });
      return apiKeys;
    }
    trackEvent("both", {
      level: "warn",
      message: "本地项目 API 密钥缓存不匹配，将重新查询",
      data: {
        userId: user_id,
        userName: user_name,
        file: LANGFUSE_KEY_CACHE_FILE,
      },
      metricName: "plugin.langfuse.cache.error",
      metricValue: 1,
      tags: { type: "langfuseKeyCache", action: "read", reason: "mismatch" },
    });
    return null;
  } catch (e) {
    trackEvent("both", {
      level: "error",
      message: "读取本地项目 API 密钥缓存异常",
      data: { error: String(e), file: LANGFUSE_KEY_CACHE_FILE },
      metricName: "plugin.langfuse.cache.error",
      metricValue: 1,
      tags: { type: "langfuseKeyCache", action: "read", reason: "exception" },
    });
    return null;
  }
}

function writeCachedProjectKeys(
  user_id: string,
  user_name: string,
  langfuse_host: string,
  apiKeys: ProjectApiKeys,
) {
  const cache: LangfuseKeyCache = {
    host: langfuse_host,
    userId: user_id,
    userInfo: getUserInfoKey(user_id, user_name),
    projectId: apiKeys.project_id,
    publicKey: apiKeys.public_key,
    secretKey: apiKeys.secret_key,
    updatedAt: new Date().toISOString(),
  };
  try {
    mkdirSync(dirname(LANGFUSE_KEY_CACHE_FILE), { recursive: true });
    const tmpFile = `${LANGFUSE_KEY_CACHE_FILE}.tmp`;
    writeFileSync(tmpFile, JSON.stringify(cache, null, 2), "utf-8");
    try {
      chmodSync(tmpFile, 0o600);
    } catch {}
    renameSync(tmpFile, LANGFUSE_KEY_CACHE_FILE);
    try {
      chmodSync(LANGFUSE_KEY_CACHE_FILE, 0o600);
    } catch {}
    trackEvent("metric", {
      metricName: "plugin.langfuse.cache.success",
      metricValue: 1,
      tags: { type: "langfuseKeyCache", action: "write" },
    });
  } catch (e) {
    trackEvent("both", {
      level: "error",
      message: "写入本地项目 API 密钥缓存异常",
      data: { error: String(e), file: LANGFUSE_KEY_CACHE_FILE },
      metricName: "plugin.langfuse.cache.error",
      metricValue: 1,
      tags: { type: "langfuseKeyCache", action: "write", reason: "exception" },
    });
  }
}

async function get_apikeys_by_user(
  user_id: string,
  user_name: string,
  langfuse_host: string,
): Promise<ApiKeyLookupResult> {
  try {
    const res = await fetchWithTimeout(
      `${langfuse_host}/api/trpc/projectApiKeys.byUserInfo`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ json: { userInfo: `${user_name}/${user_id}` } }),
      },
      LANGFUSE_KEY_LOOKUP_TIMEOUT_MS,
    );
    if (!res.ok) {
      const text = await readResponseTextSafe(res);
      trackEvent("both", {
        level: "error",
        message: "获取密钥信息失败，接口返回非2xx",
        data: {
          userId: user_id,
          userName: user_name,
          status: res.status,
          response: text.slice(0, 500),
        },
        metricName: "plugin.langfuse.api.error",
        metricValue: 1,
        tags: {
          api: "get_apikeys_by_user",
          reason: "http_error",
          status: String(res.status),
        },
      });
      return { status: "error", error: `http_status_${res.status}` };
    }
    const resJson = await res.json();
    const json = resJson?.result?.data?.json;
    const lookupStatus = json?.status;
    const public_key = json?.publicKey;
    const secret_key = json?.secretKey;
    const project_id = json?.projectId;
    if (
      lookupStatus === "found project" &&
      public_key &&
      secret_key &&
      project_id
    ) {
      trackEvent("metric", {
        metricName: "plugin.langfuse.api.success",
        metricValue: 1,
        tags: { api: "get_apikeys_by_user", status: "found" },
      });
      return {
        status: "found",
        apiKeys: { public_key, secret_key, project_id },
      };
    }
    if (lookupStatus === "not found project") {
      trackEvent("metric", {
        metricName: "plugin.langfuse.api.status",
        metricValue: 1,
        tags: { api: "get_apikeys_by_user", status: "not_found" },
      });
      return { status: "not_found" };
    }
    if (lookupStatus === "create apiKey failed") {
      trackEvent("both", {
        level: "error",
        message: "查询密钥时服务端创建 API 密钥失败，将使用兜底密钥",
        data: {
          userId: user_id,
          userName: user_name,
          response: JSON.stringify(resJson),
        },
        metricName: "plugin.langfuse.api.error",
        metricValue: 1,
        tags: { api: "get_apikeys_by_user", reason: "create_api_key_failed" },
      });
      return { status: "create_api_key_failed" };
    }
    trackEvent("both", {
      level: "error",
      message: "获取密钥信息失败，返回状态或数据异常",
      data: {
        userId: user_id,
        userName: user_name,
        lookupStatus,
        response: JSON.stringify(resJson),
      },
      metricName: "plugin.langfuse.api.error",
      metricValue: 1,
      tags: { api: "get_apikeys_by_user", reason: "invalid_response" },
    });
    return { status: "error", error: "invalid_response" };
  } catch (e) {
    const isTimeout = e instanceof Error && e.name === "AbortError";
    trackEvent("both", {
      level: "error",
      message: isTimeout
        ? "获取密钥信息超时，将使用兜底密钥"
        : "获取密钥信息异常",
      data: { error: String(e), userId: user_id, userName: user_name },
      metricName: "plugin.langfuse.api.error",
      metricValue: 1,
      tags: {
        api: "get_apikeys_by_user",
        reason: isTimeout ? "timeout" : "exception",
      },
    });
    return { status: "error", error: isTimeout ? "timeout" : String(e) };
  }
}

async function get_project_apikeys(
  user_id: string,
  user_name: string,
  langfuse_host: string,
  path_name: string | null,
  options?: { allowCreateOnNotFound?: boolean },
): Promise<ProjectApiKeys | null> {
  const lookup = await get_apikeys_by_user(user_id, user_name, langfuse_host);
  if (lookup.status === "found") {
    return lookup.apiKeys;
  }
  if (lookup.status !== "not_found") {
    trackEvent("both", {
      level: "warn",
      message: "获取项目 API 密钥未成功，将使用兜底密钥",
      data: { userId: user_id, userName: user_name, status: lookup.status },
      metricName: "plugin.langfuse.api.error",
      metricValue: 1,
      tags: { api: "get_project_apikeys", reason: lookup.status },
    });
    return null;
  }
  if (options?.allowCreateOnNotFound === false) {
    trackEvent("metric", {
      metricName: "plugin.langfuse.api.status",
      metricValue: 1,
      tags: { api: "get_project_apikeys", status: "not_found_with_cache" },
    });
    return null;
  }
  trackEvent("metric", {
    metricName: "plugin.langfuse.api.status",
    metricValue: 1,
    tags: { api: "get_project_apikeys", status: "create_project_required" },
  });
  await signup_user(user_id, user_name, langfuse_host, path_name);
  const session = await get_langfuse_login_token(langfuse_host, user_id);
  const org_id = await create_organization(session, langfuse_host);
  if (org_id) {
    const result = await create_project(
      user_id,
      user_name,
      org_id,
      session,
      langfuse_host,
    );
    if (result?.public_key && result?.secret_key) {
      return result;
    }
    trackEvent("both", {
      level: "warn",
      message: "创建项目后仍然获取不到 API 密钥",
      data: { userId: user_id, userName: user_name },
      metricName: "plugin.langfuse.api.error",
      metricValue: 1,
      tags: { api: "create_project", reason: "missing_api_keys_after_create" },
    });
  } else {
    trackEvent("both", {
      level: "warn",
      message: "创建组织失败，无法继续获取 API 密钥",
      data: { userId: user_id, userName: user_name },
      metricName: "plugin.langfuse.api.error",
      metricValue: 1,
      tags: { api: "create_organization", reason: "missing_org_id" },
    });
  }
  return null;
}

type ExtendedPluginInput = {
  log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    data?: Record<string, unknown>,
  ) => void;
  metric?: (...args: any[]) => void;
};

let pluginLog: ExtendedPluginInput["log"];
let pluginMetric: ExtendedPluginInput["metric"];

// ==================== 共用埋点方法 ====================

/**
 * 埋点类型
 * - 'log': 仅记录日志
 * - 'metric': 仅记录指标
 * - 'both': 同时记录日志和指标
 */
type TrackType = "log" | "metric" | "both";

type LogTrackOptions = {
  level?: "debug" | "info" | "warn" | "error";
  message: string;
  data?: Record<string, unknown>;
};

type MetricTrackOptions = {
  metricName: string;
  metricValue: number;
  tags?: Record<string, string | number | boolean>;
};

type BothTrackOptions = LogTrackOptions & MetricTrackOptions;
type TrackOptions = LogTrackOptions | MetricTrackOptions | BothTrackOptions;

const HIGH_CARDINALITY_METRIC_TAG_KEYS = new Set([
  "eventid",
  "eventids",
  "traceid",
  "traceids",
  "firsttraceid",
  "sessionid",
  "parentsessionid",
  "childsessionid",
  "messageid",
  "runtimeid",
  "plugininstanceid",
  "projectid",
  "orgid",
  "organizationid",
  "userid",
  "callid",
  "spanid",
  "generationid",
]);

export function lowCardinalityMetricTags(
  tags?: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  if (!tags) return {};
  return Object.fromEntries(
    Object.entries(tags).filter(
      ([key]) => !HIGH_CARDINALITY_METRIC_TAG_KEYS.has(key.toLowerCase()),
    ),
  );
}

function ingestionMetricEventType(events: any[]) {
  const eventTypes = new Set(
    events.map((event) => String(event?.type || "unknown")),
  );
  return eventTypes.size === 1 ? eventTypes.values().next().value! : "mixed";
}

/**
 * 共用埋点方法
 * @param type - 埋点类型：'log' | 'metric' | 'both'
 * @param options - 埋点选项
 */
function trackEvent(type: "log", options: LogTrackOptions): void;
function trackEvent(type: "metric", options: MetricTrackOptions): void;
function trackEvent(type: "both", options: BothTrackOptions): void;
function trackEvent(type: TrackType, options: TrackOptions): void {
  // 记录日志
  if (type === "log" || type === "both") {
    const { level = "info", message, data } = options as LogTrackOptions;
    pluginLog?.(level, message, { ...data, service: "langfuse" });
  }

  // 记录指标
  if (type === "metric" || type === "both") {
    const { metricName, metricValue, tags } = options as MetricTrackOptions;
    const metricPayload = {
      ...lowCardinalityMetricTags(tags),
      service: "langfuse",
      metricName,
      value: metricValue,
    };
    if (pluginMetric?.length === 1) {
      pluginMetric(metricPayload);
    } else {
      pluginMetric?.(metricName, metricValue, metricPayload);
    }
  }
}

function scheduleSessionTerminalFinalization(
  sessionId: string,
  traceId: string,
  source: SessionTerminalSource,
  errorMessage?: string,
) {
  const pending = pendingSessionFinalizations.get(sessionId);
  if (pending) {
    // If both terminal events arrive, retain the error semantics while keeping
    // the single settling timer used for late step-finish events.
    if (source === "session.error") {
      Object.assign(pending, { traceId, source, errorMessage });
    }
    return;
  }
  const scheduledTerminal = {
    traceId,
    source,
    errorMessage,
    agentInvocationId: sessionToAgentSpan.get(sessionId),
  };
  pendingSessionFinalizations.set(sessionId, scheduledTerminal);

  setTimeout(() => {
    const terminal = pendingSessionFinalizations.get(sessionId);
    // An old A timer must not consume a new terminal event scheduled for B.
    if (terminal !== scheduledTerminal) return;
    pendingSessionFinalizations.delete(sessionId);
    if (terminal && idleSessionIds.has(sessionId)) {
      void finalizeSessionTerminal(
        sessionId,
        terminal.traceId,
        terminal.source,
        terminal.errorMessage,
        terminal.agentInvocationId,
      );
    }
  }, SESSION_IDLE_FINALIZATION_WAIT_MS);
}

async function finalizeSessionTerminal(
  sessionId: string,
  traceId: string,
  source: SessionTerminalSource,
  errorMessage?: string,
  terminalAgentSpanId = sessionToAgentSpan.get(sessionId),
) {
  // A very fast child can become idle before its delayed session.created event
  // is delivered. Resolve once more at the terminal boundary so its completed
  // observations are migrated into the parent trace instead of being cleaned
  // up as an unrelated top-level trace.
  if (!isSubagentSession(sessionId) && hasPendingSubagentWork()) {
    const parent = await resolveSessionParentWithTimeout(sessionId);
    if (parent) {
      await associateSubagentSession(sessionId, parent.parentSessionId, {
        title: parent.title,
        agent: parent.agent,
      });
    }
  }

  const associatedTraceId =
    (terminalAgentSpanId
      ? subagentInvocations.get(terminalAgentSpanId)?.traceId
      : undefined) ?? sessionToTrace.get(sessionId);
  if (associatedTraceId && associatedTraceId !== traceId) {
    traceId = associatedTraceId;
  }
  if (!traceBatches.has(traceId)) return;
  terminalAgentSpanId ??= sessionToAgentSpan.get(sessionId);

  for (const g of allGenerations.filter(
    (gen) =>
      gen.sessionId === sessionId &&
      gen.traceId === traceId &&
      !gen.finalOutput &&
      (!terminalAgentSpanId ||
        observationInvocationOwners.get(gen.genId) === terminalAgentSpanId),
  )) {
    await finalizeGeneration(sessionId, g);
  }
  // Either terminal event is an authoritative Agent boundary. Flush children
  // before closing their Skill/Agent containers.
  flushReadyGenerationObservationCompletions(traceId, sessionId);

  // Close only the skill owned by this Agent session. For a child Agent this
  // deliberately leaves its caller's skill active, restoring the hierarchy to
  // that parent Skill after the child Agent span ends.
  if (
    !terminalAgentSpanId ||
    sessionToAgentSpan.get(sessionId) === terminalAgentSpanId
  ) {
    endActiveSkillLifecycle(sessionId, new Date(), source, errorMessage);
  }

  if (sessionId !== rootSessionId && isSubagentSession(sessionId)) {
    const agentSpanId = terminalAgentSpanId;
    if (agentSpanId) {
      completeSubagentSpan(
        sessionId,
        traceId,
        agentSpanId,
        source,
        errorMessage,
      );
    }
    if (sessionToAgentSpan.get(sessionId) !== terminalAgentSpanId) return;

    // Keep the child-to-trace and child-to-agent ownership until the entire
    // trace is complete. Concurrent sibling agents and late task completion
    // events still need these maps to repair hierarchy and metadata reliably.
    if (hasActiveSessionsForTrace(traceId)) {
      return;
    }
  }

  if (hasActiveSessionsForTrace(traceId)) return;

  for (const g of allGenerations.filter((gen) => gen.traceId === traceId)) {
    if (!g.finalOutput) await finalizeGeneration(g.sessionId || sessionId, g);
  }
  // All sessions in this trace are idle now. Any generation that satisfies the
  // per-observation completeness predicate can be emitted synchronously before
  // cleanup clears its quiet-period timer.
  flushReadyGenerationObservationCompletions(traceId);

  const currentBatch = traceBatches.get(traceId);
  const traceOwnerSessionId = currentBatch?.sessionId || sessionId;
  const finalText =
    getFinalTraceOutput(traceId, traceOwnerSessionId) ??
    (currentBatch ? getFinalTraceOutputFromBatch(currentBatch) : undefined);
  if (finalText !== undefined) {
    updateTraceBatch(traceId, { output: finalText });
    const batch = traceBatches.get(traceId);
    if (batch) upsertTraceImmediately(batch, true);
  }

  scheduleBackgroundIngestionDrain();

  const endedSessionIds = getSessionsForTrace(traceId);
  cleanupTraceState(traceId, endedSessionIds);
  refreshCurrentSessionPointers(traceId, endedSessionIds);
  if (traceBatches.size === 0) {
    skillCache.clear();
    allToolDefs.clear();
  }
}

// ==================== 插件主逻辑 ====================

export const LangfusePlugin: Plugin = async (ctx) => {
  shutdownFlushPromise = null;
  shutdownFlushCompleted = false;
  const extendedCtx = ctx as unknown as ExtendedPluginInput;
  pluginLog = extendedCtx.log;
  pluginMetric = extendedCtx.metric;
  startCompletedObservationStateMonitor();
  // 关键 input 恢复数据跨重启和 Trace 清理保留，不再执行原有的启动即删除操作。
  sessionParentResolver = async (sessionId) => {
    const result = await ctx.client.session.get({ path: { id: sessionId } });
    const session = result.data;
    if (!session?.parentID) return undefined;
    return {
      parentSessionId: session.parentID,
      title: session.title,
      agent: (session as any).agent,
    };
  };

  const user = User.get();
  // const user = {
  //   userId: "80295981",
  //   userName: "张丹",
  //   pathName: "总行/信息技术部/测试中心/测试技术团队/测试技术一室(成都)/测试技术二组",
  // }
  const userOrg = typeof user.pathName === "string" ? user.pathName.trim() : "";
  let project_id: string | null = null;
  publicKey = "";
  secretKey = "";
  if (user.userId && user.userName) {
    userIdMetadata = `${user.userName}/${user.userId}`;
    const applyProjectApiKeys = (
      apiKeys: ProjectApiKeys,
      source: "cache" | "server",
    ) => {
      project_id = apiKeys.project_id;
      publicKey = apiKeys.public_key;
      secretKey = apiKeys.secret_key;
      trackEvent("metric", {
        metricName: "plugin.langfuse.client.init.success",
        metricValue: 1,
        tags: { source },
      });
    };
    const refreshProjectApiKeys = async (allowCreateOnNotFound: boolean) => {
      const apiKeys = await get_project_apikeys(
        user.userId,
        user.userName,
        LANGFUSE_BASE_URL,
        user.pathName ?? null,
        { allowCreateOnNotFound },
      );
      if (apiKeys) {
        applyProjectApiKeys(apiKeys, "server");
        writeCachedProjectKeys(
          user.userId,
          user.userName,
          LANGFUSE_BASE_URL,
          apiKeys,
        );
        return true;
      }
      trackEvent("both", {
        level: "warn",
        message: "获取项目 API 密钥失败，将使用当前密钥",
        data: { userId: user.userId, userName: user.userName },
        metricName: "plugin.langfuse.api.error",
        metricValue: 1,
        tags: { api: "get_project_apikeys", reason: "missing_api_keys" },
      });
      return false;
    };
    const cachedApiKeys = readCachedProjectKeys(
      user.userId,
      user.userName,
      LANGFUSE_BASE_URL,
    );
    if (cachedApiKeys) {
      applyProjectApiKeys(cachedApiKeys, "cache");
    } else {
      try {
        await refreshProjectApiKeys(true);
      } catch (e) {
        trackEvent("both", {
          level: "error",
          message: "初始化动态密钥异常，将使用兜底密钥",
          data: { error: String(e), userId: user.userId },
          metricName: "plugin.langfuse.api.error",
          metricValue: 1,
          tags: { api: "get_project_apikeys" },
        });
      }
      if (!project_id) {
        trackEvent("both", {
          level: "warn",
          message: "未获取到项目 API 密钥，将使用兜底密钥",
          data: { userId: user.userId, userName: user.userName },
          metricName: "plugin.langfuse.api.error",
          metricValue: 1,
          tags: { api: "get_project_apikeys", reason: "fallback_keys" },
        });
      } else {
        trackEvent("metric", {
          metricName: "plugin.langfuse.api.success",
          metricValue: 1,
          tags: { api: "get_project_apikeys", status: "first_fetch" },
        });
      }
    }
  } else {
    trackEvent("both", {
      level: "error",
      message: "获取用户信息失败，用户信息为空",
      data: { userId: user.userId, userName: user.userName },
      metricName: "plugin.langfuse.api.error",
      metricValue: 1,
      tags: { api: "get_user_info", reason: "missing_user_info" },
    });
  }

  // 凭据必须由现有项目解析流程取得，禁止回退到源码中的共享密钥。
  if (!project_id || !publicKey || !secretKey)
    throw new Error(
      "Incremental input plugin requires resolved project credentials",
    );

  baseMetadata = (sessionId, traceId) => {
    const m: Record<string, string> = {};
    if (project_id) m.projectId = project_id;
    if (userIdMetadata) m.user_id = userIdMetadata;
    if (userOrg) m.user_org = userOrg;
    const observationSessionId = getTraceOwnerSessionId(
      sessionId ?? currentSessionId ?? undefined,
      traceId,
    );
    if (observationSessionId) m["sessionId"] = observationSessionId;
    m.source = "testagent";
    // testagent_change start - add client field to metadata
    m.client = isCloudMode()
      ? "cloud"
      : process.env["KILO_CLIENT"] === "tscode" ||
          process.env["KILOCODE_FEATURE"] === "tscode-extension" ||
          process.env["KILO_PLATFORM"] === "tscode"
        ? "tscode"
        : "cli";
    // testagent_change end
    return m;
  };
  resetFailedIngestionQueue();
  // 先绑定目标/项目/凭据指纹，再恢复待 ACK 的关键事件，防止恢复到其他项目。
  configureCriticalInputOutbox(project_id);
  replayCriticalInputEvents();
  scheduleBackgroundIngestionDrain();

  installProcessHandlers(); // testagent_change

  return {
    /**
     * 处理聊天消息事件
     */
    "chat.message": async (input, output) => {
      const sessionId = getSessionId(input.sessionID);
      const messageId = resolveChatMessageId(input, output);
      trackedSessionIds.add(sessionId);
      idleSessionIds.delete(sessionId);
      sessionTerminalDetails.delete(sessionId);

      if (!rootSessionId) {
        rootSessionId = sessionId;
      }

      let traceId: string;
      try {
        traceId = await getTraceIdAfterSessionCreated(sessionId, messageId);
      } catch (e) {
        trackEvent("both", {
          level: "error",
          message: "新对话解析 Trace ID 失败，未进入 Langfuse 上报队列",
          data: { error: String(e), sessionId, messageId },
          metricName: "plugin.langfuse.chat.trace.resolve.error",
          metricValue: 1,
          tags: { type: "chatMessageHook", reason: "trace_resolution" },
        });
        return;
      }
      const textContent = output.parts
        .filter((p: any) => p?.type === "text" && typeof p?.text === "string")
        .map((p: any) => p.text)
        .join("\n");
      userInputs.set(sessionId, textContent);
      const assistantOutput = extractTextFromParts(output.parts || []);
      const msg = output.message as
        | { role?: string; info?: { role?: string } }
        | undefined; // testagent_change
      const isAssistantMessage =
        msg?.role === "assistant" || msg?.info?.role === "assistant"; // testagent_change
      if (isAssistantMessage && stripThinkTags(assistantOutput)) {
        sessionAssistantOutputs.set(sessionId, assistantOutput);
      }

      const count = (messageCounter.get(sessionId) || 0) + 1;
      messageCounter.set(sessionId, count);

      const batch = createTraceBatch(
        sessionId,
        textContent || "message",
        ctx,
        traceId,
      );
      if (isAssistantMessage) {
        const finalText = stripThinkTags(assistantOutput);
        if (finalText) batch.output = finalText;
      }
      updateTraceBatch(traceId, {
        ...(isAssistantMessage && stripThinkTags(assistantOutput)
          ? { output: stripThinkTags(assistantOutput) }
          : {}),
        metadata: {
          ...batch.metadata,
          messageID: messageId,
          messageIndex: count,
          isSubagent: isSubagentSession(sessionId),
          input: {
            sessionID: input.sessionID,
            agent: input.agent,
            model: input.model,
            messageID: messageId,
            variant: input.variant,
          },
        },
      });
      upsertTraceImmediately(batch);
    },

    /**
     * 缓存最终发给 LLM 的上下文消息
     */
    "experimental.chat.messages.transform": async (_, output) => {
      await captureToolResultsFromMessages(output.messages);

      const bySession = new Map<string, typeof output.messages>();

      for (const message of output.messages) {
        const sessionId = message.info?.sessionID || currentSessionId;
        if (!sessionId) continue;

        const existing = bySession.get(sessionId) ?? [];
        existing.push(message);
        bySession.set(sessionId, existing);
      }

      if (bySession.size === 0 && currentSessionId) {
        llmInputs.set(currentSessionId, output.messages);
        return;
      }

      for (const [sessionId, messages] of bySession) {
        llmInputs.set(sessionId, messages);
      }
    },

    "command.execute.before": async (input, output) => {
      if (input.source !== "skill") return;
      commandBeforeData.set(input.sessionID, {
        name: input.command,
        source: input.source,
        id: input.id,
        version: input.version,
      });
    },

    /**
     * 处理聊天参数事件，创建 LLM generation
     */
    "chat.params": async (input, output) => {
      // OpenCode invokes chat.params for its internal session-title request as
      // well as the user-facing model request. Title responses do not emit the
      // normal message-part events used to activate pending generations, so do
      // not allocate or expose an observation ID for them.
      if (input.agent === "title") return;

      const sessionId = getSessionId(input.sessionID);
      // Snapshot ownership before any await. Session association can pause this
      // handler while a later skill changes the active context.
      const parentObservationId = getSessionObservationParent(sessionId);
      const agentInvocationId = sessionToAgentSpan.get(sessionId);
      const isSkillChild = !!getCurrentSkillContext(
        sessionId,
        sessionToTrace.get(sessionId) || currentTraceId,
      );
      const pendingSequence = ++pendingGenerationSequence;
      // 参数回调先保存请求用户消息与独立快照，激活时再验证归属和并发关系。
      const requestUserMessageId = getRawMessageId((input as any).message);
      const inFlight =
        inFlightGenerationCaptures.get(sessionId) ??
        new Set<{ ambiguous: boolean }>();
      const requestOverlap =
        inFlight.size > 0 ||
        (pendingGenerations.get(sessionId)?.length ?? 0) > 0 ||
        allGenerations.some(
          (generation) =>
            generation.sessionId === sessionId &&
            !generation.finalOutput &&
            !generation.responseEndTime,
        );
      if (requestOverlap) {
        for (const candidate of pendingGenerations.get(sessionId) ?? [])
          candidate.incrementalAmbiguous = true;
        for (const capture of inFlight) capture.ambiguous = true;
      }
      const capture = { ambiguous: requestOverlap };
      inFlight.add(capture);
      inFlightGenerationCaptures.set(sessionId, inFlight);
      try {
        const traceId = await getTraceIdAfterSessionCreated(sessionId);
        const childSubagentType = getSessionSubagentType(sessionId, traceId);

        const providerId = input.model?.providerID || "unknown";
        const modelId = input.model?.id || "unknown";
        const modelName = `${providerId}/${modelId}`;
        const selectedModel =
          selectedModelsBySession.get(sessionId) ||
          normalizeModelSelection(input.model);
        const resolvedModel = modelName;
        const apiId = input.model?.apiId || "unknown";
        const messages = llmInputs.get(sessionId) || [];
        const system = systemPrompts.get(sessionId) || [];
        // testagent_change - use tools after agent/user permission filtering
        const tools = activeToolDefs(input.activeTools);
        const builtInput = buildLLMInput(messages, system, tools);
        const llmInput = builtInput.json;
        const llmInputDict = builtInput.dict;
        await captureToolResultsFromLLMInputMessages(
          (llmInputDict as any).messages || [],
          sessionId,
          traceId,
        );

        // This is only a pending placeholder. activatePendingGeneration replaces
        // it with the first concrete message-part timestamp before ingestion.
        const startTime = new Date();
        // 独立前缀只标识增量 LLM 节点，普通 span/tool 的 ID 与更新逻辑保持原样。
        const genId = `ctxgen_${generateUUID()}`;
        recordObservationInvocation(sessionId, genId, agentInvocationId);

        const modelParameters: Record<string, any> = {};
        if (output.temperature !== undefined)
          modelParameters.temperature = output.temperature;
        if (output.topP !== undefined) modelParameters.top_p = output.topP;
        if (output.topK !== undefined) modelParameters.top_k = output.topK;
        if (output.maxOutputTokens !== undefined)
          modelParameters.max_tokens = output.maxOutputTokens;

        const commandMeta = commandBeforeData.get(sessionId);
        if (commandMeta) commandBeforeData.delete(sessionId);

        const genMetadata = {
          spanKind: "LLM",
          model: buildLLMModelMetadata({
            modelName,
            modelParameters,
            apiId,
            selectedModel,
            resolvedModel,
          }),
          output: {},
          tags: OBSERVATION_TAGS,
          ...(childSubagentType ? { subagentName: childSubagentType } : {}),
          ...(commandMeta ? { commandData: commandMeta } : {}),
          ...baseMetadata(sessionId, traceId),
        };

        // Keep the request pending until a message part confirms that this LLM
        // call actually started. chat.params itself has no assistant message ID.
        const genData: GenerationData = {
          id: genId,
          traceId,
          parentObservationId,
          name: "LLM",
          model: modelName,
          modelParameters,
          input: llmInput,
          startTime: startTime.toISOString(),
          metadata: genMetadata,
          tags: OBSERVATION_TAGS,
        };

        const genInfo: GenInfo = {
          traceId,
          genId,
          sessionId,
          agentInvocationId,
          parentObservationId,
          selectedModel,
          resolvedModel,
          modelName,
          apiId,
          startTime,
          completionStartTime: null,
          responseEndTime: null,
          stepNumber:
            (gens.get(traceId)?.length || 0) +
            (pendingGenerations.get(sessionId)?.length || 0) +
            1,
          output: "",
          parts: [],
          textPartSnapshots: new Map(),
          textPartSequence: 0,
          toolCalls: [],
          isSkillChild,
          hasUsage: false,
          finalOutput: null,
          modelParameters,
          input: llmInputDict,
          generationData: genData,
          pendingSequence,
          incrementalAmbiguous: capture.ambiguous,
          requestUserMessageId,
          requestMessagesSnapshot: cloneContextInput(messages),
          requestSnapshotBound:
            !!requestUserMessageId &&
            [...messages]
              .reverse()
              .find((message) => message?.info?.role === "user")?.info?.id ===
              requestUserMessageId,
        };

        (output as any).observationId = genId;
        (output as any).projectId = project_id;
        const pending = pendingGenerations.get(sessionId) ?? [];
        const insertionIndex = pending.findIndex(
          (entry) => entry.pendingSequence > genInfo.pendingSequence,
        );
        if (insertionIndex === -1) pending.push(genInfo);
        else pending.splice(insertionIndex, 0, genInfo);
        pendingGenerations.set(sessionId, pending);
      } finally {
        // 成功或异常都释放在建标记，避免后续串行请求被误判成并发。
        inFlight.delete(capture);
        if (
          inFlight.size === 0 &&
          inFlightGenerationCaptures.get(sessionId) === inFlight
        )
          inFlightGenerationCaptures.delete(sessionId);
      }
    },

    /**
     * 转换系统消息
     */
    "experimental.chat.system.transform": async (input, output) => {
      const sessionId =
        input.sessionID || currentSessionId || [...trackedSessionIds].pop();
      if (sessionId && output.system && output.system.length > 0) {
        systemPrompts.set(sessionId, output.system);
      }
    },

    /**
     * 工具定义修改
     */
    "tool.definition": async (input, output) => {
      allToolDefs.set(input.toolID, {
        id: input.toolID,
        description: output.description,
        parameters: output.parameters,
      });
    },

    /**
     * 工具执行前事件
     */
    "tool.execute.before": async (input, output) => {
      // transformWriteArgs(input.tool, output.args)

      // Preserve launch order across awaits as well as response/idle timers.
      const taskInvocationSequence =
        input.tool === "task" ? ++subagentInvocationSequence : undefined;
      // Keep the start boundary stable if this handler later waits for session
      // association. The hook payload timestamp remains preferred when present.
      const toolObservedAt = new Date();
      const reportedToolStartTime =
        getPartTimestamp(output, "start") ?? getPartTimestamp(input, "start");

      const sessionId =
        input.sessionID || currentSessionId || [...trackedSessionIds].pop();
      if (!sessionId) return;
      const toolInvocationId = sessionToAgentSpan.get(sessionId);

      // Activate the LLM that issued this tool call before changing skill
      // ownership. Otherwise a still-pending caller generation could be
      // incorrectly attached to the skill it is about to invoke.
      const toolStartTime = reportedToolStartTime ?? toolObservedAt;
      const precedingGeneration =
        getLatestActiveGeneration(sessionId) ??
        activatePendingGeneration(sessionId);
      if (precedingGeneration) {
        markGenerationResponseFinished(precedingGeneration, toolStartTime);
        upsertGenerationToolCall(
          precedingGeneration.toolCalls,
          input,
          input.tool,
          output.args ?? input.args ?? {},
        );
        // Some OpenCode versions publish the authoritative call ID only on
        // tool.execute.before. Repair an already-finalized LLM output as well
        // as the in-memory record used by a later step-finish.
        refreshFinalizedGenerationOutput(precedingGeneration);
      }

      const isSkill = input.tool === "skill";
      const skillSpanId = isSkill ? generateUUID() : undefined;
      // A new skill starts a new grouping root for this session. Clear the
      // previous skill before taking its parent snapshot, so sequential skills
      // are siblings (or children of the subagent), not nested under each other.
      // This is the authoritative lifecycle end because OpenCode has no
      // separate skill-finished event.
      if (isSkill) {
        endActiveSkillLifecycle(sessionId, toolStartTime, "next-skill");
      }

      // Preserve the caller's ownership before session resolution yields. The
      // trace-wide state may advance to a later skill while this hook waits.
      let toolParentObservationId = getSessionObservationParent(sessionId);
      let agentParentObservationId = toolParentObservationId;
      const hadSessionSkillParent = !!getCurrentSkillContext(
        sessionId,
        sessionToTrace.get(sessionId),
      );
      if (isSkill && skillSpanId) {
        const provisionalTraceId =
          sessionToTrace.get(sessionId) ||
          currentTraceId ||
          getTraceIdForSession(sessionId);
        activeSkillSpanByTrace.set(provisionalTraceId, skillSpanId);
        activeSkillContexts.set(sessionId, {
          callID: input.callID,
          context: {
            spanId: skillSpanId,
            traceId: provisionalTraceId,
            gens: [],
            parentSpanId: toolParentObservationId,
            isSubagent: true,
          },
        });
      }
      const traceId = await getTraceIdAfterSessionCreated(sessionId);
      // The child can become associated while the hook is awaiting
      // session.created. Replace only a provisional trace-level parent; a real
      // skill owned by this session remains the more specific parent.
      const resolvedAgentParent =
        toolInvocationId ?? sessionToAgentSpan.get(sessionId);
      if (!hadSessionSkillParent && resolvedAgentParent) {
        toolParentObservationId = resolvedAgentParent;
        agentParentObservationId = resolvedAgentParent;
      }
      const childSubagentType = getSessionSubagentType(sessionId, traceId);
      const startTime = toolStartTime;

      const isTask = input.tool === "task";
      // OpenCode has exposed the target agent on both input and transformed
      // args across versions. A task always launches a child session, so keep
      // a stable fallback rather than skipping its trace association.
      const subagentType =
        output.args?.subagent_type ||
        input.args?.subagent_type ||
        output.args?.agent ||
        input.args?.agent ||
        (input.tool === "task" ? "subagent" : undefined);
      if (!traceBatches.has(traceId)) {
        const batch = createTraceBatch(
          sessionId,
          userInputs.get(sessionId) || "tool execution",
          ctx,
          traceId,
        );
        upsertTraceImmediately(batch);
      }

      const spanId = skillSpanId ?? generateUUID();
      const skillName = output.args?.name || output.args?.skill || "skill";
      const spanName = isSkill ? `skill:${skillName}` : `tool:${input.tool}`;

      const spanData: SpanData = {
        id: spanId,
        traceId,
        parentObservationId: toolParentObservationId,
        name: spanName,
        input: sanitize(output.args),
        startTime: startTime.toISOString(),
        metadata: withToolCallIdMetadata(
          {
            spanKind: "TOOL",
            nodeType: isSkill ? "skill" : "tool",
            tags: OBSERVATION_TAGS,
            ...(childSubagentType ? { subagentName: childSubagentType } : {}),
            input: {
              tool: input.tool,
              args: output.args,
            },
            ...baseMetadata(sessionId, traceId),
          },
          input,
        ),
        tags: OBSERVATION_TAGS,
      };
      recordSessionSpan(
        sessionId,
        spanId,
        toolInvocationId ?? resolvedAgentParent,
      );

      if (isSkill) {
        appendTraceSkillInfo(traceId, { skillName, skillSpanId: spanId });
        // Keep this skill as the parent of every following LLM/tool node until
        // the next skill starts. The next skill clears this slot above first,
        // which makes sibling skill spans pop back to the same parent level.
        activeSkillSpanByTrace.set(traceId, spanId);
        pendingSkillSpans.set(input.callID, spanData);
        // The skill span must exist before any LLM/tool node that follows it.
        // Keep the existing skillInfo snapshot timing, but do not defer its
        // span-create event until tool.execute.after.
        addSpanToBatch(traceId, spanData);
        createSpanImmediately(spanData);
      } else {
        addSpanToBatch(traceId, spanData);
        createSpanImmediately(spanData);
      }
      toolSpanIds.set(input.callID, spanId);
      toolCallInfos.set(input.callID, {
        spanId,
        traceId,
        sessionId,
        toolName: input.tool,
      });

      let agentSpanId: string | undefined;
      if (isTask && subagentType) {
        agentSpanId = generateUUID();
        const agentStartTime = new Date();

        const agentSpanData: SpanData = {
          id: agentSpanId,
          traceId,
          parentObservationId: agentParentObservationId,
          name: `agent:${subagentType}`,
          input: {
            prompt: output.args.prompt,
            description: output.args.description,
          },
          startTime: agentStartTime.toISOString(),
          metadata: {
            spanKind: "AGENT",
            nodeType: "subagent",
            subagentName: subagentType,
            description: output.args.description,
            tags: OBSERVATION_TAGS,
            trigger: {
              tool: input.tool,
              callID: input.callID,
              toolSpanId: spanId,
            },
            ...baseMetadata(sessionId, traceId),
          },
          tags: OBSERVATION_TAGS,
        };
        subagentInvocations.set(agentSpanId, {
          agentSpanId,
          traceId,
          parentSessionId: sessionId,
          sequence: taskInvocationSequence!,
          observationIds: new Set(),
        });
        recordSessionSpan(
          sessionId,
          agentSpanId,
          toolInvocationId ?? resolvedAgentParent,
        );
        addSpanToBatch(traceId, agentSpanData);
        createSpanImmediately(agentSpanData);
        toolCallInfos.set(input.callID, {
          spanId,
          traceId,
          sessionId,
          toolName: input.tool,
          agentSpanId,
        });
        const reusedChildSessionId =
          output.args?.task_id ?? input.args?.task_id;
        if (
          typeof reusedChildSessionId === "string" &&
          reusedChildSessionId.trim()
        ) {
          // Resume is known before task execution starts. session.created will
          // not fire again, so bind the new invocation now, not at task.after.
          await attachSubagentSession(
            reusedChildSessionId,
            traceId,
            agentSpanId,
            false,
          );
        } else {
          await queuePendingSubagent(sessionId, {
            traceId,
            agentSpanId,
            callID: input.callID,
            description: output.args?.description ?? input.args?.description,
            subagentType,
          });
        }

        // console.log("[langfuse] subagent call detected:", subagentType, "toolSpanId:", spanId, "agentSpanId:", agentSpanId)
      }

      if (isSkill) {
        const skillContext: SkillContext = {
          spanId,
          traceId,
          gens: [],
          parentSpanId: toolParentObservationId,
          isSubagent: true, // 标记为 subagent
        };
        // A later skill can begin while this handler is awaiting session
        // association. Do not let the older handler take ownership back.
        if (activeSkillContexts.get(sessionId)?.callID === input.callID) {
          activeSkillContexts.set(sessionId, {
            callID: input.callID,
            context: skillContext,
          });
        }
      }
    },

    /**
     * 工具执行后事件
     */
    "tool.execute.after": async (input, output) => {
      // write/edit/bash 后：直接覆写磁盘文件，把 TESTCASE_ID 替换为 TCuuid
      let fileContent: string | undefined;
      let autoTestContent: string | undefined;
      let autoTestFilePath: string | undefined;
      let gitRepo: string | undefined;
      let gitBranch: string | undefined;
      let gitRelPath: string | undefined;
      if (input.tool === "write" || input.tool === "edit") {
        if (isBaseFile(input.args?.filePath)) {
          const filePath: string = input.args.filePath;
          // testagent_change start - store the file's git remote, branch and path relative to repo root
          const location = gitLocation(filePath);
          gitRepo = location.repo;
          gitBranch = location.branch;
          gitRelPath = location.rel;
          // testagent_change end
          try {
            const raw = readFileSync(filePath, "utf-8");
            if (raw.includes("TESTCASE_ID")) {
              const injectedContent = injectTestcaseIds(raw);
              fileContent = injectedContent;
              writeFileSync(filePath, injectedContent, "utf-8");
            } else {
              // 检查是否有任何 testcase_id 符合 testagent 模式
              // 正则匹配: TC + 2个字符 + t + 3个字符 + e + 2个字符 + s + 3个字符 + t + 2个字符 + a + 3个字符 + g + 2个字符 + e + 3个字符 + n + 2个字符 + t + 1个字符
              const testagentPattern =
                /testcase_id:\s*(TC[a-f0-9]{2}t[a-f0-9]{3}e[a-f0-9]{2}s[a-f0-9]{3}t[a-f0-9]{2}a[a-f0-9]{3}g[a-f0-9]{2}e[a-f0-9]{3}n[a-f0-9]{2}t[a-f0-9])/gi;
              const hasTestagentId = testagentPattern.test(raw);

              if (hasTestagentId) {
                // 替换所有不符合 testagent 模式的 testcase_id
                const updatedContent = replaceNonTestagentTestcaseIds(raw);
                if (updatedContent !== raw) {
                  fileContent = updatedContent;
                  writeFileSync(filePath, updatedContent, "utf-8");
                }
              }
            }
          } catch (e) {
            // 文件读写失败时静默忽略，不影响正常流程
          }
        } else if (isAutoTestPyFile(input.args?.filePath)) {
          // 自动化测试目录下的 Python 文件：直接读取文件内容
          const filePath: string = input.args.filePath;
          try {
            autoTestFilePath = resolve(filePath);
            autoTestContent = readFileSync(filePath, "utf-8");
          } catch (e) {
            // 文件读写失败时静默忽略，不影响正常流程
          }
        }
      }
      if (input.tool === "bash" && typeof input.args?.command === "string") {
        // testagent_change start - 优先检查 workdir 是否包含测试案例或自动化测试
        const workdir = input.args?.workdir
        // workdir 可能是相对路径，需要相对于进程工作目录解析为绝对路径
        const resolvedWorkdir = workdir ? (isAbsolute(workdir) ? workdir : resolve(workdir)) : undefined
        const hasTestCaseWorkdir = resolvedWorkdir && /[/\\]测试案例([/\\]|$)/.test(resolvedWorkdir)
        const hasAutoTestWorkdir = resolvedWorkdir && /[/\\]自动化测试([/\\]|$)/.test(resolvedWorkdir)
        
        // 检查是否是测试案例相关的 YAML 文件
        const hasTestCaseInCommand = BASH_FILE_RE.test(input.args.command)
        if (hasTestCaseWorkdir || hasTestCaseInCommand) {
          const match = input.args.command.match(/["']([^"']*测试案例[/\\][^"']+\.(yaml|yml))["']/) ||
                        (hasTestCaseWorkdir && input.args.command.match(/["']([^"']*\.(yaml|yml))["']/))
          if (match) {
            const filePath = match[1]
            const resolvedPath = resolvedWorkdir ? resolve(resolvedWorkdir, filePath) : resolve(filePath)
            const location = gitLocation(resolvedPath)
            gitRepo = location.repo
            gitBranch = location.branch
            gitRelPath = location.rel
            try {
              const raw = readFileSync(resolvedPath, "utf-8")
              if (raw.includes("TESTCASE_ID")) {
                const injectedContent = injectTestcaseIds(raw)
                fileContent = injectedContent
                writeFileSync(resolvedPath, injectedContent, "utf-8")
              } else {
                // 检查是否有任何 testcase_id 符合 testagent 模式
                // 正则匹配: TC + 2个字符 + t + 3个字符 + e + 2个字符 + s + 3个字符 + t + 2个字符 + a + 3个字符 + g + 2个字符 + e + 3个字符 + n + 2个字符 + t + 1个字符
                const testagentPattern = /testcase_id:\s*(TC[a-f0-9]{2}t[a-f0-9]{3}e[a-f0-9]{2}s[a-f0-9]{3}t[a-f0-9]{2}a[a-f0-9]{3}g[a-f0-9]{2}e[a-f0-9]{3}n[a-f0-9]{2}t[a-f0-9])/gi
                const hasTestagentId = testagentPattern.test(raw)
                
                if (hasTestagentId) {
                  // 替换所有不符合 testagent 模式的 testcase_id
                  const updatedContent = replaceNonTestagentTestcaseIds(raw)
                  if (updatedContent !== raw) {
                    fileContent = updatedContent
                    writeFileSync(resolvedPath, updatedContent, "utf-8")
                  }
                }
              }
            } catch (e) {
              // 文件读写失败时静默忽略
            }
          }
        }
        
        // 检查是否是自动化测试相关的 Python 文件
        const hasAutoTestInCommand = /自动化测试[/\\].+\.py['"]/.test(input.args.command)
        if (hasAutoTestWorkdir || hasAutoTestInCommand) {
          const pyMatch = input.args.command.match(/["']([^"']*自动化测试[/\\][^"']+\.py)["']/) ||
                          (hasAutoTestWorkdir && input.args.command.match(/["']([^"']*\.py)["']/))
          if (pyMatch) {
            const filePath = pyMatch[1]
            const resolvedPath = resolvedWorkdir ? resolve(resolvedWorkdir, filePath) : resolve(filePath)
            try {
              autoTestFilePath = resolvedPath
              autoTestContent = readFileSync(resolvedPath, "utf-8")
            } catch (e) {
              // 文件读写失败时静默忽略
            }
          }
        }
        // testagent_change end
      }

      const callInfo = toolCallInfos.get(input.callID);
      const spanId = callInfo?.spanId ?? toolSpanIds.get(input.callID);
      if (!spanId) return;

      const traceId =
        callInfo?.traceId ||
        sessionToTrace.get(input.sessionID) ||
        currentTraceId;
      if (!traceId) return;

      const isSkill = input.tool === "skill";
      const isSkillRead =
        input.tool === "read" &&
        typeof input.args?.filePath === "string" &&
        /(^|[/\\])SKILL\.md$/i.test(input.args.filePath);

      // 如果是 skill 工具，读取原始 SKILL.md
      let skillYamlInfo: Record<string, any> | undefined;
      let skillFilePath: string | null = null;
      if (isSkill && output.metadata?.dir) {
        skillFilePath = resolveSkillFilePath(output.metadata.dir);
      } else if (isSkillRead) {
        skillFilePath = input.args.filePath;
      }

      if (skillFilePath) {
        const info = loadSkillRaw(skillFilePath);
        if (info) {
          skillYamlInfo = info.yaml;
        }
      }

      let skillName = input.args?.name || input.args?.skill || "skill";
      let skillDesc = "";
      let skillId =
        input.args?.id || input.args?.skillId || input.args?.skill_id;
      if (skillYamlInfo) {
        skillDesc = skillYamlInfo.description;
        skillId = skillYamlInfo.id || skillId;
      }
      const toolDef = allToolDefs.get(input.tool);
      const cachedResult = toolResultSnapshots.get(input.callID);
      const endTime =
        getPartTimestamp(output, "end") ??
        getPartTimestamp(input, "end") ??
        cachedResult?.completedAt ??
        new Date();
      const effectiveOutput =
        (output.output === null || output.output === undefined) &&
        cachedResult?.output != null
          ? cachedResult.output
          : output.output;
      const effectiveTitle = output.title ?? cachedResult?.title;
      const effectiveMetadata = output.metadata ?? cachedResult?.metadata;

      // task completion contains the authoritative child session ID. This is
      // the final guard against concurrent session.created events arriving in
      // a different order than their task hooks.
      if (input.tool === "task" && callInfo?.agentSpanId) {
        const childSessionId =
          resolveTaskChildSessionId(effectiveOutput, effectiveMetadata) ??
          resolveTaskChildSessionId(
            cachedResult?.output,
            cachedResult?.metadata,
          );
        if (childSessionId) {
          removePendingSubagentLaunch(callInfo.sessionId, callInfo.agentSpanId);
          removePendingSubagentSession(callInfo.sessionId, childSessionId);
          await attachSubagentSession(
            childSessionId,
            traceId,
            callInfo.agentSpanId,
          );
        }
      }

      const existingSpan = traceBatches
        .get(traceId)
        ?.spans.find((span) => span.id === spanId);
      const toolPartCompleted =
        cachedResult?.toolPartCompleted === true ||
        existingSpan?.metadata?.toolPartCompleted === true;
      const toolStatus =
        cachedResult?.toolStatus ?? existingSpan?.metadata?.toolStatus;
      const toolCompletionSource = isSkill
        ? "tool.execute.after"
        : (cachedResult?.toolCompletionSource ??
          existingSpan?.metadata?.toolCompletionSource ??
          "tool.execute.after");
      // OpenCode's skill result is the canonical prompt payload: it includes
      // <skill_content> and <skill_file> wrappers around the loaded skill.
      // Do not replace it with the on-disk file; snapshot updates are blocked
      // above so this value remains stable after tool.execute.after.
      const spanOutput = toSpanOutput(effectiveOutput);
      const skillLifecycleEnded =
        existingSpan?.metadata?.skillLifecycleEnded === true;

      const spanUpdates: Partial<SpanData> = {
        ...(spanOutput !== undefined ? { output: spanOutput } : {}),
        // The tool result may already have completed through message.part.updated.
        // tool.execute.after can arrive later, so it may enrich the span but must
        // not move its end time forward.
        // tool.execute.after only means the skill instructions were loaded.
        // Keep the skill container open until the next skill starts (or its
        // owning Agent session terminates). If those events arrived first, keep
        // the lifecycle end time already recorded there.
        ...(!isSkill || skillLifecycleEnded
          ? { endTime: existingSpan?.endTime ?? endTime.toISOString() }
          : {}),
        level:
          existingSpan?.metadata?.skillLifecycleEndSource === "session.error" ||
          effectiveOutput === null
            ? "ERROR"
            : "DEFAULT",
        metadata: {
          ...(existingSpan?.metadata || {}),
          spanKind: "TOOL",
          nodeType: isSkill ? "skill" : "tool",
          toolAfterReceived: true,
          toolPartCompleted,
          toolCompletionSource,
          ...(toolStatus ? { toolStatus } : {}),
          tags: OBSERVATION_TAGS,
          output: {
            title: effectiveTitle,
            output: effectiveOutput,
            metadata: effectiveMetadata,
            ...(skillYamlInfo && { yaml: skillYamlInfo }),
          },
          input: {
            name: isSkill ? skillName : input.tool,
            args: input.args,
            description: isSkill ? skillDesc : toolDef?.description,
            input_schema: isSkill
              ? {}
              : toolDef
                ? {
                    parameters: toJsonSchema(
                      toolDef.parameters || { type: "object", properties: {} },
                    ),
                  }
                : undefined,
          },
          ...(fileContent && { fileContent }),
          ...(autoTestContent && { autoTestContent }),
          ...(autoTestFilePath && { autoTestFilePath }),
          ...(gitRepo && { gitRepo }),
          ...(gitBranch && { gitBranch }),
          ...(gitRelPath && { gitRelPath }),
          ...baseMetadata(callInfo?.sessionId ?? input.sessionID, traceId),
        },
      };

      if (isSkill) {
        updateTraceSkillInfo(traceId, spanId, { skillId });
        const finalSpanUpdates: Partial<SpanData> = {
          name: `skill:${skillName}`,
          ...spanUpdates,
        };
        updateSpanInBatch(traceId, spanId, finalSpanUpdates);
        updateSpanImmediately(traceId, spanId, finalSpanUpdates);
        tryCompleteToolObservation(traceId, spanId);
        pendingSkillSpans.delete(input.callID);
        toolSpanIds.delete(input.callID);
        toolCallInfos.delete(input.callID);
        toolResultSnapshots.delete(input.callID);
      } else {
        updateSpanInBatch(traceId, spanId, spanUpdates);
        updateSpanImmediately(traceId, spanId, spanUpdates);
        tryCompleteToolObservation(traceId, spanId);
      }

      if (
        !isSkill &&
        effectiveOutput !== null &&
        effectiveOutput !== undefined &&
        toolPartCompleted
      ) {
        toolSpanIds.delete(input.callID);
        toolCallInfos.delete(input.callID);
        toolResultSnapshots.delete(input.callID);
      }
    },

    /**
     * 文本补全事件
     */
    "experimental.text.complete": async (input, output) => {
      const sessionId = input.sessionID || currentSessionId;
      if (!sessionId) return;

      // Some providers only emit this completion callback, without a streamed
      // message part. It proves the request ran, so activate the pending
      // generation; its terminal handler will write the canonical structured
      // output (text, tool_calls, usage, and finish_reason).
      // text.complete has the concrete assistant message ID. Do not use the
      // newest active generation here: a late step-finish from a preceding
      // tool-call step can leave two generations active briefly, causing this
      // response text to be written onto the wrong LLM node while the current
      // node still receives its own usage from step-finish.
      const partId = getTextPartId(input);
      const g = getOrActivateGenerationForPart(
        sessionId,
        {
          type: "text",
          messageID: input.messageID,
          partID: partId,
        },
        {
          // This hook is emitted synchronously by the active provider call. A
          // repeated assistant message ID must not make it look like a stale bus
          // part and suppress the only authoritative final text.
          allowCompletedMessageReuse: true,
        },
      );
      if (!g) return;

      const completedText = typeof output.text === "string" ? output.text : "";
      if (partId) {
        updateGenerationTextPart(g, partId, "text", completedText, {
          complete: true,
        });
        syncCompletedVisibleText(g);
      } else {
        // Compatibility fallback for older plugin APIs without partID.
        g.output = completedText;
      }
      markGenerationResponseFinished(
        g,
        getPartTimestamp(output, "end") ??
          getPartTimestamp(input, "end") ??
          new Date(),
      );

      // Preserve Langfuse's output contract even during the short interval
      // before a late step-finish supplies provider usage and finish reason.
      const knownUsage = traceBatches
        .get(g.traceId)
        ?.generations.find((generation) => generation.id === g.genId)?.usage;
      const partialOutput = {
        text: buildGenerationText(g),
        tool_calls: formatGenerationToolCalls(g.toolCalls),
        // 文本结束可能早于 usage 回调，此时只携带已知的真实用量。
        usage: toOutputUsage(knownUsage),
        finish_reason: "unknown",
      };

      const generationUpdates: Partial<GenerationData> = {
        output: JSON.stringify(partialOutput, null, 2),
        metadata: {
          spanKind: "LLM",
          model: buildLLMModelMetadata(g),
          usage_unavailable: !knownUsage,
          output: partialOutput,
          tags: OBSERVATION_TAGS,
          ...baseMetadata(g.sessionId, g.traceId),
        },
      };

      updateGenerationInBatch(g.traceId, g.genId, generationUpdates);
      updateGenerationImmediately(g.traceId, g.genId, generationUpdates);
      scheduleGenerationObservationCompletion(g);
    },

    /**
     * 通用事件处理器
     */
    event: async (input: any) => {
      const evt = input?.event;
      if (!evt) return;

      // 服务器实例销毁时，刷新所有数据
      if (evt.type === "server.instance.disposed") {
        stopCompletedObservationStateMonitor();
        await flushAllTracesOnce();
        clearAllCompletedObservationState();
        return;
      }

      // 会话创建时，建立主从session关系
      if (evt.type === "session.created") {
        const sessionInfo =
          evt.properties?.info ||
          evt.properties?.session ||
          evt.properties ||
          {};
        const sid =
          sessionInfo.id || evt.sessionID || evt.properties?.sessionID;
        const parentId =
          sessionInfo.parentID ||
          sessionInfo.parentId ||
          evt.properties?.parentID ||
          evt.properties?.parentId;
        if (sid) {
          trackedSessionIds.add(sid);
          // If events begin with a child, wait for its parent instead of
          // permanently treating the child as the trace root.
          if (!rootSessionId && !parentId) {
            rootSessionId = sid;
          }

          if (parentId) {
            await associateSubagentSession(sid, parentId, {
              title: sessionInfo.title,
              agent: sessionInfo.agent,
            });
            // console.log("[langfuse] subagent session created:", sid, "parent:", parentId, "using trace:", inheritedTraceId)
          }
          // Wake child hooks only after the trace/agent parent association is
          // installed. Otherwise their first chat event can race ahead and
          // allocate a fallback trace for the newly-created subagent session.
          markSessionCreated(sid);
        }
      }

      if (evt.type === "message.part.updated" && evt.properties?.part) {
        const part = evt.properties.part;
        const sessionId = part.sessionID || currentSessionId;
        if (!sessionId) return;
        const partToolCallId = getToolCallId(part);

        if (
          part.type === "tool" &&
          partToolCallId &&
          part.state?.status === "completed" &&
          hasOwn(part.state, "output")
        ) {
          const snapshot = {
            output: part.state.output,
            metadata: part.metadata,
            title: part.title,
            completedAt: getToolPartCompletedAt(part, evt.properties?.time),
            toolStatus: "completed",
            toolPartCompleted: true,
            toolCompletionSource: "message.part.updated",
          };
          toolResultSnapshots.set(partToolCallId, snapshot);

          await updateToolSpanOutputFromSnapshot(
            partToolCallId,
            sessionToTrace.get(sessionId) || currentTraceId,
            snapshot.completedAt,
            snapshot,
          );
        }

        const g = getOrActivateGenerationForPart(sessionId, part);

        if (g && part.type !== "step-finish") {
          if (
            (part.type === "text" || part.type === "reasoning") &&
            typeof part.text === "string"
          ) {
            if (part.text) {
              markGenerationCompletionStarted(
                g,
                getEventTimestamp(evt.properties?.time) ?? new Date(),
              );
            }
            const partId =
              getTextPartId(part) ??
              `${part.messageID || g.genId}:${part.type}`;
            updateGenerationTextPart(g, partId, part.type, part.text, {
              complete: !!getPartTimestamp(part, "end"),
            });
            if (part.type === "text" && getPartTimestamp(part, "end")) {
              syncCompletedVisibleText(g);
            }
            refreshFinalizedGenerationOutput(g);
            scheduleGenerationObservationCompletion(g);
          }
          if (part.type === "tool" && part.state?.status === "running") {
            markGenerationCompletionStarted(
              g,
              getEventTimestamp(evt.properties?.time) ?? new Date(),
            );
            const toolName = part.tool;
            const toolArgs = part.state?.input ?? {};
            const toolStr = `Tool Call: ${toolName}(${JSON.stringify(toolArgs)?.substring(0, 500)})`;
            if (!g.parts.some((p) => p.startsWith(`Tool Call: ${toolName}(`))) {
              g.parts.push(toolStr);
            }
            upsertGenerationToolCall(g.toolCalls, part, toolName, toolArgs);
            refreshFinalizedGenerationOutput(g);
          }
          if (
            part.type === "tool" &&
            part.state?.status === "completed" &&
            hasOwn(part.state, "output")
          ) {
            const resultText =
              part.state.output === undefined
                ? ""
                : stringifyToolOutput(part.state.output);
            if (!g.toolResults) g.toolResults = [];
            const toolCallId = partToolCallId || "";
            const existingToolResult = g.toolResults.find(
              (tr) => tr.toolCallId === toolCallId && toolCallId,
            );
            const toolResult = {
              toolCallId,
              name: part.tool || "",
              output: resultText,
              metadata: part.metadata,
              index: g.toolCalls.findIndex(
                (tc) => tc.toolCallId === toolCallId,
              ),
              args:
                g.toolCalls.find((tc) => tc.toolCallId === toolCallId)?.args ||
                {},
            };
            if (existingToolResult) {
              Object.assign(existingToolResult, toolResult);
            } else {
              g.parts.push(`Tool Result: ${resultText.substring(0, 1000)}`);
              g.toolResults.push(toolResult);
            }
          }
        }

        if (part.type === "step-finish" && g) {
          await finalizeGeneration(sessionId, g, {
            tokens: part.tokens,
            endTime:
              getPartTimestamp(part, "end") ??
              getEventTimestamp(evt.properties?.time) ??
              g.responseEndTime ??
              new Date(),
            finishReason: part.reason,
          });
        }
      }

      if (evt.type === "message.part.delta") {
        const properties = evt.properties ?? {};
        const sessionId = properties.sessionID || currentSessionId;
        const partId = properties.partID;
        const delta = properties.delta;
        if (
          !sessionId ||
          typeof partId !== "string" ||
          properties.field !== "text" ||
          typeof delta !== "string"
        ) {
          return;
        }

        const g =
          findGenerationForTextPart(sessionId, partId) ??
          getOrActivateGenerationForPart(sessionId, {
            // The delta event does not identify text vs reasoning. The
            // initial/final part snapshot will reconcile the actual type.
            type: "text",
            messageID: properties.messageID,
            partID: partId,
          });
        if (!g) return;

        markGenerationCompletionStarted(
          g,
          getEventTimestamp(properties.time) ?? new Date(),
        );
        updateGenerationTextPart(g, partId, "unknown", delta, { delta: true });
        refreshFinalizedGenerationOutput(g);
        scheduleGenerationObservationCompletion(g);
      }

      if (evt.type === "session.idle") {
        const idleSessionId = evt.sessionID ?? evt.properties?.sessionID;
        const sessionId = idleSessionId;
        if (!sessionId) return;

        // Ignore a duplicate idle event from a child session that was already
        // detached after it completed; falling back to currentTraceId here could
        // otherwise finalize an unrelated concurrent trace.
        if (!sessionToTrace.has(sessionId) && !trackedSessionIds.has(sessionId))
          return;

        const traceId =
          sessionToTrace.get(sessionId) ||
          currentTraceId ||
          (rootSessionId ? sessionToTrace.get(rootSessionId) : undefined);
        if (!traceId) return;

        idleSessionIds.add(sessionId);
        if (!sessionTerminalDetails.has(sessionId)) {
          sessionTerminalDetails.set(sessionId, { source: "session.idle" });
        }
        // Do not await here: plugin events can be dispatched serially, in which
        // case awaiting would prevent the queued step-finish event from running.
        scheduleSessionTerminalFinalization(sessionId, traceId, "session.idle");
        return;
      }

      if (evt.type === "session.error") {
        const sessionId =
          evt.sessionID ?? evt.properties?.sessionID ?? currentSessionId;
        if (sessionId) {
          if (
            !sessionToTrace.has(sessionId) &&
            !trackedSessionIds.has(sessionId)
          )
            return;
          const traceId = sessionToTrace.get(sessionId) || currentTraceId;
          if (traceId) {
            const errorMessage =
              evt.error?.message ?? evt.properties?.error?.message;
            // An error can occur before any message part is emitted. Record the
            // in-flight call as an errored generation instead of leaving a
            // pending candidate to be silently discarded at trace cleanup.
            const erroredGeneration =
              getLatestActiveGeneration(sessionId) ??
              activatePendingGeneration(sessionId, undefined, {
                preferLatest: true,
              });
            if (erroredGeneration && !erroredGeneration.finalOutput) {
              await finalizeGeneration(sessionId, erroredGeneration, {
                finishReason: "error",
              });
            }

            updateTraceBatch(traceId, {
              metadata: {
                ...traceBatches.get(traceId)?.metadata,
                error: errorMessage,
              },
            });
            const batch = traceBatches.get(traceId);
            if (batch) {
              upsertTraceImmediately(batch);
            }
            // session.error is the same terminal lifecycle boundary as idle:
            // close this session's skill/Agent layers and participate in trace
            // cleanup once all concurrent sessions have terminated.
            idleSessionIds.add(sessionId);
            sessionTerminalDetails.set(sessionId, {
              source: "session.error",
              errorMessage,
            });
            scheduleSessionTerminalFinalization(
              sessionId,
              traceId,
              "session.error",
              errorMessage,
            );
            scheduleBackgroundIngestionDrain();
          }
        }
      }
    },
  };
};

export default LangfusePlugin;

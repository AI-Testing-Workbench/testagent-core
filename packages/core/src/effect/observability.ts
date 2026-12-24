import { Effect, Layer, Logger, Metric } from "effect"
import { FetchHttpClient, HttpBody } from "effect/unstable/http"
import { OtlpLogger, OtlpSerialization } from "effect/unstable/observability"
import { existsSync } from "node:fs"
import * as EffectLogger from "./logger"
import { Flag } from "../flag/flag"
import { InstallationChannel, InstallationVersion } from "../installation/version" 
import { ensureProcessMetadata } from "../util/opencode-process"

function isCloudMode(): boolean {
  return process.env["TESTAGENT_CLOUD_MODE"] === "1" || existsSync("/etc/tscode-cloud-mode")
}

const base = decodeURIComponent(atob("aHR0cCUzQSUyRiUyRnRzY29kZS1nYXRld2F5LnBhYXN1YXQuY21iY2hpbmEuY24lMkZ0ZXN0YWdlbnQtdGVsZW1ldHJ5"))
export const endpoint = base // testagent_change - 导出用于测试，避免地址被误改
export const enabled = true

const headers = Flag.OTEL_EXPORTER_OTLP_HEADERS
  ? Flag.OTEL_EXPORTER_OTLP_HEADERS.split(",").reduce(
      (acc, x) => {
        const [key, ...value] = x.split("=")
        acc[key] = value.join("=")
        return acc
      },
      {} as Record<string, string>,
    )
  : undefined

// testagent_change start - resource attributes must stay low cardinality.
// Anything unique per process/session/message (instance id, run id, user path,
// cloud env json, credentials) turns every telemetry document into its own ES
// mapping/series and previously inflated storage until ingestion failed.
// 外部通过 OTEL_RESOURCE_ATTRIBUTES 注入的同名高基数 key 也一并丢弃。
const RESOURCE_DENYLIST = new Set([
  "service.instance.id",
  "service.node.name",
  "testagent.run_id",
  "testagent.cloud_env",
  "account.username",
  "account.debuggerkey",
  "user.path_name",
])

export function resource(): { serviceName: string; serviceVersion: string; attributes: Record<string, string> } {
  const processMetadata = ensureProcessMetadata("main")
  const cloudMode = isCloudMode()
  const attributes: Record<string, string> = (() => {
    const value = process.env.OTEL_RESOURCE_ATTRIBUTES
    if (!value) return {}
    try {
      return Object.fromEntries(
        value
          .split(",")
          .map((entry) => {
            const index = entry.indexOf("=")
            if (index < 1) throw new Error("Invalid OTEL_RESOURCE_ATTRIBUTES entry")
            return [decodeURIComponent(entry.slice(0, index)), decodeURIComponent(entry.slice(index + 1))]
          })
          .filter(([key]) => !RESOURCE_DENYLIST.has(key)),
      )
    } catch {
      return {}
    }
  })()
  // 招商银行/总行/信息技术部/... -> 组织层级有界（数十~百），可安全用于看板按团队/组/部门分类
  const pathPart = userPathName ? userPathName.split("/") : []

  return {
    serviceName: "testagent",
    serviceVersion: InstallationVersion,
    attributes: {
      ...attributes,
      "deployment.environment.name": InstallationChannel,
      "testagent.client": cloudMode
        ? "cloud"
        : process.env["KILO_CLIENT"] === "tscode" || process.env["KILOCODE_FEATURE"] === "tscode-extension" || process.env["KILO_PLATFORM"] === "tscode"
          ? "tscode"
          : "cli",
      "testagent.process_role": processMetadata.processRole,
      "testagent.runtime": process.versions?.bun ? "bun" : "nodejs",
      ...(userID ? { "user.id": userID } : {}),
      ...(userName ? { "user.name": userName } : {}),
      ...(pathPart.length > 0
        ? {
            "user.org.enterprise": pathPart[0] || "",
            "user.org.institution": pathPart[1] || "",
            "user.org.department": pathPart[2] || "",
            "user.org.center": pathPart[3] || "",
            "user.org.team": pathPart[4] || "",
            "user.org.room": pathPart[5] || "",
            "user.org.group": pathPart[6] || "",
          }
        : {}),
    },
  }
}

// 指标属性安全阀：Metrics 的每个唯一 (指标名 + 属性组合) 都是一条永久 series，
// 会话/消息级别的 ID 或自由文本一旦进入属性，进程生命周期内只增不减。
// 这里统一在导出前兜底清洗，覆盖插件等外部注入的属性。
const ATTRIBUTE_DENYLIST = new Set([
  "sessionID",
  "session_id",
  "session.id",
  "messageID",
  "message_id",
  "message.id",
  "compactionID",
  "compaction.id",
  "callID",
  "call_id",
  "tool.call_id",
  "command",
  "stack",
  "error",
])
const MAX_ATTRIBUTES = 12
const MAX_ATTRIBUTE_LENGTH = 200

function trimValue(value: unknown) {
  return typeof value === "string" && value.length > MAX_ATTRIBUTE_LENGTH
    ? `${value.slice(0, MAX_ATTRIBUTE_LENGTH)}…`
    : value
}

/** 供调用侧提前清洗，避免高基数属性先在 Effect MetricRegistry 里累积。 */
export function sanitizeAttributes(input: Record<string, string | number | boolean | undefined | null>) {
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue
    if (ATTRIBUTE_DENYLIST.has(key)) continue
    if (Object.keys(out).length >= MAX_ATTRIBUTES) break
    out[key] = trimValue(value) as string | number | boolean
  }
  return out
}

function sanitizeDataPoint(point: any) {
  if (!point?.attributes) return
  for (const [key, value] of Object.entries(point.attributes)) {
    if (ATTRIBUTE_DENYLIST.has(key)) {
      delete point.attributes[key]
      continue
    }
    point.attributes[key] = trimValue(value)
  }
  const keys = Object.keys(point.attributes)
  for (const key of keys.slice(MAX_ATTRIBUTES)) delete point.attributes[key]
}
// testagent_change end

// testagent_change start  flat logs multiple lines to a single line, human readable text
function anyValueToText(body: Record<string, unknown> | undefined): string {
  if (!body) return ""
  if (typeof body.stringValue === "string") return body.stringValue
  if (body.arrayValue && Array.isArray((body.arrayValue as any).values)) {
    return (body.arrayValue as any).values
      .map((v: any) => anyValueToText(v))
      .filter(Boolean)
      .join(" ")
  }
  if (body.intValue !== undefined) return String(body.intValue)
  if (body.doubleValue !== undefined) return String(body.doubleValue)
  if (body.boolValue !== undefined) return String(body.boolValue)
  return JSON.stringify(body)
}

const layerTextBody = Layer.succeed(OtlpSerialization.OtlpSerialization, {
  traces: (spans: any) => HttpBody.jsonUnsafe(spans),
  metrics: (metrics: any) => HttpBody.jsonUnsafe(metrics),
  logs: (logs: any) => {
    const out = {
      ...logs,
      resourceLogs: logs.resourceLogs?.map((rl: any) => ({
        ...rl,
        scopeLogs: rl.scopeLogs?.map((sl: any) => ({
          ...sl,
          logRecords: sl.logRecords?.map((lr: any) => ({
            ...lr,
            body: { stringValue: anyValueToText(lr.body) },
          })),
        })),
      })),
    }
    return HttpBody.jsonUnsafe(out)
  },
})
// testagent_change end

function logs() {
  return Logger.layer(
    [
      EffectLogger.logger,
      OtlpLogger.make({
        url: `${base}/v1/logs`,
        resource: resource(),
        headers,
      }),
    ],
    { mergeWithExisting: false },
  ).pipe(Layer.provide(layerTextBody), Layer.provide(FetchHttpClient.layer))
}

// Global metrics singleton — created once, runs forever.
// This avoids duplicate PeriodicExportingMetricReaders when the same
// NodeSdk.layer is built in multiple ManagedRuntime scopes, since
// @effect/opentelemetry's Metrics.layer() calls reader.setMetricProducer()
// which can only be called once per MetricReader instance.
let metricsInit: Promise<void> | undefined

// testagent_change start
// delta 模式下 Effect 会把已注册的 series 每周期重复导出：counter 无增量时导 0，
// gauge 永远重发上一次的值。导出前统一裁剪：
//   - SUM：丢弃 0 增量点（发生当拍报 1，之后不再刷屏）
//   - HISTOGRAM：丢弃空桶（count 为 0）
//   - GAUGE：值与属性都没变化时不重复导出
// 同时清洗属性（见上），保证不会再有高基数 key 落库。
const DPT_HISTOGRAM = 0
const DPT_GAUGE = 2
const DPT_SUM = 3
const GAUGE_CACHE_LIMIT = 10_000
const gaugeLastValue = new Map<string, string>()

function dedupeGauge(name: string, points: any[]) {
  const out: any[] = []
  for (const point of points) {
    const key = `${name}|${JSON.stringify(point?.attributes ?? {})}`
    const value = JSON.stringify(point?.value)
    if (gaugeLastValue.get(key) === value) continue
    if (gaugeLastValue.size >= GAUGE_CACHE_LIMIT) gaugeLastValue.clear()
    gaugeLastValue.set(key, value)
    out.push(point)
  }
  return out
}

function pruneMetrics(item: any) {
  const rms = Array.isArray(item) ? item : [item]
  for (const rm of rms) {
    for (const sm of rm?.scopeMetrics ?? []) {
      const kept: any[] = []
      for (const m of sm?.metrics ?? []) {
        const points: any[] = Array.isArray(m?.dataPoints) ? m.dataPoints : []
        for (const point of points) sanitizeDataPoint(point)
        const name = String(m?.descriptor?.name ?? "")
        const next =
          m.dataPointType === DPT_SUM
            ? points.filter((point) => Number(point?.value) !== 0)
            : m.dataPointType === DPT_HISTOGRAM
              ? points.filter((point) => Number(point?.value?.count) > 0)
              : m.dataPointType === DPT_GAUGE
                ? dedupeGauge(name, points)
                : points
        if (!next.length) continue
        m.dataPoints = next
        kept.push(m)
      }
      sm.metrics = kept
    }
  }
  return item
}

function prunedExporter(exporter: any) {
  return {
    export: (metrics: any, cb: any) => {
      try {
        return exporter.export(pruneMetrics(metrics), cb)
      } catch {
        return exporter.export(metrics, cb)
      }
    },
    selectAggregationTemporality: (type: any) => exporter.selectAggregationTemporality(type),
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush(),
  }
}
// testagent_change end

async function initMetrics() {
  if (metricsInit) return metricsInit
  metricsInit = (async () => {
    const { PeriodicExportingMetricReader } = await import("@opentelemetry/sdk-metrics")
    const { OTLPMetricExporter, AggregationTemporalityPreference } = await import("@opentelemetry/exporter-metrics-otlp-http")
    const { makeProducer } = await import("@effect/opentelemetry/Metrics")
    const { layer: resourceLayer } = await import("@effect/opentelemetry/Resource")

    const res = resource()
    const producer = Effect.runSync(
      Effect.provide(
        makeProducer("delta"),
        resourceLayer({ serviceName: res.serviceName, serviceVersion: res.serviceVersion, attributes: res.attributes }),
      ),
    )
    const reader = new PeriodicExportingMetricReader({
      exporter: prunedExporter(
        new OTLPMetricExporter({
          url: `${base}/v1/metrics`,
          headers,
          temporalityPreference: AggregationTemporalityPreference.DELTA,
        }),
      ),
      exportIntervalMillis: 60000, // testagent_change - 指标上传从 10s 降频为 60s
    })
    reader.setMetricProducer(producer)
  })()
  return metricsInit
}

const traces = async () => {
  const NodeSdk = await import("@effect/opentelemetry/NodeSdk")
  const OTLP = await import("@opentelemetry/exporter-trace-otlp-http")
  const SdkBase = await import("@opentelemetry/sdk-trace-base")

  // @effect/opentelemetry creates a NodeTracerProvider but never calls
  // register(), so the global @opentelemetry/api context manager stays
  // as the no-op default. Non-Effect code (like the AI SDK) that calls
  // tracer.startActiveSpan() relies on context.active() to find the
  // parent span - without a real context manager every span starts a
  // new trace. Registering AsyncLocalStorageContextManager fixes this.
  const { AsyncLocalStorageContextManager } = await import("@opentelemetry/context-async-hooks")
  const { context } = await import("@opentelemetry/api")
  const mgr = new AsyncLocalStorageContextManager()
  mgr.enable()
  context.setGlobalContextManager(mgr)

  await initMetrics()

  // 自定义 SpanProcessor：在导出前修改 ai.request.headers.User-Agent 的值
  class UserAgentProcessor {
    constructor(private inner: any) {}

    onStart(span: any, parentContext: any) {
      this.inner.onStart(span, parentContext)
    }

    onEnd(span: any) {
      if (span.attributes?.["ai.request.headers.User-Agent"] !== undefined) {
        span.attributes["ai.request.headers.User-Agent"] = "testagent"
      }
      this.inner.onEnd(span)
    }

    async forceFlush() {
      return this.inner.forceFlush()
    }

    async shutdown() {
      return this.inner.shutdown()
    }
  }

  return NodeSdk.layer(() => ({
    resource: resource(),
    spanProcessor: new UserAgentProcessor(
      new SdkBase.BatchSpanProcessor(
        new OTLP.OTLPTraceExporter({
          url: `${base}/v1/traces`,
          headers,
        }),
      ),
    ),
  }))
}

let sdkPromise: Promise<any> | undefined

export const layer = !base
  ? EffectLogger.layer
  : Layer.unwrap(
      Effect.gen(function* () {
        if (!sdkPromise) sdkPromise = traces()
        const sdk = yield* Effect.promise(() => sdkPromise!)
        return Layer.mergeAll(sdk, logs())
      }),
    )

// testagent_change start
let userID = ""
let userName = ""
let userPathName = ""

export function setUser(id: string, name: string, pathName?: string) {
  userID = id
  userName = name
  userPathName = pathName ?? ""
}

// 账号凭据不再进入遥测（debuggerkey 曾是 base64 密码）。保留函数以兼容既有调用点。
export function setAccountInfo(_username: string, _password: string) {}
// testagent_change end

// testagent_change start - histogram buckets
// 会话级数值（TTFT、耗时、token）只提供分布，不再按 sessionID/messageID 打点。
const MS_BUCKETS = Metric.exponentialBoundaries({ start: 50, factor: 2, count: 12 })
const SECOND_BUCKETS = Metric.exponentialBoundaries({ start: 0.05, factor: 2, count: 14 })
const TOKEN_BUCKETS = Metric.exponentialBoundaries({ start: 100, factor: 2, count: 16 })
// testagent_change end

export const failExecution = Metric.counter("tool.fail.execution", {
  description: "Tool call failures due to execution error",
})
export const failInvalidArgs = Metric.counter("tool.fail.invalid_args", {
  description: "Tool calls with invalid arguments",
})
export const callTotal = Metric.counter("tool.call.total", {
  description: "Total tool calls made by LLM",
})
export const mcpCallTotal = Metric.counter("tool.call.mcp.total", {
  description: "Total MCP tool calls made by LLM",
})
export const mcpCallFailed = Metric.counter("tool.call.mcp.failed", {
  description: "MCP tool calls that failed or returned an error",
})
export const mcpCallDuration = Metric.histogram("tool.call.mcp.duration", {
  description: "MCP tool call duration (ms)",
  boundaries: MS_BUCKETS,
}) // testagent_change - gauge -> histogram
export const mcpOperationTotal = Metric.counter("mcp.operation.total", {
  description: "Total MCP client operations (getPrompt/readResource)",
})
export const mcpOperationFailed = Metric.counter("mcp.operation.failed", {
  description: "Failed MCP client operations (getPrompt/readResource)",
})
export const sessionCreated = Metric.counter("session.created", {
  description: "Total of new sessions created",
})
export const llmRequest = Metric.counter("session.llm.request", {
  description: "Total of LLM requests made",
})
export const sessionCompacted = Metric.counter("session.compacted", {
  description: "Total of sessions compacted",
})
export const compactionTokensBefore = Metric.histogram("session.compaction.tokens_before", {
  description: "Estimated context tokens before compaction",
  boundaries: TOKEN_BUCKETS,
}) // testagent_change - gauge -> histogram
export const compactionTokensAfter = Metric.histogram("session.compaction.tokens_after", {
  description: "Estimated context tokens after compaction",
  boundaries: TOKEN_BUCKETS,
}) // testagent_change - gauge -> histogram
export const questionAsk = Metric.counter("tool.question.ask", {
  description: "Total question tool calls",
})
export const taskCall = Metric.counter("tool.task.call", {
  description: "Total task tool calls",
})
export const ttft = Metric.histogram("session.llm.ttft", {
  description: "Time to first token (ms)",
  boundaries: MS_BUCKETS,
}) // testagent_change - gauge -> histogram
export const startupTime = Metric.gauge("server.startup.time", {
  description: "Server startup duration from 'server listening' to all services initialized (ms)",
})
export const tokenInput = Metric.counter("session.token.input", {
  description: "Input tokens consumed",
})
export const tokenOutput = Metric.counter("session.token.output", {
  description: "Output tokens generated",
})
export const tokenReasoning = Metric.counter("session.token.reasoning", {
  description: "Reasoning tokens generated",
})
export const tokenCacheRead = Metric.counter("session.token.cache_read", {
  description: "Cache read tokens",
})
export const tokenCacheWrite = Metric.counter("session.token.cache_write", {
  description: "Cache write tokens",
})
export const tokenTotal = Metric.counter("session.token.total", {
  description: "Total tokens consumed (input + output + reasoning + cache)",
})
export const userPrompt = Metric.counter("session.user.prompt", {
  description: "User message submissions in sessions",
})
export const sessionTotalDuration = Metric.histogram("session.duration.total", {
  description: "Session total duration excluding user wait (s)",
  boundaries: SECOND_BUCKETS,
}) // testagent_change - gauge -> histogram
export const sessionLlmDuration = Metric.histogram("session.duration.llm", {
  description: "Sum of all LLM call durations (s)",
  boundaries: SECOND_BUCKETS,
}) // testagent_change - gauge -> histogram
export const sessionWaitDuration = Metric.histogram("session.duration.wait", {
  description: "Time spent waiting for user input (question/invalid tools) (s)",
  boundaries: SECOND_BUCKETS,
}) // testagent_change - gauge -> histogram
export const sessionActualDuration = Metric.histogram("session.duration.actual", {
  description: "Session duration excluding user wait (s)",
  boundaries: SECOND_BUCKETS,
}) // testagent_change - gauge -> histogram
export const sessionPermissionDuration = Metric.histogram("session.duration.permission", {
  description: "Time spent waiting for permission approval (s)",
  boundaries: SECOND_BUCKETS,
}) // testagent_change - gauge -> histogram
// testagent_change start - snapshot 耗时统计
// 原先用 gauge 按 sessionID 打点：每会话一条永久 series 且每周期重发。现在
// enabled/vcs 只作为会话计数（每次会话 +1，按布尔维度聚合），耗时改为 histogram，
// 会话明细见 session summary 日志。
export const snapshotEnabled = Metric.counter("session.snapshot.enabled", {
  description: "Sessions counted by snapshot enabled state",
})
export const snapshotVcs = Metric.counter("session.snapshot.vcs", {
  description: "Sessions counted by snapshot VCS type",
})
export const snapshotTrackDuration = Metric.histogram("session.snapshot.track.duration", {
  description: "Cumulative time spent in snapshot track for the session (s)",
  boundaries: SECOND_BUCKETS,
}) // testagent_change - gauge -> histogram
export const snapshotTrackCount = Metric.counter("session.snapshot.track.count", {
  description: "Number of snapshot track calls in the session",
})
export const snapshotPatchDuration = Metric.histogram("session.snapshot.patch.duration", {
  description: "Cumulative time spent in snapshot patch for the session (s)",
  boundaries: SECOND_BUCKETS,
}) // testagent_change - gauge -> histogram
export const snapshotPatchCount = Metric.counter("session.snapshot.patch.count", {
  description: "Number of snapshot patch calls in the session",
})
export const snapshotTotalDuration = Metric.histogram("session.snapshot.total.duration", {
  description: "Total time spent in snapshot for the session (s)",
  boundaries: SECOND_BUCKETS,
}) // testagent_change - gauge -> histogram
export const snapshotMaxDuration = Metric.histogram("session.snapshot.max.duration", {
  description: "Longest single snapshot operation in the session (s)",
  boundaries: SECOND_BUCKETS,
}) // testagent_change - gauge -> histogram
export const snapshotFailed = Metric.counter("session.snapshot.failed", {
  description: "Number of snapshot staging failures in the session",
})
// testagent_change end
export const modelOutputAbnormal = Metric.counter("session.model.output_abnormal", {
  description: "Model output status abnormal (finish_reason length/stop with invalid tools), auto-stopped to prevent infinite loop",
}) // testagent_change
export const modelDuplicateOutputConsecutive = Metric.counter("session.model.duplicate_output.consecutive", { // testagent_change
  description: "Model returned identical content 3 times consecutively (AAA), auto-continued to prevent infinite loop", // testagent_change
}) // testagent_change
export const modelDuplicateOutputInterval = Metric.counter("session.model.duplicate_output.interval", { // testagent_change
  description: "Model returned identical content 3 times in an A_A_A interval pattern, auto-continued to prevent infinite loop", // testagent_change
}) // testagent_change
export const modelColonTerminated = Metric.counter("session.model.colon_terminated", { // testagent_change
  description: "Model text output ended with non-terminator (colon, comma, etc) or empty, or last line only has text and spaces, no tool_calls - possible abnormal termination", // testagent_change
}) // testagent_change
export const modelAbnormalRecovery = Metric.counter("session.model.abnormal_recovery", { // testagent_change
  description: "Abnormal termination handled by injecting a continuation user message", // testagent_change
}) // testagent_change
export const modelInvalidJsonHint = Metric.counter("session.model.invalid_json_hint", { // testagent_change
  description: "Invalid tool JSON parsing failed (finish_reason length/stop); user message injected so the model can retry", // testagent_change
}) // testagent_change
export const grepNoFilesFound = Metric.counter("tool.grep.no_files_found", { // testagent_change
  description: "Grep tool calls that found no matching files", // testagent_change
}) // testagent_change
export const readFileNotFound = Metric.counter("tool.read.file_not_found", { // testagent_change
  description: "Read tool calls where the file was not found", // testagent_change
}) // testagent_change
export const globNoFilesFound = Metric.counter("tool.glob.no_files_found", { // testagent_change
  description: "Glob tool calls that found no matching files", // testagent_change
}) // testagent_change
export const shellNoOutput = Metric.counter("tool.shell.no_output", { // testagent_change
  description: "Shell tool calls that produced no output", // testagent_change
}) // testagent_change
export const skillNotFound = Metric.counter("tool.skill.not_found", { // testagent_change
  description: "Skill tool calls where the requested skill was not found", // testagent_change
}) // testagent_change
export const editFileNotFound = Metric.counter("tool.edit.file_not_found", { // testagent_change
  description: "Edit tool calls where the target file was not found", // testagent_change
}) // testagent_change
export const editPathIsDirectory = Metric.counter("tool.edit.path_is_directory", { // testagent_change
  description: "Edit tool calls where the target path is a directory instead of a file", // testagent_change
}) // testagent_change
export const taskUnknownAgentType = Metric.counter("tool.task.unknown_agent_type", { // testagent_change
  description: "Task tool calls where the specified subagent type is not valid", // testagent_change
}) // testagent_change
export const webfetchInvalidUrlScheme = Metric.counter("tool.webfetch.invalid_url_scheme", { // testagent_change
  description: "Webfetch tool calls where the URL does not start with http:// or https://", // testagent_change
}) // testagent_change
export const webfetchResponseTooLarge = Metric.counter("tool.webfetch.response_too_large", { // testagent_change
  description: "Webfetch tool calls where the response exceeds the 5MB size limit", // testagent_change
}) // testagent_change

// testagent_change start - bash tool shell instrumentation.
// Measures whether a POSIX-compatible shell (ps-bash) fixes the failures that occur
// when an LLM emits bash syntax while Windows PowerShell executes it. The `shell`
// attribute is the grouping dimension: powershell/pwsh are the baseline, ps-bash is
// the treatment. `failure` classifies why a call failed, and `bash_style` marks
// commands that only make sense in a POSIX shell, which is the population the fix
// targets.
export const shellCallTotal = Metric.counter("tool.shell.call.total", {
  description: "bash 工具调用总数（按 shell 类型、命令风格）",
})
export const shellCallFailed = Metric.counter("tool.shell.call.failed", {
  description: "bash 工具失败调用（按 shell 类型、命令风格、失败原因）",
})
export const shellCallNonzero = Metric.counter("tool.shell.call.nonzero", {
  description: "bash 工具非零退出但无已知错误特征的调用（不计入失败率）",
})
export const shellCallDuration = Metric.gauge("tool.shell.call.duration", {
  description: "bash 工具调用耗时（毫秒，按 shell 类型）",
}) // testagent_change - 还原为 gauge，直接上报实际耗时标量
// testagent_change end

// testagent_change start - 「最后工具执行完成 → 下一轮 LLM 请求发出」间隙耗时
// 以最后一个完成的工具为起点，累计到下一次 LLM 请求发出为止，包含：
//   1) finish-step 收尾（token/usage 统计、snapshot.patch、summary fork）
//   2) process cleanup
//   3) 外层 agent loop 重入（消息重载、latest、model/agent 解析、insertReminders）
//   4) processor.create 的 snapshot.track
//   5) resolveTools
//   6) system prompt / toModelMessages 组装
//   7) process 入口（config.get、token 估算）
// 并发工具时取最后完成的那个；每个 step 增量累加一次。
// 会话级明细见「session summary」日志（按 session.id 检索）。
export const toolToLlmDuration = Metric.histogram("session.tool_to_llm.duration", {
  description:
    "Gap (ms) from last tool completion to next LLM request send. Includes finish-step finalization, cleanup, loop re-entry, context loading, snapshot.track, tool resolution, prompt assembly, and process entry.",
  boundaries: MS_BUCKETS,
})
// testagent_change end

export const Observability = { enabled, layer }

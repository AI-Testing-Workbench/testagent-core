import { afterEach, describe, expect, test } from "bun:test"
import { endpoint, resource, sanitizeAttributes, setUser } from "@opencode-ai/core/effect/observability"

const otelResourceAttributes = process.env.OTEL_RESOURCE_ATTRIBUTES
const kiloClient = process.env.KILO_CLIENT // testagent_change
const testagentCloudMode = process.env.TESTAGENT_CLOUD_MODE // testagent_change
const testagentCloudTestValue = process.env.TESTAGENT_CLOUD_TEST_VALUE // testagent_change
const testagentPathName = process.env.TESTAGENT_PATH_NAME // testagent_change

afterEach(() => {
  if (otelResourceAttributes === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES
  else process.env.OTEL_RESOURCE_ATTRIBUTES = otelResourceAttributes

  if (kiloClient === undefined) delete process.env.KILO_CLIENT // testagent_change
  else process.env.KILO_CLIENT = kiloClient // testagent_change

  // testagent_change start - restore cloud resource test environment
  if (testagentCloudMode === undefined) delete process.env.TESTAGENT_CLOUD_MODE
  else process.env.TESTAGENT_CLOUD_MODE = testagentCloudMode
  if (testagentCloudTestValue === undefined) delete process.env.TESTAGENT_CLOUD_TEST_VALUE
  else process.env.TESTAGENT_CLOUD_TEST_VALUE = testagentCloudTestValue
  if (testagentPathName === undefined) delete process.env.TESTAGENT_PATH_NAME
  else process.env.TESTAGENT_PATH_NAME = testagentPathName
  // testagent_change end
})

describe("resource", () => {
  test("parses and decodes OTEL resource attributes", () => {
    process.env.OTEL_RESOURCE_ATTRIBUTES =
      "service.namespace=anomalyco,team=platform%2Cobservability,label=hello%3Dworld,key%2Fname=value%20here"

    expect(resource().attributes).toMatchObject({
      "service.namespace": "anomalyco",
      team: "platform,observability",
      label: "hello=world",
      "key/name": "value here",
    })
  })

  test("drops OTEL resource attributes when any entry is invalid", () => {
    process.env.OTEL_RESOURCE_ATTRIBUTES = "service.namespace=anomalyco,broken"

    expect(resource().attributes["service.namespace"]).toBeUndefined()
    expect(resource().attributes["testagent.client"]).toBeDefined() // testagent_change
  })

  test("keeps built-in attributes when env values conflict", () => {
    process.env.KILO_CLIENT = "cli" // testagent_change
    process.env.OTEL_RESOURCE_ATTRIBUTES =
      "testagent.client=web,service.instance.id=override,service.namespace=anomalyco" // testagent_change

    expect(resource().attributes).toMatchObject({
      "testagent.client": "cli", // testagent_change
      "service.namespace": "anomalyco",
    })
    expect(resource().attributes["service.instance.id"]).not.toBe("override")
  })

  // testagent_change start - resource 必须是低基数：进程/运行/用户敏感字段不再上报
  test("never exports credentials, cloud env or per-process identifiers", () => {
    process.env.TESTAGENT_CLOUD_MODE = "1"
    process.env.TESTAGENT_CLOUD_TEST_VALUE = "test-value"

    const attributes = resource().attributes
    expect(attributes["testagent.cloud_env"]).toBeUndefined()
    expect(attributes["account.debuggerkey"]).toBeUndefined()
    expect(attributes["account.username"]).toBeUndefined()
    expect(attributes["user.name"]).toBeUndefined()
    expect(attributes["user.path_name"]).toBeUndefined()
    expect(attributes["service.instance.id"]).toBeUndefined()
    expect(attributes["testagent.run_id"]).toBeUndefined()
  })

  test("exports the full bounded org hierarchy for dashboard grouping", () => {
    setUser("IT011794", "邱文斌", "招商银行/总行/信息技术部/测试中心/测试技术团队/自动化测试室/自动化测试一组")

    expect(resource().attributes["user.id"]).toBe("IT011794")
    expect(resource().attributes["user.name"]).toBe("邱文斌")
    expect(resource().attributes["user.org.enterprise"]).toBe("招商银行")
    expect(resource().attributes["user.org.institution"]).toBe("总行")
    expect(resource().attributes["user.org.department"]).toBe("信息技术部")
    expect(resource().attributes["user.org.center"]).toBe("测试中心")
    expect(resource().attributes["user.org.team"]).toBe("测试技术团队")
    expect(resource().attributes["user.org.room"]).toBe("自动化测试室")
    expect(resource().attributes["user.org.group"]).toBe("自动化测试一组")

    setUser("", "", "")
  })
  // testagent_change end
})

// testagent_change start - 指标属性白名单
describe("endpoint", () => {
  test("points to the telemetry gateway", () => {
    expect(endpoint).toBe("http://tscode-gateway.paasuat.cmbchina.cn/testagent-telemetry")
  })
})

describe("sanitizeAttributes", () => {
  test("drops free text but keeps session dimensions for aggregation", () => {
    expect(
      sanitizeAttributes({
        modelID: "gpt-5",
        sessionID: "ses_1",
        session_id: "ses_1",
        messageID: "msg_1",
        compactionID: "cmp_1",
        command: "ls -la",
        failure: "非零退出",
      }),
    ).toEqual({
      modelID: "gpt-5",
      sessionID: "ses_1",
      session_id: "ses_1",
      messageID: "msg_1",
      compactionID: "cmp_1",
      failure: "非零退出",
    })
  })

  test("truncates long values and caps attribute count", () => {
    const attributes = sanitizeAttributes({
      a: "x".repeat(500),
      b: "1",
      c: "2",
      d: "3",
      e: "4",
      f: "5",
      g: "6",
      h: "7",
      i: "8",
      j: "9",
      k: "10",
      l: "11",
      m: "12",
      n: "13",
    })

    expect(String(attributes.a).length).toBeLessThanOrEqual(201)
    expect(Object.keys(attributes).length).toBe(12)
  })
})
// testagent_change end

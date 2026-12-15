import { describe, expect, test } from "bun:test"
import { resolveTaskOverride, type TaskOverrideEntry } from "@/tool/task"
import { isUnattendedOverrideEntry } from "@/session/prompt"
import { Permission } from "@/permission"

/**
 * 无人值守权限缺口修复守护测试（设计文档 2026-12-14 §五）
 *
 * 跨仓契约：testflow 侧 UNATTENDED_ALL_ALLOW_RULES（packages/testflow/src/lib/agent-override.ts）
 * 与其守护测试（test/core/cli/run/unattended.test.ts）互为镜像。本测试锁三件事：
 * - F2 resolveTaskOverride：extra 优先 / 父条目 permission-only 回退 / 无源不动；
 * - F3 isUnattendedOverrideEntry：通配条目识别 / 用户配置不误判 / 降级条目仍识别；
 * - 删除词表契约：本文件镜像表与 testflow 权威表一一对应（kilo 侧 evaluate.ts
 *   deleteCommandPrefixes 增删关键词时，两侧守护测试须同步——镜像在此，权威在 testflow）。
 */

// 与 packages/testflow/src/lib/agent-override.ts UNATTENDED_ALL_ALLOW_RULES 逐条镜像
// （kilo evaluate.ts 删除加固分支的判定基准）
const MIRROR_UNATTENDED_ALL_ALLOW_RULES: Permission.Ruleset = [
  { action: "allow", permission: "*", pattern: "*" },
  ...["rm", "rmdir", "del", "erase", "remove-item", "rd", "delete", "unlink", "remove", "uninstall"].map(
    (kw) => ({ action: "allow" as const, permission: "bash" as const, pattern: kw }),
  ),
]

const unattendedEntry: TaskOverrideEntry = { permission: MIRROR_UNATTENDED_ALL_ALLOW_RULES }

describe("F2 resolveTaskOverride（自发派生回退继承）", () => {
  const subConfig: TaskOverrideEntry = {
    prompt: "sub-agent-persona",
    permission: [{ action: "ask", permission: "bash", pattern: "*" }],
    temperature: 0.5,
  }
  const barePerm: TaskOverrideEntry = { permission: MIRROR_UNATTENDED_ALL_ALLOW_RULES }

  test("extraOverride 存在 → 原样优先（设计内 subtask part 路径，含 prompt 继承）", () => {
    expect(resolveTaskOverride(subConfig, unattendedEntry)).toBe(subConfig)
    expect(resolveTaskOverride(subConfig, undefined)).toBe(subConfig)
  })

  test("extraOverride 缺失 + 父条目带 permission → 仅继承 permission（不带 prompt/数值，防人格串台）", () => {
    expect(resolveTaskOverride(undefined, unattendedEntry)).toEqual(barePerm)
    // 即使父条目带 prompt（未降级的原生条目），也只取 permission
    const parentWithPrompt: TaskOverrideEntry = {
      prompt: "x",
      permission: MIRROR_UNATTENDED_ALL_ALLOW_RULES,
    }
    expect(resolveTaskOverride(undefined, parentWithPrompt)).toEqual(barePerm)
  })

  test("extraOverride 缺失 + 父条目无 permission（纯 prompt 条目）→ undefined（不动子会话基线）", () => {
    expect(resolveTaskOverride(undefined, { prompt: "only-prompt" })).toBeUndefined()
    expect(resolveTaskOverride(undefined, undefined)).toBeUndefined()
  })

  test("父条目空 permission 数组 → undefined", () => {
    expect(resolveTaskOverride(undefined, { permission: [] })).toBeUndefined()
  })
})

describe("F3 isUnattendedOverrideEntry（消费降级判定）", () => {
  test("无人值守条目（含通配 allow）→ 识别", () => {
    expect(isUnattendedOverrideEntry(unattendedEntry)).toBe(true)
    // 降级后的 permission-only 条目仍识别（二次派发/汇总步可读）
    expect(isUnattendedOverrideEntry({ permission: MIRROR_UNATTENDED_ALL_ALLOW_RULES })).toBe(true)
  })

  test("有值守用户配置条目（无通配 allow-all）→ 不识别（维持一次性清除）", () => {
    expect(isUnattendedOverrideEntry({ permission: [{ action: "ask", permission: "bash", pattern: "*" }] })).toBe(
      false,
    )
    expect(
      isUnattendedOverrideEntry({ permission: [{ action: "deny", permission: "webfetch", pattern: "*" }] }),
    ).toBe(false)
    expect(isUnattendedOverrideEntry({ prompt: "p" })).toBe(false)
    expect(isUnattendedOverrideEntry(undefined)).toBe(false)
  })

  test("边界情形：用户配置字面通配 allow 被识别（设计 §四 已接受并标注）", () => {
    expect(isUnattendedOverrideEntry({ permission: [{ action: "allow", permission: "*", pattern: "*" }] })).toBe(true)
  })
})

describe("删除词表双向契约（D4，与 testflow UNATTENDED_ALL_ALLOW_RULES 镜像）", () => {
  test("镜像表 = 通配 allow + 10 条 bash 裸关键词（形状守护）", () => {
    // 本镜像表必须与 testflow 侧 UNATTENDED_ALL_ALLOW_RULES（agent-override.ts）逐条一致；
    // 任何一侧增删关键词，两侧守护测试同步改（kilo evaluate.ts deleteCommandPrefixes 联动）
    const keywords = MIRROR_UNATTENDED_ALL_ALLOW_RULES.filter((r) => r.permission === "bash").map((r) => r.pattern)
    expect(keywords).toEqual([
      "rm",
      "rmdir",
      "del",
      "erase",
      "remove-item",
      "rd",
      "delete",
      "unlink",
      "remove",
      "uninstall",
    ])
    for (const rule of MIRROR_UNATTENDED_ALL_ALLOW_RULES) {
      if (rule.permission === "bash") {
        // 裸关键词（"rm *" 形式在加固分支无效）
        expect(rule.pattern).toMatch(/^[a-z-]+$/)
        expect(rule.action).toBe("allow")
      }
    }
  })
})

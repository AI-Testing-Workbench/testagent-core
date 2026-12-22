// testagent_change - new file
/**
 * 受约束应答选择的探针脚本
 *
 * 用途：验证提示词质量与模型输出格式的稳定性 —— 这两件事纯函数单测覆盖不到。
 *
 * 跑法（在 packages/opencode 目录下）：
 *   bun run script/question-answerer-probe.ts
 *
 * 分三段输出：
 *   1. 送进模型的提示词全文
 *   2. 模型的原始输出
 *   3. 解析出的判定
 *
 * 若第 2 段报鉴权或 provider 错误，说明本机没有可用的模型凭据，
 * 这时第 1 段仍可打印，用于人工审提示词。
 */

import {
  buildUserPrompt,
  judgeOnce,
  parseVerdicts,
  type AnswerCandidate,
  type AnswerQuestion,
} from "../src/testagent/question-answerer"
import { WithInstance } from "../src/project/with-instance"
import { opencodeConfig } from "@opencode-ai/core/global"

const candidates: AnswerCandidate[] = [
  {
    id: "1",
    header: "用例命名规范",
    question: "测试用例文件应该怎么命名？",
    answer: "snake_case，全小写加下划线，例如 test_login_ok",
    note: "与 tests/ 目录下既有文件的风格保持一致",
  },
  {
    id: "2",
    header: "是否需要执行集成测试",
    question: "本阶段要不要跑集成测试？",
    answer: "不需要。本阶段只产出测试用例设计，不执行",
    note: "执行由「用例执行」阶段负责",
  },
  {
    id: "3",
    header: "需求文档位置",
    answer: "输入文档/需求说明.docx",
  },
]

const questions: AnswerQuestion[] = [
  {
    question: "用例命名规范用哪种？",
    header: "用例命名规范",
    options: [
      { label: "test_login_ok", description: "snake_case 风格，全小写加下划线" },
      { label: "TC_LOGIN_01", description: "全大写加下划线，前缀 TC" },
    ],
  },
  {
    question: "本阶段需要执行集成测试吗？",
    header: "是否需要执行集成测试",
  },
  {
    // 故意留一个知识库里没有的问题：应当判为未命中
    question: "性能测试的并发数应该设成多少？",
    header: "性能测试并发数",
  },
]

const prompt = buildUserPrompt(candidates, questions)

console.log("=".repeat(72))
console.log("① 送进模型的提示词")
console.log("=".repeat(72))
console.log(prompt)
console.log()

let raw = ""
try {
  // 判定要走 provider，需要实例上下文（配置、鉴权、模型列表）—— CLI 用的就是这套
  raw = await WithInstance.provide({
    directory: process.cwd(),
    fn: async () => await judgeOnce({ candidates, questions }),
  })
  console.log("=".repeat(72))
  console.log("② 模型原始输出")
  console.log("=".repeat(72))
  console.log(raw)
  console.log()
} catch (error) {
  console.log("=".repeat(72))
  console.log("② 模型调用失败（上面只是提示词，无法验证输出格式）")
  console.log("=".repeat(72))
  console.log(error instanceof Error ? error.message : String(error))
  const issues = (error as any)?.issues ?? (error as any)?.data?.issues
  if (Array.isArray(issues)) {
    console.log("")
    for (const issue of issues.slice(0, 8)) {
      console.log(`  · ${(issue?.path ?? []).join(".") || "(顶层)"}：${String(issue?.message).slice(0, 200)}`)
    }
    console.log("")
    console.log("  提示：schema 不认的顶层键会让整份配置加载失败。")
    console.log(`  全局配置文件：${opencodeConfig}`)
  }
  console.log()
}

console.log("=".repeat(72))
console.log("③ 解析出的判定")
console.log("=".repeat(72))
if (raw) {
  const verdicts = parseVerdicts(raw, candidates, questions)
  for (const [index, verdict] of verdicts.entries()) {
    const label = `问题 ${index + 1}：${questions[index]?.question ?? ""}`
    console.log(label)
    if (verdict.kind === "selected") {
      console.log(`  选中 #${verdict.entryId}：${candidates.find((c) => c.id === verdict.entryId)?.answer ?? ""}`)
    } else {
      console.log(`  未命中：${verdict.reason}`)
    }
    if (verdict.reason) console.log(`  理由：${verdict.reason}`)
    console.log()
  }
}

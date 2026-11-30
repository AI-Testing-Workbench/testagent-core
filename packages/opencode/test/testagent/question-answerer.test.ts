// testagent_change - new file
import { describe, it, expect } from "bun:test"
import {
  buildUserPrompt,
  parseVerdicts,
  type AnswerCandidate,
  type AnswerQuestion,
} from "../../src/testagent/question-answerer"

const candidates: AnswerCandidate[] = [
  { id: "1", header: "命名规范", answer: "test_login_ok", note: "与 tests/ 目录风格一致" },
  { id: "2", header: "是否需要跑集成测试", answer: "不需要", note: "执行由用例执行阶段负责" },
  { id: "3", header: "文档路径", answer: "输入文档/需求.docx" },
]

const questions: AnswerQuestion[] = [
  { question: "用例命名规范用哪种？", header: "命名规范", options: [{ label: "test_login_ok" }] },
  { question: "测试环境用哪套？", header: "环境" },
]

describe("question-answerer", () => {
  describe("parseVerdicts", () => {
    it("单题选中候选", () => {
      const verdicts = parseVerdicts(
        "[1] SELECTED: 1\n    REASON: 该依据规定了 snake_case 命名",
        candidates,
        [questions[0]],
      )
      expect(verdicts).toEqual([{ kind: "selected", entryId: "1", reason: "该依据规定了 snake_case 命名" }])
    })

    it("多题各选一条", () => {
      const verdicts = parseVerdicts(
        ["[1] SELECTED: 1", "    REASON: 命名相关", "[2] SELECTED: 3", "    REASON: 环境相关"].join("\n"),
        candidates,
        questions,
      )
      expect(verdicts).toEqual([
        { kind: "selected", entryId: "1", reason: "命名相关" },
        { kind: "selected", entryId: "3", reason: "环境相关" },
      ])
    })

    it("SELECTED: NONE 判为未命中并保留模型给的理由", () => {
      const verdicts = parseVerdicts(
        "[1] SELECTED: NONE\n    REASON: 没有任何依据说明测试环境的选择",
        candidates,
        [questions[0]],
      )
      expect(verdicts).toEqual([
        { kind: "none", reason: "没有任何依据说明测试环境的选择" },
      ])
    })

    it("编号越界判为未命中", () => {
      const verdicts = parseVerdicts("[1] SELECTED: 99\n    REASON: 编的", candidates, [questions[0]])
      expect(verdicts[0].kind).toBe("none")
      expect(verdicts[0].kind === "none" && verdicts[0].reason).toContain("99")
    })

    it("缺题只影响该题，其它题不受影响", () => {
      const verdicts = parseVerdicts("[2] SELECTED: 3\n    REASON: 只答了第二题", candidates, questions)
      expect(verdicts[0].kind).toBe("none")
      expect(verdicts[1]).toEqual({ kind: "selected", entryId: "3", reason: "只答了第二题" })
    })

    it("模型标注的问题序号优先于出现顺序", () => {
      const verdicts = parseVerdicts(
        ["[2] SELECTED: 3", "    REASON: 第二题", "[1] SELECTED: 1", "    REASON: 第一题"].join("\n"),
        candidates,
        questions,
      )
      expect(verdicts).toEqual([
        { kind: "selected", entryId: "1", reason: "第一题" },
        { kind: "selected", entryId: "3", reason: "第二题" },
      ])
    })

    it("模型没标序号时按出现顺序对应", () => {
      const verdicts = parseVerdicts(
        ["[1] SELECTED: 1", "    REASON: A", "[2] SELECTED: 2", "    REASON: B"].join("\n"),
        candidates,
        questions,
      )
      expect(verdicts.map((v) => (v.kind === "selected" ? v.entryId : "none"))).toEqual(["1", "2"])
    })

    it("模型没输出方括号时按宽松格式回退", () => {
      const verdicts = parseVerdicts("SELECTED: 2\nREASON: 宽松格式", candidates, [questions[0]])
      expect(verdicts).toEqual([{ kind: "selected", entryId: "2", reason: "宽松格式" }])
    })

    it("输出为空时全部判为未命中", () => {
      const verdicts = parseVerdicts("", candidates, questions)
      expect(verdicts).toHaveLength(2)
      expect(verdicts.every((v) => v.kind === "none")).toBe(true)
    })

    it("没有 REASON 行时理由为空但仍算选中", () => {
      const verdicts = parseVerdicts("[1] SELECTED: 1", candidates, [questions[0]])
      expect(verdicts).toEqual([{ kind: "selected", entryId: "1", reason: "" }])
    })

    it("候选集为空时任何编号都越界", () => {
      const verdicts = parseVerdicts("[1] SELECTED: 1", [], [questions[0]])
      expect(verdicts[0].kind).toBe("none")
    })

    it("问题数为零时返回空数组", () => {
      expect(parseVerdicts("[1] SELECTED: 1", candidates, [])).toEqual([])
    })
  })

  describe("buildUserPrompt", () => {
    it("包含全部候选条目", () => {
      const prompt = buildUserPrompt(candidates, [questions[0]])
      expect(prompt).toContain("依据：")
      expect(prompt).toContain("[1]")
      expect(prompt).toContain("header: 命名规范")
      expect(prompt).toContain("answer: test_login_ok")
      expect(prompt).toContain("note: 与 tests/ 目录风格一致")
    })

    it("缺少 header / note 的条目只渲染有值的字段", () => {
      const bare: AnswerCandidate = { id: "9", answer: "只有答案" }
      const prompt = buildUserPrompt([bare], [{ question: "无选项的问题" }])
      // 只看依据段 —— 问题段本身会渲染 question:
      const entries = prompt.split("问题 1：")[0] ?? ""
      expect(entries).toContain("answer: 只有答案")
      expect(entries).not.toContain("header:")
      expect(entries).not.toContain("note:")
      expect(entries).not.toContain("question:")
    })

    it("问题带序号、题面与选项", () => {
      const prompt = buildUserPrompt(candidates, [questions[0]])
      expect(prompt).toContain("问题 1：")
      expect(prompt).toContain("question: 用例命名规范用哪种？")
      expect(prompt).toContain("options：")
      expect(prompt).toContain("- label: test_login_ok")
    })

    it("无选项的问题不渲染 options 段", () => {
      const prompt = buildUserPrompt(candidates, [questions[1]])
      expect(prompt).toContain("问题 1：")
      expect(prompt).not.toContain("options：")
    })
  })
})

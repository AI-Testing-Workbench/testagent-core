// testagent_change - new file
/**
 * 声明式默认选择：超时到期 / 自动路径回退 / Yolo 短路三处共用的取答案规则。
 *
 * 声明的默认优先（须为该题的合法选项），缺省取首选项（question.txt 约定
 * 首选项即推荐项）；无选项的题给空答案（上游按未命中渲染）。
 */
import type { Question } from "@/question"

export function pick(q: Question.Info, i: number, defaults?: ReadonlyArray<string>): Question.Answer {
  const d = defaults?.[i]
  if (d !== undefined && q.options.some((o) => o.label === d)) return [d]
  return q.options.length > 0 ? [q.options[0].label] : []
}

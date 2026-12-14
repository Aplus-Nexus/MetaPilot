/** 课程插件 API 客户端（docs/04 §6：插件 API 集中声明在插件模块）。
 *
 * 端点全部位于 /api/plugins/course/*（规范 §4 统一前缀）。
 */
import { BASE, request, type Folder, type GradeResult, type Progress, type StatsSummary } from "@/lib/api"

export const getProgress = (cid: string) => request<Progress>(`/plugins/course/progress/${cid}`)

/** 全库学习进度：{collectionId: Progress}。
 *  注意尾斜杠——没有它会被 /{cid} 捕获，cid 变空串。
 *  「开始」页的最近学习排序与进行中课程统计都基于它（含 updatedAt）。 */
export const allProgress = () => request<Record<string, Progress>>("/plugins/course/progress/")

export const toggleCompleted = (cid: string, sid: string) =>
  request<{ completed: boolean }>(`/plugins/course/progress/${cid}/toggle/${sid}`, { method: "PUT" })

export const setPosition = (cid: string, documentId: string, sectionId: string) =>
  request<{ ok: boolean }>(`/plugins/course/progress/${cid}/position`, {
    method: "PUT",
    body: JSON.stringify({ documentId, sectionId }),
  })

/** 答题记录：刷新页面后据此恢复用户已作答的题目。 */
export type AnswerRecord = {
  value: unknown
  submitted: boolean
  correct: boolean | null
  score: number | null
  savedAt: string
}
export type SectionAnswers = Record<string, AnswerRecord>

export const getSectionAnswers = (cid: string, sid: string) =>
  request<SectionAnswers>(`/plugins/course/answers/${cid}/${sid}`)

export const getCollectionAnswers = (cid: string) =>
  request<Record<string, SectionAnswers>>(`/plugins/course/answers/${cid}`)

export const saveAnswer = (
  cid: string,
  sid: string,
  blockId: string,
  value: unknown,
  submitted: boolean,
  correct?: boolean | null,
  score?: number | null,
  options: Pick<RequestInit, "keepalive"> = {},
) =>
  request<{ ok: boolean }>(`/plugins/course/answers/${cid}/${sid}`, {
    method: "PUT",
    body: JSON.stringify({ blockId, value, submitted, correct, score }),
    keepalive: options.keepalive,
  })

/** 重做本章节：清空该小节全部作答。 */
export const clearSectionAnswers = (cid: string, sid: string) =>
  request<{ ok: boolean; cleared: number }>(`/plugins/course/answers/${cid}/${sid}`, {
    method: "DELETE",
  })

export const addSession = (data: Record<string, unknown>) =>
  request<Record<string, unknown>>("/plugins/course/stats/sessions", {
    method: "POST",
    body: JSON.stringify(data),
    timeoutMs: 180_000,
  })

export const statsSummary = (range: string) =>
  request<StatsSummary>(`/plugins/course/stats/summary?range=${range}`)

export const grade = (data: Record<string, unknown>) =>
  request<GradeResult>("/plugins/course/ai/grade", {
    method: "POST",
    body: JSON.stringify(data),
    timeoutMs: 180_000,
  })

/** 整卷考试：提交单题后后端立即返回判分、正确答案、解析与评分细则。 */
export type ExamItemResult = {
  label: string
  given: unknown
  answer: unknown
  correct: boolean
  score: number
}
export type ExamGradeResult = {
  questionId: string
  type: string
  correct: boolean | null
  score: number | null
  maxPoints: number
  correctAnswer: unknown
  reference: string
  explanation: string
  keywords: string[]
  rubric: unknown[]
  gradedBy: string
  feedback: string
  requiresSelfAssessment?: boolean
  scorePercent?: number
  itemResults?: ExamItemResult[]
}
export const gradeExamQuestion = (
  cid: string,
  sid: string,
  bid: string,
  questionId: string,
  answer: unknown,
) =>
  request<ExamGradeResult>(`/plugins/course/exams/${cid}/${sid}/${bid}/grade`, {
    method: "POST",
    body: JSON.stringify({ questionId, answer }),
    timeoutMs: 180_000,
  })

/** 动态交互 HTML：AI 生成文本（子对话场景，前端自行维护 context json）。 */
export const generateText = (data: { prompt: string; context?: string[] }) =>
  request<{ text: string; model?: string }>("/plugins/course/ai/generate_text", {
    method: "POST",
    body: JSON.stringify(data),
    timeoutMs: 180_000,
  })

/** 动态交互 HTML：结束并提交给 AI 评判（情景设定 + 评判上下文 → HTML 结果页，原生 HTML 不解析 JSON）。 */
export const judgeInteractive = (data: {
  scenario: string
  context: { type: "text" | "image"; content: string }[]
  blockTitle: string
}) =>
  request<{ html: string; model?: string }>("/plugins/course/ai/judge_interactive", {
    method: "POST",
    body: JSON.stringify(data),
    timeoutMs: 180_000,
  })

export const importCourse = (file: File, libraryId = "") => {
  const fd = new FormData()
  fd.append("file", file)
  if (libraryId) fd.append("libraryId", libraryId)
  return request<{ libraryId: string; imported: { collectionId: string; name: string }[]; packageId: string }>(
    "/plugins/course/import",
    { method: "POST", body: fd, timeoutMs: 180_000 },
  )
}

export const exportCourseUrl = (cid: string) => `${BASE}/plugins/course/${cid}/export`

/** 把文档类集合（笔记/知识库等）转为课程：kind=course + 转换标记（补丁字段）。 */
export const convertCollection = (cid: string) =>
  request<{ ok: boolean; collection: Folder }>(`/plugins/course/collections/${cid}/convert`, {
    method: "POST",
  })

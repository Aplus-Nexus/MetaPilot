import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { AlertCircle, BookOpenCheck, CheckCircle2, Clock3, RotateCcw, Send, XCircle } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { useAnswerCtx } from "@/components/learn/answers/AnswerProvider"
import { useT } from "@/i18n"
import type { Block } from "@/lib/api"
import { toast } from "@/lib/toast"
import { cn } from "@/lib/utils"
import { gradeExamQuestion, type ExamGradeResult, type ExamItemResult } from "@/plugins/course/api"

type ExamType = "single_choice" | "multiple_choice" | "judgment" | "calculation" | "short_answer" | "analysis"

interface ExamItem {
  label: string
  answer: string | string[]
}

interface ExamRubricItem {
  criterion?: string
  point?: string
  points?: number
}

interface ExamQuestion {
  id: string
  type: ExamType
  points: number
  question: string
  topic?: string
  options?: string[]
  answer?: number | boolean
  answers?: number[]
  items?: ExamItem[]
  reference?: string
  explanation?: string
  keywords?: string[]
  rubric?: Array<string | ExamRubricItem>
}

interface ExamState {
  answers: Record<string, unknown>
  results: Record<string, ExamGradeResult>
  selfScores: Record<string, number>
  deadlineMs: number
  finished: boolean
  examSubmittedCount: number
}

function clockText(sec: number): string {
  const total = Math.max(0, Math.floor(sec))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
}

function hasAnswer(value: unknown): boolean {
  if (value == null) return false
  if (typeof value === "string") return value.trim().length > 0
  if (Array.isArray(value)) return value.some((v) => (typeof v === "string" ? v.trim().length > 0 : v != null))
  return true
}

function QuestionKind({ type }: { type: ExamType }) {
  const t = useT()
  return <Badge variant="secondary">{t(`course.exam.type.${type}`)}</Badge>
}
function AnswerResult({ question, result }: { question: ExamQuestion; result: ExamGradeResult }) {
  const t = useT()
  const correctSet = useMemo(() => {
    const value = result.correctAnswer
    if (Array.isArray(value)) return new Set(value.map(Number))
    if (typeof value === "number") return new Set([value])
    return new Set<number>()
  }, [result.correctAnswer])
  const rubric = Array.isArray(result.rubric) ? result.rubric : []
  const itemResults = Array.isArray(result.itemResults) ? result.itemResults : []

  return (
    <div className="mt-4 space-y-3 rounded-xl border border-primary/20 bg-primary/5 p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        {result.correct === true && (
          <Badge variant="success" className="gap-1"><CheckCircle2 className="size-3.5" />{t("course.exam.correct")}</Badge>
        )}
        {result.correct === false && (
          <Badge variant="destructive" className="gap-1"><XCircle className="size-3.5" />{t("course.exam.incorrect")}</Badge>
        )}
        {result.score != null && (
          <Badge variant="outline">{t("course.exam.questionScore", { score: result.score, max: result.maxPoints })}</Badge>
        )}
        {result.gradedBy === "ai" && <Badge variant="outline">{t("course.exam.aiGraded")}</Badge>}
      </div>

      {result.feedback && <p className="text-sm break-words">{result.feedback}</p>}

      {question.type === "single_choice" && question.options && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">{t("course.exam.correctAnswer")}</p>
          {question.options.map((option, idx) => (
            <div
              key={idx}
              className={cn(
                "rounded-md border px-3 py-2 text-sm",
                correctSet.has(idx) && "border-emerald-500 bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40",
              )}
            >
              {String.fromCharCode(65 + idx)}. {option}
            </div>
          ))}
        </div>
      )}

      {question.type === "judgment" && (
        <p className="text-sm"><span className="font-medium">{t("course.exam.correctAnswer")}: </span>{result.correctAnswer ? t("course.exam.true") : t("course.exam.false")}</p>
      )}

      {itemResults.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">{t("course.exam.itemScores")}</p>
          {itemResults.map((item: ExamItemResult, idx: number) => (
            <div key={idx} className={cn("flex flex-wrap items-start justify-between gap-2 rounded-md border px-3 py-2 text-sm", item.correct ? "border-emerald-400/60" : "border-amber-400/60")}>
              <span className="min-w-0 break-words">{item.label}：{String(item.given || "—")}</span>
              <span className={item.correct ? "text-emerald-700" : "text-amber-700"}>
                {item.correct ? t("course.exam.itemCorrect") : t("course.exam.answerIs", { answer: String(item.answer) })}
              </span>
            </div>
          ))}
        </div>
      )}

      {result.reference && (
        <div>
          <p className="mb-1 text-xs font-medium text-muted-foreground">{t("course.exam.referenceAnswer")}</p>
          <p className="whitespace-pre-wrap text-sm leading-6 break-words">{result.reference}</p>
        </div>
      )}

      {rubric.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-medium text-muted-foreground">{t("course.exam.rubric")}</p>
          <ul className="space-y-1 text-sm">
            {rubric.map((item, idx) => (
              <li key={idx} className="rounded-md bg-background/70 px-2 py-1">
                {typeof item === "string"
                  ? item
                  : `${((item as ExamRubricItem).criterion || (item as ExamRubricItem).point || "")}${(item as ExamRubricItem).points != null ? `（${(item as ExamRubricItem).points} 分）` : ""}`}
              </li>
            ))}
          </ul>
        </div>
      )}

      {result.explanation && (
        <div>
          <p className="mb-1 text-xs font-medium text-muted-foreground">{t("course.exam.explanation")}</p>
          <p className="whitespace-pre-wrap text-sm leading-6 break-words">{result.explanation}</p>
        </div>
      )}
    </div>
  )
}
/** 计时器独立订阅秒级状态，避免整卷全部题目每秒重渲染。 */
function ExamTimer({ deadlineMs, finished, onExpire }: { deadlineMs: number; finished: boolean; onExpire: () => void }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    setNow(Date.now())
    if (finished) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [deadlineMs, finished])
  const remainingSec = Math.max(0, Math.ceil((deadlineMs - now) / 1000))
  useEffect(() => {
    if (remainingSec === 0 && !finished) onExpire()
  }, [remainingSec, finished, onExpire])
  return (
    <div className={cn("flex items-center gap-2 rounded-xl border px-3 py-2 font-mono text-lg font-semibold tabular-nums", remainingSec <= 300 && !finished ? "border-destructive/40 bg-destructive/10 text-destructive" : "bg-background")}>
      <Clock3 className="size-5" />{clockText(remainingSec)}
    </div>
  )
}

export function ExamBlock({ block, collectionId, sectionId }: { block: Block; collectionId: string; sectionId: string }) {
  const t = useT()
  const { answers, save } = useAnswerCtx()
  const questions = useMemo(
    () => (Array.isArray(block.questions) ? block.questions : []) as ExamQuestion[],
    [block.questions],
  )
  const durationSec = Math.max(1, Number(block.durationSec ?? 7200))
  const totalPoints = Number(block.totalPoints ?? questions.reduce((sum, q) => sum + Number(q.points || 0), 0))
  const title = typeof block.title === "string" ? block.title : t("course.exam.defaultTitle")
  const instructions = typeof block.instructions === "string" ? block.instructions : ""

  const [exam, setExam] = useState<ExamState>(() => ({
    answers: {},
    results: {},
    selfScores: {},
    deadlineMs: Date.now() + durationSec * 1000,
    finished: false,
    examSubmittedCount: 0,
  }))
  const [gradingId, setGradingId] = useState("")
  const dirtyRef = useRef(false)
  const hydratedRef = useRef(false)

  useEffect(() => {
    if (hydratedRef.current || dirtyRef.current) return
    const rec = answers[block.id]
    if (!rec || !rec.value || typeof rec.value !== "object" || Array.isArray(rec.value)) return
    const saved = rec.value as Partial<ExamState>
    setExam((prev) => ({
      answers: saved.answers && typeof saved.answers === "object" ? saved.answers : {},
      results: saved.results && typeof saved.results === "object" ? saved.results : {},
      selfScores: saved.selfScores && typeof saved.selfScores === "object" ? saved.selfScores : {},
      deadlineMs: Number(saved.deadlineMs) > 0 ? Number(saved.deadlineMs) : prev.deadlineMs,
      finished: Boolean(saved.finished),
      examSubmittedCount: Object.keys(saved.results || {}).length,
    }))
    hydratedRef.current = true
  }, [answers, block.id])

  const expireExam = useCallback(() => {
    dirtyRef.current = true
    setExam((prev) => (prev.finished ? prev : { ...prev, finished: true }))
  }, [])

  const submittedCount = questions.filter((q) => exam.results[q.id]).length
  const allSubmitted = questions.length > 0 && submittedCount === questions.length
  const earned = questions.reduce((sum, q) => {
    const result = exam.results[q.id]
    if (result?.score != null) return sum + result.score
    return sum + Number(exam.selfScores[q.id] || 0)
  }, 0)
  const pendingSelfScore = questions.filter((q) => exam.results[q.id] && exam.results[q.id].score == null).length
  const correctCount = questions.filter((q) => exam.results[q.id]?.correct === true).length
  const finished = exam.finished || allSubmitted
  const pct = questions.length ? Math.round((submittedCount / questions.length) * 100) : 0
  const finalPct = totalPoints > 0 ? Math.round((earned / totalPoints) * 1000) / 10 : 0

  const topics = useMemo(() => {
    const map = new Map<string, { points: number; earned: number; submitted: number; total: number }>()
    for (const q of questions) {
      const topic = q.topic || t("course.exam.unclassified")
      const item = map.get(topic) || { points: 0, earned: 0, submitted: 0, total: 0 }
      item.total += 1
      item.points += Number(q.points || 0)
      const result = exam.results[q.id]
      if (result) item.submitted += 1
      if (result?.score != null) item.earned += result.score
      else item.earned += Number(exam.selfScores[q.id] || 0)
      map.set(topic, item)
    }
    return [...map.entries()].sort((a, b) => b[1].points - a[1].points)
  }, [questions, exam.results, exam.selfScores, t])

  function commit(update: (prev: ExamState) => ExamState) {
    dirtyRef.current = true
    hydratedRef.current = true
    setExam(update)
  }

  function setAnswer(qid: string, value: unknown) {
    commit((prev) => ({ ...prev, answers: { ...prev.answers, [qid]: value } }))
  }

  async function submitQuestion(q: ExamQuestion) {
    if (exam.finished || exam.results[q.id] || !hasAnswer(exam.answers[q.id]) || !sectionId) return
    setGradingId(q.id)
    try {
      const result = await gradeExamQuestion(collectionId, sectionId, block.id, q.id, exam.answers[q.id])
      commit((prev) => ({ ...prev, results: { ...prev.results, [q.id]: result } }))
    } catch (err) {
      toast.error(t("course.exam.gradeFailed"), { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setGradingId("")
    }
  }

  function retryQuestion(qid: string) {
    commit((prev) => {
      const nextAnswers = { ...prev.answers }
      const nextResults = { ...prev.results }
      const nextSelf = { ...prev.selfScores }
      delete nextAnswers[qid]
      delete nextResults[qid]
      delete nextSelf[qid]
      return { ...prev, answers: nextAnswers, results: nextResults, selfScores: nextSelf }
    })
  }

  function finishExam() {
    commit((prev) => ({ ...prev, finished: true }))
  }

  function restartExam() {
    commit(() => ({
      answers: {},
      results: {},
      selfScores: {},
      deadlineMs: Date.now() + durationSec * 1000,
      finished: false,
      examSubmittedCount: 0,
    }))
  }

  useEffect(() => {
    if (!dirtyRef.current) return
    const persisted = { ...exam, examSubmittedCount: submittedCount }
    save(block.id, persisted, allSubmitted || exam.finished, allSubmitted ? correctCount === questions.length : null, earned)
  }, [block.id, exam, allSubmitted, correctCount, questions.length, earned, save, submittedCount])

  if (!questions.length) {
    return (
      <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-4 text-sm">
        <AlertCircle className="mb-2 size-5" />{t("course.exam.empty")}
      </div>
    )
  }

  return (
    <div className="space-y-5">
      <div className="overflow-hidden rounded-2xl border bg-card shadow-sm">
        <div className="border-b bg-gradient-to-r from-primary/10 via-background to-background p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <Badge>{t("course.exam.badge")}</Badge>
                {finished && <Badge variant="outline">{t("course.exam.finished")}</Badge>}
              </div>
              <h3 className="text-xl font-semibold break-words">{title}</h3>
              {instructions && <p className="mt-1 text-sm text-muted-foreground break-words">{instructions}</p>}
            </div>
            <ExamTimer deadlineMs={exam.deadlineMs} finished={finished} onExpire={expireExam} />
          </div>

          <div className="mt-4 grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
            <div className="rounded-lg bg-background/80 px-2 py-2"><p className="text-xs text-muted-foreground">{t("course.exam.progress")}</p><p className="font-semibold tabular-nums">{submittedCount}/{questions.length}</p></div>
            <div className="rounded-lg bg-background/80 px-2 py-2"><p className="text-xs text-muted-foreground">{t("course.exam.totalPoints")}</p><p className="font-semibold tabular-nums">{totalPoints}</p></div>
            <div className="rounded-lg bg-background/80 px-2 py-2"><p className="text-xs text-muted-foreground">{t("course.exam.correctCount")}</p><p className="font-semibold tabular-nums">{correctCount}</p></div>
            <div className="rounded-lg bg-background/80 px-2 py-2"><p className="text-xs text-muted-foreground">{t("course.exam.earned")}</p><p className="font-semibold tabular-nums">{earned.toFixed(1)}</p></div>
          </div>
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted">
            <div className={cn("h-full rounded-full transition-all", pct >= 100 ? "bg-emerald-500" : "bg-primary")} style={{ width: `${pct}%` }} />
          </div>
        </div>

        <div className="p-3 sm:p-5">
          <div className="mb-4 flex flex-wrap gap-1.5">
            {questions.map((q, idx) => {
              const done = Boolean(exam.results[q.id])
              return (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => document.getElementById(`exam-${block.id}-${q.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" })}
                  className={cn(
                    "flex size-8 items-center justify-center rounded-md border text-xs font-semibold transition-colors",
                    done ? "border-emerald-500 bg-emerald-500 text-white" : "hover:bg-accent",
                  )}
                  title={t("course.exam.gotoQuestion", { n: idx + 1 })}
                >
                  {idx + 1}
                </button>
              )
            })}
          </div>
          {(finished || allSubmitted) && (
            <div className="mb-5 rounded-2xl border border-primary/30 bg-primary/5 p-4 sm:p-5">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <p className="text-sm text-muted-foreground">{t("course.exam.summaryTitle")}</p>
                  <p className="text-3xl font-bold tabular-nums">{earned.toFixed(1)} <span className="text-base font-medium text-muted-foreground">/ {totalPoints}</span></p>
                  <p className="mt-1 text-sm">{t("course.exam.finalPct", { pct: finalPct })}</p>
                </div>
                {pendingSelfScore > 0 && <Badge variant="outline">{t("course.exam.selfScorePending", { n: pendingSelfScore })}</Badge>}
                {(exam.finished || allSubmitted) && (
                  <Button type="button" variant="outline" onClick={restartExam} className="gap-2">
                    <RotateCcw className="size-4" />{t("course.exam.restart")}
                  </Button>
                )}
              </div>
              <div className="mt-4 grid gap-2 sm:grid-cols-2">
                {topics.map(([topic, item]) => (
                  <div key={topic} className="rounded-lg border bg-background/70 px-3 py-2 text-sm">
                    <div className="flex items-center justify-between gap-2"><span className="font-medium break-words">{topic}</span><span className="shrink-0 tabular-nums">{item.earned.toFixed(1)}/{item.points}</span></div>
                    <p className="text-xs text-muted-foreground">{t("course.exam.topicProgress", { done: item.submitted, total: item.total })}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-5">
            {questions.map((q, idx) => {
              const answer = exam.answers[q.id]
              const result = exam.results[q.id]
              const locked = exam.finished || Boolean(result)
              const isChoice = q.type === "single_choice" || q.type === "multiple_choice"
              const selected = Array.isArray(answer) ? answer.map(Number) : typeof answer === "number" ? [answer] : []
              return (
                <section key={q.id} id={`exam-${block.id}-${q.id}`} className="scroll-mt-24 rounded-xl border bg-background p-4 sm:p-5">
                  <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="mb-1 flex flex-wrap items-center gap-2">
                        <span className="font-semibold">{t("course.exam.questionN", { n: idx + 1 })}</span>
                        <QuestionKind type={q.type} />
                        <Badge variant="outline">{t("course.exam.points", { n: q.points })}</Badge>
                        {q.topic && <span className="text-xs text-muted-foreground">{q.topic}</span>}
                      </div>
                      <p className="text-[15px] font-medium leading-7 whitespace-pre-wrap break-words">{q.question}</p>
                    </div>
                  </div>

                  {isChoice && q.options && (
                    <div className="space-y-2">
                      {q.options.map((option, optionIndex) => {
                        const selectedHere = selected.includes(optionIndex)
                        const correctAnswer = result?.correctAnswer
                        const correctHere = Array.isArray(correctAnswer)
                          ? correctAnswer.includes(optionIndex)
                          : correctAnswer === optionIndex
                        return (
                          <button
                            key={optionIndex}
                            type="button"
                            disabled={locked}
                            onClick={() => {
                              if (q.type === "multiple_choice") {
                                const current = new Set(selected)
                                if (current.has(optionIndex)) current.delete(optionIndex)
                                else current.add(optionIndex)
                                setAnswer(q.id, [...current].sort((a, b) => a - b))
                              } else {
                                setAnswer(q.id, optionIndex)
                              }
                            }}
                            className={cn(
                              "flex min-h-11 w-full items-start gap-3 rounded-lg border px-3 py-2 text-left text-sm transition-colors",
                              !locked && "hover:bg-accent/60",
                              selectedHere && !result && "border-primary bg-primary/5",
                              result && correctHere && "border-emerald-500 bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40",
                              result && selectedHere && !correctHere && "border-destructive/60 bg-destructive/5",
                            )}
                          >
                            <span className={cn("mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold", selectedHere ? "border-primary bg-primary text-primary-foreground" : "")}>{String.fromCharCode(65 + optionIndex)}</span>
                            <span className="min-w-0 break-words">{option}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {q.type === "judgment" && (
                    <div className="grid grid-cols-2 gap-2">
                      {[true, false].map((value) => (
                        <button
                          key={String(value)}
                          type="button"
                          disabled={locked}
                          onClick={() => setAnswer(q.id, value)}
                          className={cn(
                            "min-h-11 rounded-lg border px-3 py-2 text-sm font-medium transition-colors",
                            !locked && "hover:bg-accent/60",
                            answer === value && !result && "border-primary bg-primary/5",
                            result && result.correctAnswer === value && "border-emerald-500 bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40",
                            result && answer === value && result.correctAnswer !== value && "border-destructive/60 bg-destructive/5",
                          )}
                        >
                          {value ? t("course.exam.true") : t("course.exam.false")}
                        </button>
                      ))}
                    </div>
                  )}

                  {q.type === "calculation" && q.items?.length && (
                    <div className="space-y-3">
                      {q.items.map((item, itemIndex) => {
                        const values = Array.isArray(answer) ? (answer as string[]) : []
                        return (
                          <div key={itemIndex} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(10rem,14rem)] sm:items-center">
                            <label className="text-sm break-words">{item.label}</label>
                            <Input
                              value={values[itemIndex] ?? ""}
                              disabled={locked}
                              onChange={(e) => {
                                const next = [...values]
                                next[itemIndex] = e.target.value
                                setAnswer(q.id, next)
                              }}
                              placeholder={t("course.exam.answerPlaceholder")}
                            />
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {((q.type === "short_answer" || q.type === "analysis") || (q.type === "calculation" && !q.items?.length)) && (
                    <Textarea
                      value={typeof answer === "string" ? answer : ""}
                      disabled={locked}
                      onChange={(e) => setAnswer(q.id, e.target.value)}
                      placeholder={t("course.exam.subjectivePlaceholder")}
                      className="min-h-28 resize-y"
                    />
                  )}

                  <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="text-xs text-muted-foreground">
                      {result ? t("course.exam.revealedHint") : t("course.exam.immediateHint")}
                    </div>
                    <div className="flex gap-2">
                      {result && !exam.finished && <Button type="button" variant="outline" onClick={() => retryQuestion(q.id)} className="gap-2"><RotateCcw className="size-4" />{t("course.exam.retryQuestion")}</Button>}
                      {!result && (
                        <Button type="button" onClick={() => void submitQuestion(q)} disabled={!hasAnswer(answer) || Boolean(gradingId) || exam.finished || !sectionId} className="gap-2">
                          {gradingId === q.id ? t("course.exam.grading") : t("course.exam.submitQuestion")}
                          <Send className="size-4" />
                        </Button>
                      )}
                    </div>
                  </div>

                  {result && <AnswerResult question={q} result={result} />}

                  {result?.score == null && (
                    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-amber-400/50 bg-amber-50/60 p-3 text-sm dark:bg-amber-950/20">
                      <span className="font-medium">{t("course.exam.selfScore")}</span>
                      <Input
                        type="number"
                        min={0}
                        max={q.points}
                        step={0.5}
                        value={exam.selfScores[q.id] ?? ""}
                        onChange={(e) => commit((prev) => ({ ...prev, selfScores: { ...prev.selfScores, [q.id]: Math.max(0, Math.min(q.points, Number(e.target.value))) } }))}
                        className="h-9 w-24 bg-background"
                      />
                      <span className="text-muted-foreground">/ {q.points}</span>
                    </div>
                  )}
                </section>
              )
            })}
          </div>

          {!exam.finished && (
            <div className="mt-6 flex flex-col items-stretch justify-between gap-3 rounded-xl border bg-muted/30 p-4 sm:flex-row sm:items-center">
              <p className="flex items-start gap-2 text-sm text-muted-foreground"><BookOpenCheck className="mt-0.5 size-4 shrink-0" />{t("course.exam.finishHint")}</p>
              <Button type="button" onClick={finishExam} className="gap-2"><CheckCircle2 className="size-4" />{t("course.exam.finish")}</Button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
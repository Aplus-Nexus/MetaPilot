import { useEffect, useRef, useState } from "react"
import { Loader2, Send, Sparkles } from "lucide-react"
import { toast } from "@/lib/toast"

import { useT } from "@/i18n"
import { type GradeResult } from "@/lib/api"
import { grade } from "@/plugins/course/api"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { Badge } from "@/components/ui/badge"
import { useTimedQuestion } from "@/components/learn/timed/TimedQuizProvider"
import { useAnswerCtx } from "@/components/learn/answers/AnswerProvider"
import { CountdownBanner, HiddenRevealHint, RetryButton, TimedLockNotice } from "@/components/learn/timed/TimedBits"

interface Props {
  block: {
    id?: string
    question?: string
    reference?: string
    keywords?: string[]
    explanation?: string
    aiGraded?: boolean
    // 限时答题字段（可选，兼容旧文档）
    timeLimitSec?: number
    hiddenBefore?: boolean
    autoSubmitOnTimeout?: boolean
    retryable?: boolean
    continuePrev?: boolean
  }
}

export function ShortAnswerBlock({ block }: Props) {
  const t = useT()
  const blockId = block.id ?? ""
  const { answers, save } = useAnswerCtx()
  const restored = answers[blockId]
  const [answer, setAnswer] = useState(() => (typeof restored?.value === "string" ? restored.value : ""))
  const [result, setResult] = useState<GradeResult | null>(null)
  const [grading, setGrading] = useState(false)
  const aiGraded = block.aiGraded !== false
  const q = useTimedQuestion(block.id ?? "", block as Record<string, unknown>)

  // 恢复：已提交过的作答不自动重新判题（避免刷新即产生 AI 调用），
  // 但保留用户原文，解析结果需再次提交才刷新。
  const wasSubmitted = restored?.submitted ?? false
  // 打字即保存（未提交）：刷新后不会丢草稿
  useEffect(() => {
    if (!wasSubmitted && answer) save(blockId, answer, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answer])

  async function submit() {
    if (grading) return
    setGrading(true)
    try {
      const r = await grade({
        blockType: "short_answer",
        question: block.question ?? "",
        reference: block.reference ?? "",
        keywords: block.keywords ?? [],
        userAnswer: answer,
      })
      setResult(r)
      // 主观题为 AI 判题：记分数与是否达标，供「全部做完」判定与刷新恢复
      save(blockId, answer, true, r.isCorrect, typeof r.score === "number" ? r.score : null)
      q.notifyCompleted()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("core.learn.gradeFailed"))
    } finally {
      setGrading(false)
    }
  }

  const submitRef = useRef(submit)
  submitRef.current = submit
  // 超时按已填写内容自动提交
  useEffect(() => {
    q.registerAutoSubmit(() => {
      submitRef.current()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const hidden = q.hiddenBefore && !q.revealed
  const locked = !!result || q.timeup

  return (
    <div
      ref={q.setEl}
      tabIndex={-1}
      className="relative rounded-lg border bg-card p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:p-5"
    >
      <CountdownBanner q={q} />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 font-medium break-words">
          {t("core.learn.shortAnswer")}
          {block.question && !hidden && <span className="ml-2">{block.question}</span>}
        </p>
        {aiGraded && (
          <Badge variant="secondary" className="gap-1">
            <Sparkles className="size-3" />
            {t("core.learn.aiGraded")}
          </Badge>
        )}
      </div>
      {hidden && <HiddenRevealHint q={q} />}
      <Textarea
        placeholder={t("core.learn.answerPlaceholder")}
        value={answer}
        onFocus={() => q.reveal()}
        onChange={(e) => setAnswer(e.target.value)}
        onKeyDown={(e) => {
          // 回车提交（排除输入法组词确认与换行修饰键）；Ctrl/⌘/Shift+回车为换行
          if (
            e.key === "Enter" &&
            !e.shiftKey &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.nativeEvent.isComposing &&
            answer.trim()
          ) {
            e.preventDefault()
            submit()
          }
        }}
        disabled={locked}
        className="min-h-28"
      />
      {block.keywords && block.keywords.length > 0 && !hidden && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t("core.learn.keywords", { text: block.keywords.join("、") })}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          {result && (
            <Badge variant={result.isCorrect ? "success" : "destructive"}>
              {t("core.learn.accuracy", { score: result.score })}
            </Badge>
          )}
          {!result && <p className="text-xs text-muted-foreground">{t("core.learn.enterSubmitNewline")}</p>}
          <RetryButton
            q={q}
            onRetry={() => {
              setResult(null)
              setAnswer("")
            }}
          />
        </div>
        <Button
          onClick={submit}
          disabled={grading || locked || !answer.trim()}
          className="h-11 w-full gap-2 px-6 font-medium sm:h-9 sm:w-auto sm:px-8"
        >
          {grading ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
          {t("core.learn.submitGrade")}
        </Button>
      </div>
      <TimedLockNotice q={q} />
      {result?.feedback && (
        <div className="mt-3 rounded-md bg-muted px-3 py-2 text-sm break-words">
          <span className="font-medium">{t("core.learn.aiFeedback")}</span>
          {result.feedback}
        </div>
      )}
      {block.explanation && !result && !hidden && (
        <p className="mt-2 rounded-md bg-muted px-3 py-2 text-sm break-words text-muted-foreground">{t("core.learn.hint", { text: block.explanation })}</p>
      )}
    </div>
  )
}

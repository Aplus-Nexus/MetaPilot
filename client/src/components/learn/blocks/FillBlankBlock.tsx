import { useEffect, useRef, useState } from "react"
import { Loader2, Send, Sparkles } from "lucide-react"
import { toast } from "@/lib/toast"

import { useT } from "@/i18n"
import { type GradeResult } from "@/lib/api"
import { grade } from "@/plugins/course/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { useTimedQuestion } from "@/components/learn/timed/TimedQuizProvider"
import { useAnswerCtx } from "@/components/learn/answers/AnswerProvider"
import { CountdownBanner, HiddenRevealHint, RetryButton, TimedLockNotice } from "@/components/learn/timed/TimedBits"

interface Props {
  block: {
    id?: string
    question?: string
    blanks?: string[]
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

export function FillBlankBlock({ block }: Props) {
  const t = useT()
  const blanks = block.blanks ?? []
  const blockId = block.id ?? ""
  const { answers, save } = useAnswerCtx()
  const restored = answers[blockId]
  const [inputs, setInputs] = useState<string[]>(() => {
    const v = restored?.value
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
      const arr = v as string[]
      // 空位数可能因课程更新而变化：按现有 blanks 长度对齐
      return blanks.map((_, i) => arr[i] ?? "")
    }
    return blanks.map(() => "")
  })
  const [result, setResult] = useState<GradeResult | null>(null)
  const [grading, setGrading] = useState(false)
  const aiGraded = block.aiGraded !== false && blanks.length > 0
  const q = useTimedQuestion(block.id ?? "", block as Record<string, unknown>)

  const wasSubmitted = restored?.submitted ?? false
  // 输入即保存草稿（未提交），刷新后不丢已填内容
  useEffect(() => {
    if (!wasSubmitted && inputs.some((x) => x)) save(blockId, inputs, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputs])

  async function submit() {
    if (grading) return
    const userAnswer = inputs.join("|||")
    if (aiGraded) {
      setGrading(true)
      try {
        const r = await grade({
          blockType: "fill_blank",
          question: block.question ?? "",
          blanks,
          userAnswer,
        })
        setResult(r)
        save(blockId, inputs, true, r.isCorrect, typeof r.score === "number" ? r.score : null)
        q.notifyCompleted()
      } catch (e) {
        toast.error(e instanceof Error ? e.message : t("core.learn.gradeFailed"))
      } finally {
        setGrading(false)
      }
    } else {
      // 本地比对
      const correct = blanks.map((b, i) => (inputs[i] ?? "").trim() === b.trim())
      const score = Math.round((correct.filter(Boolean).length / blanks.length) * 100)
      setResult({ score, feedback: "", isCorrect: score >= 60 })
      save(blockId, inputs, true, score >= 60, score)
      q.notifyCompleted()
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
          {t("core.learn.fillBlank")}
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
      <div className="space-y-2">
        {blanks.map((_, i) => (
          <Input
            key={i}
            placeholder={t("core.learn.blankN", { n: i + 1 })}
            value={inputs[i] ?? ""}
            onFocus={() => q.reveal()}
            onChange={(e) => setInputs((prev) => prev.map((v, j) => (j === i ? e.target.value : v)))}
            onKeyDown={(e) => {
              // 回车提交（排除输入法组词确认；全部空已填才触发，与按钮 disabled 一致）
              if (e.key === "Enter" && !e.nativeEvent.isComposing && inputs.every((v) => v.trim())) {
                e.preventDefault()
                submit()
              }
            }}
            disabled={locked}
          />
        ))}
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          {result && (
            <Badge variant={result.isCorrect ? "success" : "destructive"}>
              {t("core.learn.accuracy", { score: result.score })}
            </Badge>
          )}
          {!result && <p className="text-xs text-muted-foreground">{t("core.learn.enterToSubmit")}</p>}
          <RetryButton
            q={q}
            onRetry={() => {
              setResult(null)
              setInputs(blanks.map(() => ""))
            }}
          />
        </div>
        <Button
          onClick={submit}
          disabled={grading || locked || inputs.some((v) => !v.trim())}
          className="h-11 w-full gap-2 px-6 font-medium sm:h-9 sm:w-auto sm:px-8"
        >
          {grading ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
          {t("core.learn.submit")}
        </Button>
      </div>
      <TimedLockNotice q={q} />
      {result?.feedback && <p className="mt-3 text-sm text-muted-foreground">{result.feedback}</p>}
      {block.explanation && !hidden && (
        <p className="mt-2 rounded-md bg-muted px-3 py-2 text-sm break-words text-muted-foreground">{t("core.learn.explanation", { text: block.explanation })}</p>
      )}
    </div>
  )
}

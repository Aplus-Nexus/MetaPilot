import { useEffect, useMemo, useRef, useState } from "react"
import { CheckCircle2, Send, Square, SquareCheck, XCircle } from "lucide-react"

import { useT } from "@/i18n"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { useTimedQuestion } from "@/components/learn/timed/TimedQuizProvider"
import { useAnswerCtx } from "@/components/learn/answers/AnswerProvider"
import {
  CountdownBanner,
  HiddenRevealOverlay,
  RetryButton,
  TimedLockNotice,
} from "@/components/learn/timed/TimedBits"

interface Props {
  block: {
    id?: string
    type?: string
    question?: string
    options?: string[]
    answer?: number
    answers?: number[]
    explanation?: string
    // 限时答题字段（可选，兼容旧文档）
    timeLimitSec?: number
    hiddenBefore?: boolean
    autoSubmitOnTimeout?: boolean
    retryable?: boolean
    continuePrev?: boolean
  }
}

const LETTERS = ["A", "B", "C", "D", "E", "F"]

export function ChoiceBlock({ block }: Props) {
  const t = useT()
  const multiple = block.type === "multiple_choice" || Array.isArray(block.answers)
  const blockId = block.id ?? ""
  const { answers, save, epoch } = useAnswerCtx()
  // 恢复：优先用后端已存作答；epoch 变化（重做）时由 key 强制重挂载，此处仅取空
  const restored = epoch >= 0 ? answers[blockId] : undefined
  const [selected, setSelected] = useState<number[]>(
    () => (Array.isArray(restored?.value) ? (restored.value as number[]) : []),
  )
  const [submitted, setSubmitted] = useState<boolean>(() => restored?.submitted ?? false)
  const q = useTimedQuestion(block.id ?? "", block as Record<string, unknown>)

  const correctSet = useMemo(() => {
    if (multiple) return new Set(block.answers ?? [])
    return block.answer !== undefined ? new Set([block.answer]) : new Set<number>()
  }, [block, multiple])

  const isCorrect = useMemo(() => {
    if (submitted && selected.length > 0) {
      const sel = new Set(selected)
      return sel.size === correctSet.size && [...sel].every((i) => correctSet.has(i))
    }
    return false
  }, [submitted, selected, correctSet])

  const submittedRef = useRef(submitted)
  submittedRef.current = submitted
  // 超时自动提交回调读取最新勾选（闭包捕获的 selected 可能是旧值）
  const selectedRef = useRef(selected)
  selectedRef.current = selected

  function toggle(i: number) {
    if (submitted || q.timeup) return
    const next = multiple
      ? (selected.includes(i) ? selected.filter((x) => x !== i) : [...selected, i])
      : [i]
    setSelected(next)
    // 选中也算「做过」（未提交也保存，便于刷新后保留勾选）。
    // 放在 setState updater 外，避免 updater 执行期间更新 AnswerProvider，
    // 从而触发 React 的“Cannot update a component while rendering…”警告。
    save(blockId, next, false)
  }

  function submit() {
    if (submittedRef.current) return
    setSubmitted(true)
    // 提交时一并落库判题结果，刷新后仍能显示对错与解析
    const sel = new Set(selected)
    const ok = selected.length > 0 && sel.size === correctSet.size && [...sel].every((x) => correctSet.has(x))
    save(blockId, selected, true, ok)
    q.notifyCompleted()
  }

  // 超时按已填写内容自动提交（选择题：未选则视为空提交）
  const autoSubmitRef = useRef<() => void>(() => {})
  autoSubmitRef.current = () => {
    if (!submittedRef.current) {
      setSubmitted(true)
      // 超时提交同样落库，避免刷新后这题回退成未作答
      const sel = new Set(selectedRef.current)
      const ok =
        selectedRef.current.length > 0 &&
        sel.size === correctSet.size &&
        [...sel].every((x) => correctSet.has(x))
      save(blockId, selectedRef.current, true, ok)
      q.notifyCompleted()
    }
  }
  useEffect(() => {
    q.registerAutoSubmit(() => autoSubmitRef.current())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const hidden = q.hiddenBefore && !q.revealed
  const locked = q.timeup && !q.autoSubmitOnTimeout

  return (
    <div
      ref={q.setEl}
      tabIndex={-1}
      className="relative rounded-lg border bg-card p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:p-5"
    >
      <CountdownBanner q={q} />
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 font-medium break-words">
          {multiple ? t("core.learn.choiceMultiple") : t("core.learn.choiceSingle")}
          {block.question && !hidden && <span className="ml-2">{block.question}</span>}
        </p>
        <Badge variant="secondary">{multiple ? t("core.learn.multiSelect") : t("core.learn.singleSelect")}</Badge>
      </div>
      <div className="space-y-2">
        {(block.options ?? []).map((opt, i) => {
          const isSel = selected.includes(i)
          const isCorrectOpt = correctSet.has(i)
          let cls = "border hover:bg-accent/60"
          if (submitted) {
            if (isCorrectOpt) cls = "border-emerald-500 bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40"
            else if (isSel) cls = "border-red-400 bg-red-50 text-red-900 dark:bg-red-950/40"
            else cls = "border opacity-60"
          } else if (isSel) {
            cls = "border-primary bg-primary/5"
          }
          return (
            <button
              key={i}
              onClick={() => toggle(i)}
              disabled={submitted || locked}
              // 整块可点 + ≥44px 高 + 选项文本允许折行（窄屏长选项不再横向溢出）
              className={cn(
                "flex min-h-11 w-full items-center gap-3 rounded-md border px-3 py-3 text-left text-[15px] transition-colors sm:py-2.5 sm:text-sm",
                cls,
                (submitted || locked) && "cursor-default",
              )}
            >
              <span
                className={cn(
                  "flex size-6 shrink-0 items-center justify-center border text-xs font-semibold",
                  multiple ? "rounded" : "rounded-full",
                  submitted && isCorrectOpt
                    ? "border-emerald-500 bg-emerald-500 text-white"
                    : submitted && isSel
                      ? "border-red-400 bg-red-400 text-white"
                      : isSel
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-muted-foreground/40",
                )}
              >
                {multiple ? (
                  isSel ? (
                    <SquareCheck className="size-4" />
                  ) : (
                    <Square className="size-3.5" />
                  )
                ) : submitted && isCorrectOpt ? (
                  <CheckCircle2 className="size-4" />
                ) : submitted && isSel ? (
                  <XCircle className="size-4" />
                ) : (
                  LETTERS[i]
                )}
              </span>
              <span className="min-w-0 break-words">{opt}</span>
            </button>
          )
        })}
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          {submitted && (
            <Badge variant={isCorrect ? "success" : "destructive"}>
              {isCorrect ? t("core.learn.correct") : t("core.learn.incorrect")}
            </Badge>
          )}
          {!submitted && multiple && (
            <p className="text-xs text-muted-foreground">{t("core.learn.multiTip")}</p>
          )}
          <RetryButton
            q={q}
            onRetry={() => {
              setSelected([])
              setSubmitted(false)
            }}
          />
        </div>
        <Button
          onClick={submit}
          disabled={submitted || locked || selected.length === 0}
          className="h-11 w-full gap-2 px-6 font-medium sm:h-9 sm:w-auto sm:px-8"
        >
          {t("core.learn.submit")}
          <Send className="size-4" />
        </Button>
      </div>
      <TimedLockNotice q={q} />
      {submitted && block.explanation && (
        <p className="mt-3 rounded-md bg-muted px-3 py-2 text-sm break-words text-muted-foreground">{t("core.learn.explanation", { text: block.explanation })}</p>
      )}
      {hidden && <HiddenRevealOverlay q={q} />}
    </div>
  )
}

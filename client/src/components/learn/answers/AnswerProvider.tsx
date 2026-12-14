import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"

import {
  clearSectionAnswers as apiClear,
  getSectionAnswers as apiGet,
  saveAnswer as apiSave,
  type SectionAnswers,
} from "@/plugins/course/api"

/** 答题持久化上下文：把「用户作答」从组件局部 state 提升到页面级 + 后端存储。
 *
 * 解决的问题：刷新页面后已作答的题目回到未作答状态。
 * 职责边界：
 *  - 读：进入小节时拉取本小节全部作答，题目块用它恢复初始状态
 *  - 写：题目变化时防抖保存（本地 state 先行，网络写入随后，不阻塞交互）
 *  - 重做：清空本小节作答并 bump epoch，强制题目块复位
 */
interface AnswerCtx {
  /** 本小节已保存的作答（blockId -> 记录），题目块用它恢复初始状态。 */
  answers: SectionAnswers
  /** 题目状态变化时上报（内部已做防抖）。 */
  save: (blockId: string, value: unknown, submitted: boolean, correct?: boolean | null, score?: number | null) => void
  /** 重做本章节：清空作答 + 复位题目块。 */
  reset: () => void
  /**
   * 重做版本号。重做后自增，题目块以它为 key 的一部分重新挂载，
   * 从而在保留「已提交态不可编辑」等规则的同时强制清空本地 state。
   */
  epoch: number
}

const noop: AnswerCtx = {
  answers: {},
  save: () => {},
  reset: () => {},
  epoch: 0,
}

type PendingAnswer = {
  cid: string
  sid: string
  blockId: string
  value: unknown
  submitted: boolean
  correct?: boolean | null
  score?: number | null
}

const AnswerContext = createContext<AnswerCtx>(noop)

export function useAnswerCtx(): AnswerCtx {
  return useContext(AnswerContext)
}

/** 单题保存的防抖间隔：连续点选/打字时合并成一次写入。 */
const SAVE_DEBOUNCE_MS = 500

export function AnswerProvider({
  cid,
  sid,
  enabled,
  onAnswersChange,
  children,
}: {
  cid: string
  /** 小节 id 变化时重新加载该小节的作答。 */
  sid: string
  /** 课程插件未启用时不落库（核心页面不静态依赖插件模块）。 */
  enabled: boolean
  /** 作答数量变化时回调，供页面判定「所有题目都做完了」。 */
  onAnswersChange?: (n: number) => void
  children: React.ReactNode
}) {
  const [answers, setAnswers] = useState<SectionAnswers>({})
  const [epoch, setEpoch] = useState(0)
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const pending = useRef<Map<string, PendingAnswer>>(new Map())
  // 已加载过的小节，避免 StrictMode 下重复拉取闪烁
  const loadedSid = useRef<string>("")

  /** 立即提交所有防抖窗口内的答案；路由切换与页面关闭时都不能丢最后输入。 */
  const flushPending = useCallback((keepalive = false) => {
    timers.current.forEach((t) => clearTimeout(t))
    timers.current.clear()
    const writes = [...pending.current.values()]
    pending.current.clear()
    for (const item of writes) {
      void apiSave(
        item.cid,
        item.sid,
        item.blockId,
        item.value,
        item.submitted,
        item.correct,
        item.score,
        { keepalive },
      ).catch(() => {})
    }
  }, [])

  // 切换小节：先冲刷上一小节尚未落库的答案，再加载新小节作答
  useEffect(() => {
    flushPending()
    if (!enabled || !cid || !sid) {
      setAnswers({})
      loadedSid.current = ""
      return
    }
    let cancelled = false
    loadedSid.current = sid
    setAnswers({})
    void apiGet(cid, sid)
      .then((data) => {
        if (!cancelled) setAnswers(data ?? {})
      })
      .catch(() => {
        if (!cancelled) setAnswers({})
      })
    return () => {
      cancelled = true
      flushPending()
    }
  }, [cid, sid, enabled, flushPending])

  // 页面关闭/刷新时使用 keepalive，让浏览器在卸载页面后仍完成最后一次保存。
  useEffect(() => {
    const onPageHide = () => flushPending(true)
    window.addEventListener("pagehide", onPageHide)
    return () => {
      window.removeEventListener("pagehide", onPageHide)
      flushPending(true)
    }
  }, [flushPending])

  const save = useCallback<AnswerCtx["save"]>(
    (blockId, value, submitted, correct, score) => {
      if (!enabled || !cid || !sid) return
      // 本地先行：题目块状态不变，但「已作答」判定立刻生效
      setAnswers((prev) => ({
        ...prev,
        [blockId]: { value, submitted, correct: correct ?? null, score: score ?? null, savedAt: "" },
      }))
      const t = timers.current.get(blockId)
      if (t) clearTimeout(t)
      pending.current.set(blockId, { cid, sid, blockId, value, submitted, correct, score })
      timers.current.set(
        blockId,
        setTimeout(() => {
          timers.current.delete(blockId)
          pending.current.delete(blockId)
          void apiSave(cid, sid, blockId, value, submitted, correct, score).catch(() => {})
        }, SAVE_DEBOUNCE_MS),
      )
    },
    [cid, sid, enabled],
  )

  const reset = useCallback(() => {
    timers.current.forEach((t) => clearTimeout(t))
    timers.current.clear()
    pending.current.clear()
    setAnswers({})
    setEpoch((e) => e + 1)
    if (enabled && cid && sid) void apiClear(cid, sid).catch(() => {})
  }, [cid, sid, enabled])

  // 上报已作答题数（用值变化触发，避免每次保存都回调）
  const answeredCount = useMemo(
    () => Object.values(answers).reduce((sum, r) => sum + submittedUnits(r), 0),
    [answers],
  )
  const prevCount = useRef(answeredCount)
  useEffect(() => {
    if (prevCount.current !== answeredCount) {
      prevCount.current = answeredCount
      onAnswersChange?.(answeredCount)
    }
  }, [answeredCount, onAnswersChange])

  const value = useMemo<AnswerCtx>(() => ({ answers, save, reset, epoch }), [answers, save, reset, epoch])
  return <AnswerContext.Provider value={value}>{children}</AnswerContext.Provider>
}

function submittedUnits(record: { submitted: boolean; value: unknown }): number {
  const value = record.value as { examSubmittedCount?: unknown } | null
  if (value && typeof value === "object" && Number.isFinite(Number(value.examSubmittedCount))) {
    return Math.max(0, Number(value.examSubmittedCount))
  }
  return record.submitted || hasValue(record.value) ? 1 : 0
}

function hasValue(v: unknown): boolean {
  if (v == null) return false
  if (typeof v === "string") return v.trim().length > 0
  if (Array.isArray(v)) return v.length > 0
  return true
}

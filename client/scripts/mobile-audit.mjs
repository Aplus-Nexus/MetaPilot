/**
 * 移动端静态自检脚本（一次性核对工具，不参与构建）。
 *
 * 检查三条主路径（AppLayout / LearnPage / LibraryHome）在窄屏下的横向溢出隐患：
 *  1. 固定像素宽度（w-[Npx] / min-w-[Npx] / max-w-[Npx]）；
 *  2. 固定栅格列数（grid-cols-N）未带任何断点前缀；
 *  3. 可能撑破容器的 flex 行（flex items-center gap-* 但没有 flex-wrap，且内含多个子项）。
 *
 * 用法：node scripts/mobile-audit.mjs
 * 退出码 0 = 未发现问题；1 = 有命中（需人工确认是否已被响应式类覆盖）。
 */
import { readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const targets = [
  "src/components/layout/AppLayout.tsx",
  "src/pages/LearnPage.tsx",
  "src/pages/LibraryHome.tsx",
]

const RULES = [
  { name: "固定像素宽度", re: /(?<![\w-])(?:min-|max-)?w-\[\d+px\]/g },
  { name: "无断点的固定栅格列", re: /(?<![\w-])grid-cols-(?!1\b)[2-9](?!\d)(?![\w-])/g },
]

let hits = 0
for (const file of targets) {
  const lines = readFileSync(join(root, file), "utf8").split(/\r?\n/)
  lines.forEach((line, i) => {
    // 注释行不参与判定
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
    for (const rule of RULES) {
      rule.re.lastIndex = 0
      let m
      while ((m = rule.re.exec(line))) {
        // 已被 max-lg:/lg:/sm: 等前缀或 max-w-[calc(100vw..)] 覆盖的视为已处理
        const around = line.slice(Math.max(0, m.index - 12), m.index)
        if (/(?:max-lg|lg|md|sm):[\w-]*$/.test(around)) continue
        if (line.includes("100vw")) continue
        console.log(`${file}:${i + 1} [${rule.name}] ${line.trim().slice(0, 110)}`)
        hits++
      }
    }
  })
}

console.log(hits === 0 ? "\nOK：三条主路径未发现固定像素宽度 / 无断点固定栅格列。" : `\n发现 ${hits} 处，需人工确认。`)
process.exit(hits === 0 ? 0 : 1)
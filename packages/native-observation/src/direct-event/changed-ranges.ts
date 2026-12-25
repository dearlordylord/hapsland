/** Changed post-image character ranges of one text replacement, found by a bounded line diff. */
type Range = readonly [start: number, end: number]
type LinePair = readonly [before: number, after: number]

const MAX_EDIT_DISTANCE = 256

/** The one range of `after` left once the characters it shares with both ends of `before` are removed. */
export const changedEnvelope = (before: string, after: string): Range => {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  let beforeEnd = before.length
  let afterEnd = after.length
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1
    afterEnd -= 1
  }
  return [start, afterEnd]
}

const insertsNext = (furthest: Int32Array, center: number, diagonal: number, distance: number): boolean =>
  diagonal === -distance ||
  (diagonal !== distance && furthest[center + diagonal - 1]! < furthest[center + diagonal + 1]!)

const backtrack = (trace: ReadonlyArray<Int32Array>, center: number, x: number, y: number): LinePair[] => {
  const matches: LinePair[] = []
  for (let distance = trace.length - 1; distance >= 0; distance -= 1) {
    const furthest = trace[distance]!
    const diagonal = x - y
    const inserted = insertsNext(furthest, center, diagonal, distance)
    const previous = inserted ? diagonal + 1 : diagonal - 1
    const previousX = distance === 0 ? 0 : furthest[center + previous]!
    const snakeStart = distance === 0 || inserted ? previousX : previousX + 1
    while (x > snakeStart) {
      x -= 1
      y -= 1
      matches.push([x, y])
    }
    x = previousX
    y = previousX - previous
  }
  return matches.reverse()
}

/** Myers O(ND): index pairs of the lines a shortest edit script keeps. */
const keptLines = (before: ReadonlyArray<string>, after: ReadonlyArray<string>): LinePair[] | undefined => {
  const center = MAX_EDIT_DISTANCE + 1
  const furthest = new Int32Array(2 * center + 1)
  const trace: Int32Array[] = []
  for (let distance = 0; distance <= MAX_EDIT_DISTANCE; distance += 1) {
    trace.push(furthest.slice())
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      let x = insertsNext(furthest, center, diagonal, distance)
        ? furthest[center + diagonal + 1]!
        : furthest[center + diagonal - 1]! + 1
      while (x < before.length && x - diagonal < after.length && before[x] === after[x - diagonal]) x += 1
      furthest[center + diagonal] = x
      if (x >= before.length && x - diagonal >= after.length) return backtrack(trace, center, x, x - diagonal)
    }
  }
  return undefined
}

/** Matched line pairs, with the common head and tail matched first so an insertion keeps its own lines. */
const matchedLines = (before: ReadonlyArray<string>, after: ReadonlyArray<string>): LinePair[] | undefined => {
  const limit = Math.min(before.length, after.length)
  let head = 0
  while (head < limit && before[head] === after[head]) head += 1
  let tail = 0
  while (tail < limit - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1
  const middle = keptLines(before.slice(head, before.length - tail), after.slice(head, after.length - tail))
  if (middle === undefined) return undefined
  return [
    ...Array.from({ length: head }, (_, index): LinePair => [index, index]),
    ...middle.map(([x, y]): LinePair => [x + head, y + head]),
    ...Array.from({ length: tail }, (_, index): LinePair => [before.length - tail + index, after.length - tail + index])
  ]
}

const lineStarts = (lines: ReadonlyArray<string>): number[] => {
  const starts = [0]
  for (const line of lines) starts.push(starts.at(-1)! + line.length + 1)
  return starts
}

/**
 * One line rewritten as one line narrows to its changed characters. A larger block keeps its whole
 * lines, less surrounding whitespace: trimming shared characters there would cut into declarations
 * that were rewritten whole.
 */
const blockRange = (before: string, after: string, start: number, oneLine: boolean): Range => {
  const [from, to] = oneLine
    ? changedEnvelope(before, after)
    : [after.length - after.trimStart().length, after.trimEnd().length]
  // Trimming a blank block leaves `to` before `from`.
  return [start + from, start + Math.max(from, to)]
}

/**
 * Ordered half-open character ranges of `after` that differ from `before`; a deletion is an empty
 * range. Undefined when the two differ by more than the line edit-distance cap.
 */
export const changedRanges = (before: string, after: string): ReadonlyArray<Range> | undefined => {
  const beforeLines = before.split("\n")
  const afterLines = after.split("\n")
  const matches = matchedLines(beforeLines, afterLines)
  if (matches === undefined) return undefined
  const beforeStarts = lineStarts(beforeLines)
  const afterStarts = lineStarts(afterLines)
  const text = (source: string, starts: ReadonlyArray<number>, from: number, to: number) =>
    to > from ? source.slice(starts[from], starts[to]! - 1) : ""
  const ranges: Range[] = []
  let nextBefore = 0
  let nextAfter = 0
  for (const [x, y] of [...matches, [beforeLines.length, afterLines.length] as const]) {
    if (x > nextBefore || y > nextAfter)
      ranges.push(
        blockRange(
          text(before, beforeStarts, nextBefore, x),
          text(after, afterStarts, nextAfter, y),
          Math.min(afterStarts[nextAfter]!, after.length),
          x - nextBefore === 1 && y - nextAfter === 1
        )
      )
    nextBefore = x + 1
    nextAfter = y + 1
  }
  return ranges
}

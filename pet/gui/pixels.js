// Extras in the pig's style, as [x, y, width, color] runs. Color 0 is black and 1 is white.
const DIGITS = {
  0: "###,#.#,#.#,#.#,###", 1: ".#.,##.,.#.,.#.,###", 2: "###,..#,###,#..,###", 3: "###,..#,###,..#,###",
  4: "#.#,#.#,###,..#,..#", 5: "###,#..,###,..#,###", 6: "###,#..,###,#.#,###", 7: "###,..#,..#,.#.,.#.",
  8: "###,#.#,###,#.#,###", 9: "###,#.#,###,..#,###", "+": "...,.#.,###,.#.,..."
}
const HEART = [" ## ## ", "#oo#oo#", "#ooooo#", " #ooo# ", "  #o#  ", "   #   "]
const SMALL = [" # # ", "#o#o#", "#ooo#", " #o# ", "  #  "]
const SNORE = ["######", "#oooo#", "###o# ", " #o###", "#oooo#", "######"]

function draw(rows, left, top) {
  const runs = []
  rows.forEach((row, y) => {
    for (const m of row.matchAll(/#+|o+/g)) runs.push([left + m.index, top + y, m[0].length, m[0][0] === "#" ? 0 : 1])
  })
  return runs
}

// A white tag with a black edge, like the pig's speech bubble. It has its own grid so it can use smaller pixels.
function badge(count) {
  const glyphs = (count > 9 ? "9+" : String(count)).split("").map(c => DIGITS[c].split(","))
  const inner = glyphs.length * 4 + 1, blank = "#" + "o".repeat(inner) + "#", edge = " " + "#".repeat(inner) + " "
  const lines = [0, 1, 2, 3, 4].map(y => "#o" + glyphs.map(g => g[y].replace(/\./g, "o")).join("o") + "o#")
  return { w: inner + 2, h: 9, runs: draw([edge, blank, ...lines, blank, edge], 0, 0) }
}

// Two hearts rise in turn over six frames.
function hearts(frame) {
  return [...draw(HEART, 6 + (frame >> 1) % 2, 5 - frame % 6), ...draw(SMALL, 16 - (frame >> 1) % 2, 6 - (frame + 3) % 6)]
}

// Lying down is the last frame of the sheet's failed row, legs tucked. Dropping one row of the back makes him breathe.
function lying(sheet) {
  const all = sheet.frames[5][7], rows = new Set(all.map(r => r[1]))
  // The stars above his head end at the last empty row.
  let top = Math.max(...rows)
  while (rows.has(top - 1)) top--
  const flat = all.filter(r => r[1] >= top)
  const low = flat.filter(r => r[1] !== top + 3).map(([x, y, n, c]) => [x, y < top + 3 ? y + 1 : y, n, c])
  return [flat, flat, flat, low, low, low]
}

const snore = frame => draw(SNORE, 9 + frame % 2, 9 - frame)

// Counts strokes that change direction. True once the cursor has gone back and forth three times.
function petting() {
  let far = null, way = 0, turns = []
  return (x, now) => {
    if (far === null) { far = x; return false }
    if (way && (x - far) * way >= 0) { far = x; return false }
    // The first move only sets the direction, so a stroke can start anywhere on him.
    if (Math.abs(x - far) < (way ? 30 : 4)) return false
    if (way) turns = [...turns.filter(t => now - t < 3000), now]
    way = Math.sign(x - far)
    far = x
    return turns.length >= 5
  }
}

module.exports = { badge, hearts, lying, petting, snore }

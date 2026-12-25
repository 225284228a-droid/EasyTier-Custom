import { readFileSync } from 'node:fs'
import { URL as NodeURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new NodeURL('../src/components/NetworkTopologyGlobe.vue', import.meta.url), 'utf8')
const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)?.[1] ?? ''
const style = source.match(/<style scoped>([\s\S]*?)<\/style>/)?.[1] ?? ''

function ruleBody(selector: string): string {
  const start = style.indexOf(`${selector} {`)
  expect(start, `${selector} rule exists`).toBeGreaterThanOrEqual(0)
  const bodyStart = style.indexOf('{', start) + 1
  const end = style.indexOf('}', bodyStart)
  expect(end, `${selector} rule closes`).toBeGreaterThan(bodyStart)
  return style.slice(bodyStart, end)
}

describe('globe label pointer isolation', () => {
  it('keeps the label layer and every label descendant out of hit testing and text selection', () => {
    const labels = ruleBody('.globe-labels')
    expect(labels).toMatch(/pointer-events:\s*none/)
    expect(labels).toMatch(/user-select:\s*none/)
    expect(labels).toMatch(/-webkit-user-select:\s*none/)

    // Runtime label DOM is inserted without scope attributes, so the deep
    // universal rule is what reaches stacks, cards, names, stats and leaders.
    const descendants = ruleBody('.globe-labels :deep(*)')
    expect(descendants).toMatch(/pointer-events:\s*none/)
    expect(descendants).toMatch(/user-select:\s*none/)
    expect(descendants).toMatch(/-webkit-user-select:\s*none/)

    // No label rule may opt back into pointer input or selection.
    expect(style).not.toMatch(/pointer-events:\s*auto/)
    for (const selector of ['.globe-labels :deep(.globe-label-stack)', '.globe-labels :deep(.globe-flow-name)'])
      expect(ruleBody(selector)).not.toMatch(/pointer-events|user-select/)

    // The stage never selects label/fallback text, and the fallback overlay
    // cannot cover the globe with its own hit target.
    expect(ruleBody('.globe-stage')).toMatch(/user-select:\s*none/)
    const fallback = ruleBody('.globe-fallback')
    expect(fallback).toMatch(/pointer-events:\s*none/)
    expect(fallback).toMatch(/user-select:\s*none/)
    expect(fallback).toMatch(/-webkit-user-select:\s*none/)
  })

  it('builds label stacks without intercepting or capturing pointer input', () => {
    const syncStart = script.indexOf('function syncLabelStacks()')
    const syncEnd = script.indexOf('function projectedAnchor', syncStart)
    expect(syncStart, 'syncLabelStacks exists').toBeGreaterThanOrEqual(0)
    expect(syncEnd, 'syncLabelStacks is bounded').toBeGreaterThan(syncStart)
    const sync = script.slice(syncStart, syncEnd)
    expect(sync).not.toMatch(/addEventListener|stopPropagation|stopImmediatePropagation|setPointerCapture/)
    // Labels are plain annotations; no pointer handler may stop events from
    // reaching the stage's OrbitControls and click selection listeners.
    expect(script).not.toMatch(/stopPropagation|stopImmediatePropagation|setPointerCapture/)
  })
})

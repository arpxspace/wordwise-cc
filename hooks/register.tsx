import type { EngineInterface, Register, RenderElement, RenderNode } from 'claude-code'

import { isDimmed, padTo, plan, shortHash, splitGlossary } from './glossary'
import type { Card, Glossary, Piece, PlanBlock, PlanLine, Style } from './glossary'
import { GLOSSARY_RULE } from './rule'

type Site = Parameters<EngineInterface['ui']['resolve']>[0] & {
  requestId: string
  viewport?: { columns: number; isFullscreen?: boolean }
}

type Reply = {
  glossary: Glossary
  isFirstOfReply: boolean
  onScreen: { first: number; last: number } | null
  bright: readonly string[]
}

// Draws a reply that opens with a glossary block without the block: each term
// in the text is underlined, and the pointer resting on one opens a card with
// its meaning. Only the fullscreen terminal reports the pointer, so every
// other drawing is left to the engine, glossary block and all.
export const register: Register = (on, options) => {
  // The rule goes in the system prompt, so Claude writes the block in every
  // session. Turned off in /config, Claude writes it only if CLAUDE.md asks.
  if (options.askForGlossary !== false) {
    on('prompt.compose', async ($, e, next) => {
      const composed = await next(e)
      return { sections: [...composed.sections, { id: 'wordwise-cc:glossary', text: GLOSSARY_RULE, scope: 'session' }] }
    })
  }

  const DRAWS_REPLIES = { plugin: 'wordwise-cc', key: 'drawsReplies' } as const
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.state.set(DRAWS_REPLIES, true)
    return started
  })
  on('turn.start', async ($, e, next) => {
    await $.state.set(DRAWS_REPLIES, true)
    return next(e)
  })

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.viewport?.isFullscreen !== true || e.props.isSummary) {
      return next(e)
    }
    const glossary = splitGlossary(e.props.text)
    if (glossary === null) {
      return next(e)
    }
    return drawReply($, e as Site, { glossary, isFirstOfReply: e.props.isFirstOfReply, onScreen: e.props.onScreen ?? null, bright: [] })
  })

  on('ui.render', { plugin: 'wordwise-cc', component: 'reply' }, async ($, e) => {
    if (e.surface !== 'terminal' || e.viewport?.isFullscreen !== true) {
      const { Box } = $.ui.resolve(e)
      return <Box />
    }
    const glossary = splitGlossary(e.props.text) ?? { terms: [], body: e.props.text }
    return drawReply($, e as Site, { glossary, isFirstOfReply: e.props.isFirstOfReply, onScreen: e.props.onScreen ?? null, bright: e.props.bright })
  })
}

function drawReply($: EngineInterface, e: Site, reply: Reply): RenderElement {
  const { Box, Text, Markdown } = $.ui.resolve(e)
  // Two cells for the bullet, one spare so a line never touches the edge.
  const width = Math.max(20, (e.viewport?.columns ?? 80) - 3)
  const { blocks } = plan(reply.glossary, width, reply.onScreen)
  const prefix = `ww${shortHash(e.requestId)}-`

  // Only the styles a piece has: a prop left undefined is not sent.
  const textProps = (style: Style, isHeading: boolean, dim: boolean) => {
    const props: { bold?: true; italic?: true; strikethrough?: true; color?: string; dimColor?: true } = {}
    if (style.bold || isHeading) props.bold = true
    if (style.italic) props.italic = true
    if (style.strike) props.strikethrough = true
    if (style.code) props.color = 'permission'
    else if (style.link) props.color = 'suggestion'
    if (dim) props.dimColor = true
    return props
  }

  const card = (c: Card, top: number) => (
    <Box
      position="absolute"
      top={top}
      left={c.left}
      width={c.width}
      height={c.height}
      display="none"
      hover={{ display: 'flex', scope: prefix + c.occ }}
      flexDirection="column"
      borderStyle="round"
      borderColor="suggestion"
    >
      <Text bold color="suggestion" wrap="truncate">
        {` ${padTo(c.term, c.width - 4)} `}
      </Text>
      {c.lines.map(l => (
        <Text wrap="truncate">{` ${padTo(l, c.width - 4)} `}</Text>
      ))}
    </Box>
  )

  const piece = (p: Piece, isHeading: boolean, dim: boolean) =>
    p.occ === undefined ? (
      <Text {...textProps(p.style, isHeading, dim)}>{p.text}</Text>
    ) : (
      <Text
        {...textProps(p.style, isHeading, dim)}
        underline
        hover={{ scope: prefix + p.occ, color: 'suggestion' }}
      >
        {p.text}
      </Text>
    )

  const line = (words: PlanLine, isHeading: boolean, dim: boolean) => (
    <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
      {words.map(w =>
        w.cards.length === 0 && w.parts.length === 1 && w.parts[0] ? (
          piece(w.parts[0], isHeading, dim)
        ) : (
          <Box flexDirection="row" flexShrink={0}>
            {w.parts.map(p => piece(p, isHeading, dim))}
            {w.cards.map(c => card(c, -c.height))}
          </Box>
        ),
      )}
    </Box>
  )

  const body = (b: PlanBlock): RenderNode => {
    const dim = isDimmed(b.text, reply.bright)
    if (b.kind === 'raw') {
      return dim ? <Markdown text={b.text} dimColor /> : <Markdown text={b.text} />
    }
    if (b.kind === 'para') {
      return <Box flexDirection="column">{b.lines.map(l => line(l, b.heading, dim))}</Box>
    }
    return (
      <Box flexDirection="column">
        {b.items.map(item => (
          <Box flexDirection="row" paddingLeft={item.indent}>
            <Box flexShrink={0}>
              {dim ? <Text dimColor>{`${item.marker} `}</Text> : <Text>{`${item.marker} `}</Text>}
            </Box>
            <Box flexDirection="column" flexGrow={1} flexShrink={1}>
              {item.lines.map(l => line(l, false, dim))}
            </Box>
          </Box>
        ))}
      </Box>
    )
  }

  // A block whose cards open below it holds every later block, its cards
  // last, so they paint over the text beneath and not the other way round.
  const draw = (from: number): RenderNode[] => {
    const out: RenderNode[] = []
    for (let i = from; i < blocks.length; i++) {
      const b = blocks[i]
      if (b === undefined) continue
      const marginTop = i === 0 ? 0 : 1
      if (b.kind !== 'raw' && b.below.length > 0) {
        out.push(
          <Box flexDirection="column" marginTop={marginTop}>
            {body(b)}
            <Box flexDirection="column">
              {draw(i + 1)}
              {b.below.map(c => card(c, 0))}
            </Box>
          </Box>,
        )
        return out
      }
      out.push(
        <Box flexDirection="column" marginTop={marginTop}>
          {body(b)}
        </Box>,
      )
    }
    return out
  }

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection="row">
        <Box width={2} flexShrink={0}>
          <Text color="text">{reply.isFirstOfReply ? '⏺' : ' '}</Text>
        </Box>
        <Box flexDirection="column" flexGrow={1} flexShrink={1}>
          {draw(0)}
        </Box>
      </Box>
    </Box>
  )
}

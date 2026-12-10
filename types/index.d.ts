declare module 'claude-code' {
  interface PluginComponents {
    'wordwise-cc': {
      reply: {
        text: string
        isFirstOfReply: boolean
        onScreen?: { first: number; last: number; of: number } | null
        bright: string[]
      }
    }
  }
  interface PluginState {
    'wordwise-cc': {
      drawsReplies: boolean
    }
  }
}

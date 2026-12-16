import { useState } from 'react'
import { Box, Text, useInput } from 'ink'

export interface TextPromptProps {
  label: string
  placeholder?: string
  onSubmit: (value: string) => void
  onCancel?: () => void
  isFocused?: boolean
}

/**
 * Paste-friendly Ink text prompt for OAuth authorization codes.
 * Handles multi-character paste chunks across Windows Terminal, macOS Terminal, iTerm2, and Linux terminals.
 */
export function TextPrompt({
  label,
  placeholder = '',
  onSubmit,
  onCancel,
  isFocused = true,
}: TextPromptProps) {
  const [value, setValue] = useState('')

  useInput(
    (input, key) => {
      if (!isFocused) return
      if (key.escape && onCancel) {
        onCancel()
        return
      }
      if (key.return) {
        onSubmit(value.trim())
        return
      }
      if (key.backspace || key.delete) {
        setValue((prev) => prev.slice(0, -1))
        return
      }
      if (key.ctrl && input === 'u') {
        setValue('')
        return
      }
      if (key.ctrl || key.meta || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || key.tab) {
        return
      }
      if (input) {
        const cleaned = input.replace(/[\r\n]+/g, '')
        if (cleaned) setValue((prev) => prev + cleaned)
      }
    },
    { isActive: isFocused },
  )

  return (
    <Box flexDirection="column">
      <Text bold>{label}</Text>
      <Box marginTop={1} borderStyle="round" borderColor="cyan" paddingX={1}>
        {value.length > 0 ? (
          <Text>
            {value}
            <Text color="cyan">▌</Text>
          </Text>
        ) : (
          <Text color="gray">
            {placeholder}
            <Text color="cyan">▌</Text>
          </Text>
        )}
      </Box>
      <Box marginTop={1}>
        <Text color="gray" dimColor>
          Press Enter to submit · Ctrl+U to clear · Esc to cancel
        </Text>
      </Box>
    </Box>
  )
}

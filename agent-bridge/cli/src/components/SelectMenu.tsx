import { useState } from 'react'
import { Box, Text, useInput } from 'ink'

export interface SelectOption<T extends string = string> {
  label: string
  value: T
  hint?: string
  disabled?: boolean
}

export interface SelectMenuProps<T extends string = string> {
  options: readonly SelectOption<T>[]
  onSelect: (value: T) => void
  onCancel?: () => void
  isFocused?: boolean
}

export function SelectMenu<T extends string = string>({
  options,
  onSelect,
  onCancel,
  isFocused = true,
}: SelectMenuProps<T>) {
  const [index, setIndex] = useState(() => {
    const firstEnabled = options.findIndex((opt) => !opt.disabled)
    return firstEnabled >= 0 ? firstEnabled : 0
  })

  useInput(
    (input, key) => {
      if (!isFocused || options.length === 0) return
      if (key.escape && onCancel) {
        onCancel()
        return
      }
      if (key.upArrow || input === 'k') {
        setIndex((current) => {
          for (let step = 1; step <= options.length; step += 1) {
            const next = (current - step + options.length) % options.length
            if (!options[next]?.disabled) return next
          }
          return current
        })
        return
      }
      if (key.downArrow || input === 'j') {
        setIndex((current) => {
          for (let step = 1; step <= options.length; step += 1) {
            const next = (current + step) % options.length
            if (!options[next]?.disabled) return next
          }
          return current
        })
        return
      }
      if (key.return) {
        const chosen = options[index]
        if (chosen && !chosen.disabled) onSelect(chosen.value)
      }
    },
    { isActive: isFocused },
  )

  return (
    <Box flexDirection="column">
      {options.map((option, i) => {
        const active = i === index
        return (
          <Box key={option.value} flexDirection="row">
            <Text color={option.disabled ? 'gray' : active ? 'cyan' : undefined} bold={active}>
              {active ? '❯ ' : '  '}
              {option.label}
            </Text>
            {option.hint ? (
              <Text color="gray" dimColor>
                {'  '}
                {option.hint}
              </Text>
            ) : null}
          </Box>
        )
      })}
    </Box>
  )
}

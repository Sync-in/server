import { computed, signal } from '@angular/core'

export function createRetryCountdown(language: () => string) {
  const remaining = signal(0)
  let timer: ReturnType<typeof setInterval> | null = null

  function clear(): void {
    if (timer !== null) clearInterval(timer)
    timer = null
    remaining.set(0)
  }

  function start(delay: number, onExpired?: () => void): void {
    clear()
    // The deadline keeps the countdown accurate when the browser throttles background timers.
    const retryAt = Date.now() + delay * 1000
    const update = () => {
      const secondsLeft = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000))
      if (secondsLeft === 0) {
        clear()
        onExpired?.()
      } else {
        remaining.set(secondsLeft)
      }
    }
    update()
    if (remaining() > 0) timer = setInterval(update, 1000)
  }

  return {
    remaining: remaining.asReadonly(),
    label: computed(() => new Intl.RelativeTimeFormat(language(), { numeric: 'always' }).format(remaining(), 'second')),
    start,
    clear
  }
}

import { afterEach, describe, expect, it, vi } from 'vitest'
import { applySearchAutofocus, scheduleSearchAutofocus, searchAutofocusEligible } from '../../src/client/components/Ops'

/**
 * SYS-02 / #72 regression: the 40 ms SearchForm autofocus timer must be
 * non-stealing. Reproduces the late-timer race deterministically with fake
 * timers: mount (search already focused) → user types + submits → ArrowDown
 * moves focus to the first result button at 10 ms → the 40 ms timer fires.
 * Before the fix it called focus()+select() on the search input and stole
 * focus back (failure screenshot showed "Demo Para" selected); now it must
 * leave the result button focused and must not select the search text.
 */

function fakeInput(): HTMLInputElement & { focus: ReturnType<typeof vi.fn>; select: ReturnType<typeof vi.fn> } {
  return { tagName: 'INPUT', focus: vi.fn(), select: vi.fn() } as unknown as HTMLInputElement & { focus: ReturnType<typeof vi.fn>; select: ReturnType<typeof vi.fn> }
}

function fakeElement(tagName: string): Element & { focus: ReturnType<typeof vi.fn> } {
  return { tagName, focus: vi.fn(), select: vi.fn() } as unknown as Element & { focus: ReturnType<typeof vi.fn> }
}

describe('SearchForm non-stealing autofocus timer (SYS-02 / #72)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('late timer does NOT steal focus or select search text after ArrowDown moved focus to the first result button', () => {
    vi.useFakeTimers()
    const input = fakeInput()
    const firstResultButton = fakeElement('BUTTON')
    let active: Element | null = input // initial autoFocus landed on the search input

    const cancel = scheduleSearchAutofocus({ getInput: () => input, getActiveElement: () => active, delayMs: 40 })
    // User types "Demo Para", presses Enter, and ArrowDown focuses the first result row before the 40 ms timer fires.
    vi.advanceTimersByTime(10)
    active = firstResultButton
    vi.advanceTimersByTime(30)

    expect(active).toBe(firstResultButton)
    expect(input.focus).not.toHaveBeenCalled()
    expect(input.select).not.toHaveBeenCalled()
    expect(firstResultButton.focus).not.toHaveBeenCalled()
    cancel()
  })

  it('still autofocuses and selects when focus is on the body or already on the search input', () => {
    vi.useFakeTimers()
    // Body (nothing focused yet): initial autofocus should still focus + select.
    const inputOnBody = fakeInput()
    const cancelBody = scheduleSearchAutofocus({ getInput: () => inputOnBody, getActiveElement: () => fakeElement('BODY'), delayMs: 40 })
    vi.advanceTimersByTime(39)
    expect(inputOnBody.focus).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(inputOnBody.focus).toHaveBeenCalledTimes(1)
    expect(inputOnBody.select).toHaveBeenCalledTimes(1)
    cancelBody()

    // Already focused search (browser autoFocus attribute): select the initial query text.
    const inputAlreadyFocused = fakeInput()
    let active: Element | null = inputAlreadyFocused
    const cancelInput = scheduleSearchAutofocus({ getInput: () => inputAlreadyFocused, getActiveElement: () => active, delayMs: 40 })
    vi.advanceTimersByTime(40)
    expect(inputAlreadyFocused.focus).toHaveBeenCalledTimes(1)
    expect(inputAlreadyFocused.select).toHaveBeenCalledTimes(1)
    active = fakeElement('BODY')
    cancelInput()
  })

  it('does not select over text the operator already typed before the late timer fires', () => {
    vi.useFakeTimers()
    const input = fakeInput()
    let active: Element | null = input
    let typed = false
    const cancel = scheduleSearchAutofocus({ getInput: () => input, getActiveElement: () => active, delayMs: 40, allowSelect: () => !typed })
    vi.advanceTimersByTime(10)
    typed = true // the operator typed inside the 40 ms window
    vi.advanceTimersByTime(30)
    expect(input.focus).toHaveBeenCalledTimes(1) // focusing the already-focused field is harmless
    expect(input.select).not.toHaveBeenCalled() // selecting would replace the typed text with the next keys
    active = fakeElement('BODY')
    cancel()
  })

  it('never steals from another input, textarea, select, link or contenteditable; cleanup cancels a pending timer', () => {
    for (const tag of ['INPUT', 'TEXTAREA', 'SELECT', 'A', 'CONTENTEDITABLE']) {
      expect(searchAutofocusEligible(fakeElement(tag), fakeInput()), tag).toBe(false)
    }
    expect(searchAutofocusEligible(fakeElement('BODY'), fakeInput())).toBe(true)
    expect(searchAutofocusEligible(fakeElement('HTML'), fakeInput())).toBe(true)
    expect(searchAutofocusEligible(null, fakeInput())).toBe(true)
    expect(searchAutofocusEligible(fakeElement('BODY'), null)).toBe(false)

    vi.useFakeTimers()
    const input = fakeInput()
    const otherInput = fakeElement('INPUT')
    expect(applySearchAutofocus(input, otherInput)).toBe(false)
    expect(input.focus).not.toHaveBeenCalled()
    expect(input.select).not.toHaveBeenCalled()
    expect(applySearchAutofocus(input, fakeElement('BODY'))).toBe(true)
    expect(input.focus).toHaveBeenCalledTimes(1)
    expect(input.select).toHaveBeenCalledTimes(1)

    // Unmount before the timer fires: cleanup clears it, so nothing focuses later.
    const lateInput = fakeInput()
    const cancel = scheduleSearchAutofocus({ getInput: () => lateInput, getActiveElement: () => fakeElement('BODY'), delayMs: 40 })
    cancel()
    vi.advanceTimersByTime(40)
    expect(lateInput.focus).not.toHaveBeenCalled()
    expect(lateInput.select).not.toHaveBeenCalled()
  })
})

let drawerOpenFlag = false

export function setNimiDrawerOpenFlag(open: boolean): void {
  drawerOpenFlag = open
}

export function isNimiDrawerOpen(): boolean {
  return drawerOpenFlag
}

function isEditableElement(node: EventTarget | null): boolean {
  if (!node || typeof node !== 'object') return false
  const el = node as Partial<HTMLElement>
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'NIMI-SHELL' || tag === 'NIMI-MODEL-PILL') {
    return true
  }
  if (el.isContentEditable) {
    return true
  }
  if (typeof el.getAttribute === 'function') {
    const role = el.getAttribute('role')
    if (role === 'textbox' || role === 'combobox' || role === 'dialog') {
      return true
    }
  }
  return false
}

/**
 * Prevents Qwerty Learner's global window keydown listeners from hijacking
 * typing inside the Nimi AI Tutor drawer, Nimi Center shadow DOM, or any form
 * input / dialog.
 */
export function shouldIgnoreGlobalTypingKey(event: KeyboardEvent): boolean {
  if (drawerOpenFlag) {
    return true
  }
  if (isEditableElement(event.target)) {
    return true
  }
  if (typeof document !== 'undefined' && isEditableElement(document.activeElement)) {
    return true
  }
  if (typeof event.composedPath === 'function') {
    for (const node of event.composedPath()) {
      if (isEditableElement(node)) {
        return true
      }
    }
  }
  return false
}

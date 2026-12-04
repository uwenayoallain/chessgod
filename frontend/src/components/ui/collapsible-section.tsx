export const OPEN_SECTION_EVENT = 'chessgod:open-section'

/**
 * Show a page by id and scroll to it: how a link elsewhere ("Go" on a quest)
 * reaches a Review or Explore page that is not on screen. The panels listen
 * for OPEN_SECTION_EVENT and switch to the page.
 */
export function revealSection(id: string) {
  window.dispatchEvent(new CustomEvent(OPEN_SECTION_EVENT, { detail: id }))
  window.requestAnimationFrame(() => {
    const target =
      document.querySelector(`[data-section-id="${id}"]`) ?? document.getElementById(id)
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    target?.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' })
  })
}

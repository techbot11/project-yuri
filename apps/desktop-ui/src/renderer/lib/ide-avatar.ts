/** In Yuri IDE the avatar stays calm (small, slow) unless something is actually happening. */
export function avatarCalm(p: { listening: boolean; speaking: boolean; working: boolean; needsYou: boolean }): boolean {
  return !p.listening && !p.speaking && !p.working && !p.needsYou
}

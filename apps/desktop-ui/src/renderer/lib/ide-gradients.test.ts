import { describe, expect, it } from 'vitest'
import { customGradient, gradientCss, gradientStops } from './ide-gradients'

describe('group gradients', () => {
  it('built-in, custom and unknown ids', () => {
    expect(gradientStops('ocean')).toEqual({ from: '#38bdf8', to: '#6366f1' })
    expect(gradientStops('custom:#112233:#aabbcc')).toEqual({ from: '#112233', to: '#aabbcc' })
    expect(gradientStops('custom:red:blue')).toEqual(gradientStops('ember'))
    expect(gradientCss('forest')).toBe('linear-gradient(135deg, #34d399 0%, #0d9488 100%)')
  })
  it('a custom gradient needs two hex colours', () => {
    expect(customGradient('#000000', '#ffffff')).toBe('custom:#000000:#ffffff')
    expect(customGradient('#000', '#ffffff')).toBeNull()
  })
})

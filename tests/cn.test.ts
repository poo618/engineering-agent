import { describe, expect, test } from 'bun:test'
import { cn } from '../src/lib/cn'

describe('cn', () => {
  test('joins class names', () => {
    expect(cn('px-2', 'py-1')).toBe('px-2 py-1')
  })

  test('drops falsy values', () => {
    expect(cn('px-2', false, undefined, null, '', 'py-1')).toBe('px-2 py-1')
  })

  test('resolves conditional objects and arrays', () => {
    expect(cn(['px-2', { 'py-1': true, 'mt-4': false }])).toBe('px-2 py-1')
  })

  test('lets a later utility win a tailwind conflict', () => {
    expect(cn('px-2', 'px-4')).toBe('px-4')
    expect(cn('text-red-500', 'text-blue-500')).toBe('text-blue-500')
  })

  test('keeps conflicting utilities that target different axes', () => {
    expect(cn('px-2', 'py-4')).toBe('px-2 py-4')
  })
})

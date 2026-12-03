import { createNode } from '@formkit/core'
import { createLibraryPlugin } from '../src/index'
import formatsOptions, { normalizeOptions } from '../src/features/options'
import { describe, expect, it } from 'vitest'

const optionsLibrary = createLibraryPlugin({
  foo: {
    type: 'input',
    features: [formatsOptions],
    props: ['options', 'optionsLoader'],
  },
})

const createOptionsNode = (options: unknown) =>
  createNode({
    plugins: [optionsLibrary],
    props: {
      type: 'foo',
      attrs: {
        options,
      },
    },
  })

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('options', () => {
  it('can convert an array of strings', () => {
    const node = createNode({
      plugins: [
        createLibraryPlugin({
          foo: {
            type: 'input',
            features: [formatsOptions],
            props: ['options'],
          },
        }),
      ],
      props: {
        type: 'foo',
        attrs: {
          options: ['foo', 'bar'],
        },
      },
    })
    expect(node.props.options).toEqual([
      {
        label: 'foo',
        value: 'foo',
      },
      {
        label: 'bar',
        value: 'bar',
      },
    ])
  })
  it('can recursively handle options with nested groups', () => {
    const testOptionsWithGroups = [
      {
        group: 'FormKit',
        options: ['#ff985d', '#f7ce68', '#FFFFFF', '#2b2b35'],
      },
      {
        group: 'Other',
        options: [
          {
            label: 'Red',
            value: '#ff0000',
          },
        ],
      },
    ]
    const normalizedOptionsWithGroups = normalizeOptions(testOptionsWithGroups)
    expect(normalizedOptionsWithGroups).toEqual([
      {
        group: 'FormKit',
        options: [
          {
            label: '#ff985d',
            value: '#ff985d',
          },
          {
            label: '#f7ce68',
            value: '#f7ce68',
          },
          {
            label: '#FFFFFF',
            value: '#FFFFFF',
          },
          {
            label: '#2b2b35',
            value: '#2b2b35',
          },
        ],
      },
      {
        group: 'Other',
        options: [
          {
            label: 'Red',
            value: '#ff0000',
          },
        ],
      },
    ])
  })
  it('can recursively handle options with groups of masked values', () => {
    expect(
      normalizeOptions([
        {
          group: 'Foo',
          options: [
            { label: 'A', value: 0 },
            { label: 'B', value: 1 },
          ],
        },
        {
          group: 'Bar',
          options: [
            { label: 'D', value: 3 },
            { label: 'E', value: 4 },
          ],
        },
      ])
    ).toEqual([
      {
        group: 'Foo',
        options: [
          { __original: 0, label: 'A', value: '__mask_1' },
          { __original: 1, label: 'B', value: '__mask_2' },
        ],
      },
      {
        group: 'Bar',
        options: [
          { __original: 3, label: 'D', value: '__mask_3' },
          { __original: 4, label: 'E', value: '__mask_4' },
        ],
      },
    ])
  })

  it('can take a function and sets the optionsLoader prop and assigns an empty array', () => {
    const node = createNode({
      plugins: [
        createLibraryPlugin({
          foo: {
            type: 'input',
            features: [formatsOptions],
            props: ['options'],
          },
        }),
      ],
      props: {
        type: 'foo',
        attrs: {
          options: () => new Promise(() => {}),
        },
      },
    })
    expect(node.props.options).toEqual([])
    expect(node.props.optionsLoader).toBeDefined()
  })
})

describe('normalizeOptions does not mutate user options (#1550)', () => {
  it('leaves non-string option values and groups untouched', () => {
    const original = [
      { label: 'One', value: 1 },
      { label: 'Obj', value: { id: 2 } },
      { group: 'G', options: [{ label: 'Three', value: 3 }] },
      { label: 'Str', value: 's' },
    ]
    const snapshot = JSON.parse(JSON.stringify(original))
    const normalized = normalizeOptions(original as any) as any[]
    expect(original).toEqual(snapshot)
    expect(normalized[0].value).toMatch(/^__mask_\d+$/)
    expect(normalized[0].__original).toBe(1)
    expect('__original' in normalized[0]).toBe(true)
    expect(normalized[1].__original).toEqual({ id: 2 })
    expect(normalized[2].options[0].__original).toBe(3)
    expect(original[2].options![0]).toEqual({ label: 'Three', value: 3 })
    // String values are passed through as-is (same object).
    expect(normalized[3]).toBe(original[3])
    // Spreading / serializing the normalized option shows the masked view.
    expect({ ...normalized[0] }).toEqual({ label: 'One', value: normalized[0].value, __original: 1 })
  })

  it('forwards other reads to the original (e.g. labels changed in place)', () => {
    const option = { label: 'Before', value: 1 }
    const [normalized] = normalizeOptions([option]) as any[]
    option.label = 'After'
    expect(normalized.label).toBe('After')
  })
})

describe('options loading', () => {
  it('fills and normalizes options once the loader resolves', async () => {
    let resolveLoader: (options: unknown) => void = () => {}
    const loaderPromise = new Promise((resolve) => {
      resolveLoader = resolve
    })
    const node = createOptionsNode(() => loaderPromise)
    expect(node.props.options).toEqual([])
    await flush()
    expect(node.store.optionsLoading?.value).toBe(true)
    resolveLoader([
      { label: 'One', value: 1 },
      { label: 'Two', value: 2 },
    ])
    await flush()
    expect(node.props.options).toEqual([
      { __original: 1, label: 'One', value: '__mask_1' },
      { __original: 2, label: 'Two', value: '__mask_2' },
    ])
    expect(node.store.optionsLoading).toBeUndefined()
  })

  it('ignores a late response when a newer loader request supersedes it', async () => {
    let resolveFirst: (options: unknown) => void = () => {}
    const firstRequest = new Promise((resolve) => {
      resolveFirst = resolve
    })
    const node = createOptionsNode(() => firstRequest)
    await flush()
    const firstToken = node.props._optionsLoadToken
    // A new loader function is assigned before the first request comes back.
    const secondLoader = () =>
      Promise.resolve([{ label: 'Second', value: 'second' }])
    node.props.options = secondLoader
    await flush()
    const secondToken = node.props._optionsLoadToken
    expect(secondToken).not.toBe(firstToken)
    expect(node.props.options).toEqual([
      { label: 'Second', value: 'second' },
    ])
    // Now the stale, first request resolves — it must not overwrite anything.
    resolveFirst([{ label: 'Stale', value: 'stale' }])
    await flush()
    expect(node.props.options).toEqual([
      { label: 'Second', value: 'second' },
    ])
  })

  it('pools a shared in-flight loader across nodes and caches its result', async () => {
    let calls = 0
    const sharedLoader = () => {
      calls++
      return Promise.resolve(['alpha', 'beta'])
    }
    const nodeA = createOptionsNode(sharedLoader)
    const nodeB = createOptionsNode(sharedLoader)
    await flush()
    expect(calls).toBe(1)
    await flush()
    expect(calls).toBe(1)
    expect(nodeA.props.options).toEqual([
      { label: 'alpha', value: 'alpha' },
      { label: 'beta', value: 'beta' },
    ])
    expect(nodeB.props.options).toEqual([
      { label: 'alpha', value: 'alpha' },
      { label: 'beta', value: 'beta' },
    ])
    // The two nodes keep independent option arrays (no shared state).
    expect(nodeA.props.options).not.toBe(nodeB.props.options)
    // A later node binding the same loader reuses the cached result without
    // issuing another request.
    const nodeC = createOptionsNode(sharedLoader)
    await flush()
    expect(calls).toBe(1)
    expect(nodeC.props.options).toEqual([
      { label: 'alpha', value: 'alpha' },
      { label: 'beta', value: 'beta' },
    ])
  })

  it('surfaces a loader failure as an error message and clears it on retry', async () => {
    let shouldFail = true
    const node = createOptionsNode(() => {
      if (shouldFail) return Promise.reject(new Error('boom'))
      return Promise.resolve(['recovered'])
    })
    await flush()
    expect(node.store.optionsLoading).toBeUndefined()
    expect(node.store.optionsLoadError).toMatchObject({
      type: 'error',
      value: 'boom',
      visible: true,
    })
    shouldFail = false
    node.props.options = node.props.optionsLoader
    await flush()
    expect(node.store.optionsLoadError).toBeUndefined()
    expect(node.props.options).toEqual([
      { label: 'recovered', value: 'recovered' },
    ])
  })

  it('static options cancel any in-flight request for the node', async () => {
    let resolveRequest: (options: unknown) => void = () => {}
    const request = new Promise((resolve) => {
      resolveRequest = resolve
    })
    const node = createOptionsNode(() => request)
    await flush()
    const token = node.props._optionsLoadToken
    node.props.options = ['static']
    expect(node.props._optionsLoadToken).toBe(-1)
    resolveRequest([{ label: 'Late', value: 'late' }])
    await flush()
    expect(node.props.options).toEqual([
      { label: 'static', value: 'static' },
    ])
    expect(token).toBeGreaterThan(0)
  })

  it('never applies a response after the node has been destroyed', async () => {
    let resolveRequest: (options: unknown) => void = () => {}
    const request = new Promise((resolve) => {
      resolveRequest = resolve
    })
    const node = createOptionsNode(() => request)
    await flush()
    expect(node.store.optionsLoading?.value).toBe(true)
    node.destroy()
    expect(node.store.optionsLoading).toBeUndefined()
    resolveRequest([{ label: 'Late', value: 'late' }])
    await flush()
    expect(node.props.options).toEqual([])
  })
})

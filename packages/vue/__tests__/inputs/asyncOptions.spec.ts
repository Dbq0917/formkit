import FormKit from '../../src/FormKit'
import { plugin } from '../../src/plugin'
import { defaultConfig } from '../../src'
import { mount } from '@vue/test-utils'
import { getNode } from '@formkit/core'
import { token } from '@formkit/utils'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'

const global: Record<string, Record<string, any>> = {
  global: {
    plugins: [[plugin, defaultConfig]],
  },
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('async options', () => {
  it('shows the loading state and rendered options on a select', async () => {
    let resolveLoader: (options: unknown) => void = () => {}
    const id = token()
    const wrapper = mount(FormKit, {
      props: {
        id,
        type: 'select',
        options: () =>
          new Promise((resolve) => {
            resolveLoader = resolve
          }),
      },
      ...global,
    })
    await flush()
    expect(wrapper.find('.formkit-outer').attributes('data-loading')).toBe(
      'true',
    )
    expect(wrapper.findAll('option').length).toBe(0)
    resolveLoader(['alpha', 'beta'])
    await flush()
    await nextTick()
    expect(
      wrapper.find('.formkit-outer').attributes('data-loading'),
    ).toBeUndefined()
    expect(wrapper.findAll('option').map((o) => o.text())).toEqual([
      'alpha',
      'beta',
    ])
  })

  it('shows an error message when the checkbox loader fails', async () => {
    const id = token()
    const wrapper = mount(FormKit, {
      props: {
        id,
        type: 'checkbox',
        options: () => Promise.reject(new Error('load failed')),
      },
      ...global,
    })
    await flush()
    await nextTick()
    const message = wrapper.find('.formkit-message')
    expect(message.exists()).toBe(true)
    expect(message.attributes('data-message-type')).toBe('error')
    expect(message.text()).toBe('load failed')
    expect(wrapper.find('.formkit-outer').attributes('data-errors')).toBe(
      'true',
    )
    expect(getNode(id)?.store.optionsLoadError).toBeDefined()
  })

  it('does not let a late response overwrite newer select options', async () => {
    let resolveFirst: (options: unknown) => void = () => {}
    const firstRequest = new Promise((resolve) => {
      resolveFirst = resolve
    })
    const id = token()
    const wrapper = mount(FormKit, {
      props: {
        id,
        type: 'select',
        options: () => firstRequest,
      },
      ...global,
    })
    await flush()
    const node = getNode(id)!
    node.props.options = () =>
      Promise.resolve([{ label: 'Fresh', value: 'fresh' }])
    await flush()
    await nextTick()
    expect(wrapper.findAll('option').map((o) => o.text())).toEqual(['Fresh'])
    resolveFirst([{ label: 'Stale', value: 'stale' }])
    await flush()
    expect(wrapper.findAll('option').map((o) => o.text())).toEqual(['Fresh'])
  })

  it('pools one shared request across a select and a checkbox group', async () => {
    let calls = 0
    const sharedLoader = () => {
      calls++
      return new Promise((resolve) =>
        setTimeout(() => resolve(['one', 'two']), 5),
      )
    }
    const selectId = token()
    const checkboxId = token()
    const wrapper = mount(
      {
        components: { FormKit },
        template: `
          <div>
            <FormKit id="${selectId}" type="select" :options="loader" />
            <FormKit id="${checkboxId}" type="checkbox" :options="loader" />
          </div>`,
        data: () => ({ loader: sharedLoader }),
      },
      global,
    )
    await flush()
    expect(calls).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await nextTick()
    expect(calls).toBe(1)
    expect(
      wrapper
        .find(`#${selectId}`)
        .findAll('option')
        .map((o) => o.text()),
    ).toEqual(['one', 'two'])
    expect(
      wrapper.find(`#${checkboxId}`).findAll('input[type="checkbox"]').length,
    ).toBe(2)
    expect(
      wrapper
        .find(`#${checkboxId}`)
        .findAll('input[type="checkbox"]')
        .map((input) => input.attributes('id')),
    ).toEqual([`${checkboxId}-option-one`, `${checkboxId}-option-two`])
    // Each node keeps its own state: only the select has a placeholder-less
    // first value committed, the checkbox group remains an empty array.
    expect(getNode(selectId)?.value).toBe('one')
    expect(getNode(checkboxId)?.value).toEqual([])
    // Both nodes show the same labels, but own independent option arrays.
    expect(getNode(selectId)?.props.options).not.toBe(
      getNode(checkboxId)?.props.options,
    )
  })
})

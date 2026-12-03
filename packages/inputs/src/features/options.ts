import { FormKitNode, createMessage } from '@formkit/core'
import {
  FormKitOptionsPropWithGroups,
  FormKitOptionsListWithGroups,
  FormKitOptionsItem,
  FormKitOptionsGroupItem,
  FormKitOptionsList,
  FormKitOptionsProp,
  FormKitOptionsLoader,
  isGroupOption,
} from '../props'
import { eq, isPojo } from '@formkit/utils'

/**
 * Loaders currently in flight, keyed by the loader function itself, so nodes
 * sharing a loader never trigger duplicate requests.
 *
 * @internal
 */
const pendingLoads = new Map<
  FormKitOptionsLoader,
  Promise<FormKitOptionsPropWithGroups>
>()

/**
 * The most recent successful result of each loader function. Nodes bound to
 * the same loader reuse this instead of issuing another request.
 *
 * @internal
 */
const loaderCache = new Map<
  FormKitOptionsLoader,
  FormKitOptionsPropWithGroups
>()

/**
 * Monotonic sequence used to hand every load request a unique token.
 *
 * @internal
 */
let loadSequence = 0

/**
 * The key of the state message (and `context.state` flag) indicating an
 * options request is in flight.
 *
 * @internal
 */
const loadingKey = 'optionsLoading'

/**
 * The key of the error message produced when an options request fails.
 *
 * @internal
 */
const errorKey = 'optionsLoadError'

/**
 * Sets or clears the loading state message on a node.
 *
 * @param node - The node whose loading state is being changed.
 * @param loading - Whether the node is currently loading options.
 *
 * @internal
 */
function setLoading(node: FormKitNode, loading: boolean): void {
  if (loading) {
    node.store.set(
      createMessage({
        key: loadingKey,
        type: 'state',
        value: true,
        visible: false,
      }),
    )
  } else {
    node.store.remove(loadingKey)
  }
}

/**
 * Sets or clears the load error message on a node.
 *
 * @param node - The node whose error state is being changed.
 * @param error - The failure, or `undefined` to clear the error.
 *
 * @internal
 */
function setLoadError(node: FormKitNode, error?: unknown): void {
  if (error === undefined) {
    node.store.remove(errorKey)
    return
  }
  const value =
    error instanceof Error && error.message ? error.message : String(error)
  node.store.set(
    createMessage({
      key: errorKey,
      type: 'error',
      value,
      visible: true,
      meta: { autoClear: true, source: errorKey },
    }),
  )
}

/**
 * Normalizes a loader result and writes it back to a node's options prop,
 * but only when the request being settled is still the latest one for that
 * node. Late-arriving results from superseded requests are discarded so they
 * can never overwrite a newer selection.
 *
 * @param node - The node receiving the options.
 * @param requestToken - The token of the request being settled.
 * @param rawOptions - The un-normalized options returned by the loader.
 *
 * @internal
 */
function applyLoadedOptions(
  node: FormKitNode,
  requestToken: number,
  rawOptions: FormKitOptionsPropWithGroups,
): void {
  if (node.props._optionsLoadToken !== requestToken) return
  node.props._normalizeCounter ??= { count: 1 }
  // This write re-enters the prop hook below; the flag keeps the hook from
  // treating the loaded result as a new static options assignment.
  node.props._applyingLoadedOptions = true
  node.props.options = normalizeOptions(
    rawOptions,
    node.props._normalizeCounter,
  )
  node.props._applyingLoadedOptions = false
  setLoadError(node)
}

/**
 * Invokes an options loader, pooling concurrent invocations of the same
 * loader function across every node bound to it. On success the raw result is
 * cached against the function and handed back to every subscribing node.
 *
 * @param loader - The loader function to run.
 *
 * @internal
 */
function runLoader(
  loader: FormKitOptionsLoader,
): Promise<FormKitOptionsPropWithGroups> {
  let pending = pendingLoads.get(loader)
  if (!pending) {
    pending = Promise.resolve()
      .then(() => loader())
      .then((result) => {
        loaderCache.set(loader, result)
        pendingLoads.delete(loader)
        return result
      })
      .catch((error) => {
        pendingLoads.delete(loader)
        throw error
      })
    // The pooled promise is awaited by every subscribing node individually,
    // but attach a no-op rejection here too so a failure never surfaces as an
    // unhandled rejection when (for example) a node is destroyed mid-flight.
    pending.catch(() => {})
    pendingLoads.set(loader, pending)
  }
  return pending
}

/**
 * Requests options for a node from its loader. Every node tracks its own
 * request token, so a late response is ignored as soon as a newer request (or
 * a static options prop) supersedes it. Loading and error states are always
 * scoped to the individual node, so pooled requests never share node state.
 *
 * @param node - The node whose options should be loaded.
 * @param loader - The loader function to invoke.
 *
 * @internal
 */
function loadOptions(node: FormKitNode, loader: FormKitOptionsLoader): void {
  const requestToken = ++loadSequence
  node.props._optionsLoadToken = requestToken
  setLoadError(node)
  const cached = loaderCache.get(loader)
  if (cached !== undefined) {
    applyLoadedOptions(node, requestToken, cached)
    return
  }
  setLoading(node, true)
  runLoader(loader).then(
    (rawOptions) => {
      if (node.props._optionsLoadToken !== requestToken) return
      setLoading(node, false)
      applyLoadedOptions(node, requestToken, rawOptions)
    },
    (error) => {
      if (node.props._optionsLoadToken !== requestToken) return
      setLoading(node, false)
      setLoadError(node, error)
    },
  )
}

/**
 * A function to normalize an array of objects, array of strings, or object of
 * key-values to use an array of objects with value and label properties.
 *
 * @param options - An un-normalized {@link FormKitOptionsProp | FormKitOptionsProp}.
 *
 * @returns A list of {@link FormKitOptionsList | FormKitOptionsList}.
 *
 * @public
 */
export function normalizeOptions<T extends FormKitOptionsPropWithGroups>(
  options: T,
  i = { count: 1 },
): T extends FormKitOptionsProp
  ? FormKitOptionsList
  : FormKitOptionsListWithGroups {
  if (Array.isArray(options)) {
    return options.map(
      (option): FormKitOptionsItem | FormKitOptionsGroupItem => {
        if (typeof option === 'string' || typeof option === 'number') {
          return {
            label: String(option),
            value: String(option),
          }
        }
        if (typeof option == 'object') {
          if ('group' in option) {
            return maskedOption(option, {
              options: normalizeOptions(option.options || [], i),
            }) as FormKitOptionsGroupItem
          } else if ('value' in option && typeof option.value !== 'string') {
            return maskedOption(option, {
              value: `__mask_${i.count++}`,
              __original: option.value,
            }) as FormKitOptionsItem
          }
        }
        return option as FormKitOptionsItem
      },
    ) as any
  }
  if (typeof options === 'function') {
    return [] as any
  }
  return Object.keys(options).map((value: string) => {
    return {
      label: options[value],
      value,
    }
  })
}

/**
 * Returns a view of a user-provided option with some properties overridden,
 * without mutating the user's object (#1550). Every other read is forwarded to
 * the original, so reactive objects (e.g. Vue `reactive()` options whose labels
 * change in place) keep working exactly as before.
 */
function maskedOption<T extends object>(
  option: T,
  overrides: Record<string, unknown>,
): T {
  return new Proxy(option, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in overrides) return overrides[prop]
      return Reflect.get(target, prop, receiver)
    },
    has(target, prop) {
      return (typeof prop === 'string' && prop in overrides) || prop in target
    },
    ownKeys(target) {
      return [
        ...new Set([...Reflect.ownKeys(target), ...Object.keys(overrides)]),
      ]
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'string' && prop in overrides) {
        return {
          value: overrides[prop],
          enumerable: true,
          configurable: true,
          writable: true,
        }
      }
      return Reflect.getOwnPropertyDescriptor(target, prop)
    },
  })
}

/**
 * Given an {@link FormKitOptionsList | FormKitOptionsListWithGroups}, find the real value in the options.
 *
 * @param options - The {@link FormKitOptionsList | FormKitOptionsListWithGroups} to check for a given value
 * @param value - The value to return
 *
 * @returns `unknown`
 *
 * @public
 */
export function optionValue(
  options: FormKitOptionsListWithGroups,
  value: string,
  undefinedIfNotFound = false,
): unknown {
  if (Array.isArray(options)) {
    for (const option of options) {
      if (typeof option !== 'object' && option) continue
      if (isGroupOption(option)) {
        const found = optionValue(option.options, value, true)
        if (found !== undefined) {
          return found
        }
      } else if (value == option.value) {
        return '__original' in option ? option.__original : option.value
      }
    }
  }
  return undefinedIfNotFound ? undefined : value
}

/**
 * Determines if the value should be selected.
 *
 * @param valueA - Any type of value
 * @param valueB - Any type of value
 *
 * @returns `boolean`
 *
 * @public
 */
export function shouldSelect(valueA: unknown, valueB: unknown): boolean {
  if (
    (valueA === null && valueB === undefined) ||
    (valueA === undefined && valueB === null)
  )
    return false
  if (valueA == valueB) return true
  if (isPojo(valueA) && isPojo(valueB)) return eq(valueA, valueB)
  return false
}

/**
 * A feature that converts the options prop to usable values, to be used by a
 * feature or a plugin.
 *
 * @param node - A {@link @formkit/core#FormKitNode | FormKitNode}.
 *
 * @public
 */
export default function options(node: FormKitNode): void {
  node.hook.prop((prop: any, next: any) => {
    if (prop.prop === 'options') {
      if (node.props._applyingLoadedOptions) {
        // Already-normalized options being written back by the loader.
        return next(prop)
      } else if (typeof prop.value === 'function') {
        const loader = prop.value as FormKitOptionsLoader
        node.props.optionsLoader = loader
        prop.value = []
        // Kick off the (possibly pooled or cached) load after the current prop
        // dispatch finishes, so every node is fully initialized first.
        Promise.resolve().then(() => {
          if (node.props.optionsLoader === loader) {
            loadOptions(node, loader)
          }
        })
      } else if (prop.value !== undefined) {
        // Static options supersede any in-flight request for this node.
        node.props._optionsLoadToken = -1
        node.props.optionsLoader = undefined
        setLoading(node, false)
        setLoadError(node)
        node.props._normalizeCounter ??= { count: 1 }
        prop.value = normalizeOptions(prop.value, node.props._normalizeCounter)
      } else {
        node.props._normalizeCounter ??= { count: 1 }
        prop.value = normalizeOptions(prop.value, node.props._normalizeCounter)
      }
    }
    return next(prop)
  })

  node.on('destroying', () => {
    // A destroyed node must never receive a late state update.
    node.props._optionsLoadToken = -1
    setLoading(node, false)
  })
}

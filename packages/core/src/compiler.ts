import { isQuotedString, rmEscapes, parseArgs } from '@formkit/utils'
import { warn, error } from './errors'

/**
 * The maximum number of compiled expressions retained in memory.
 *
 * @internal
 */
const EXPRESSION_CACHE_MAX_ENTRIES = 2000

/**
 * Compiled expressions are allowed to use up to 15% of the runtime heap.
 * This keeps a hot set of common expressions cached without allowing
 * dynamically generated expressions to grow memory without bound.
 *
 * @internal
 */
const EXPRESSION_CACHE_HEAP_FRACTION = 0.15

/**
 * Used when the runtime does not expose heap usage information.
 *
 * @internal
 */
const EXPRESSION_CACHE_FALLBACK_BYTES = 4 * 1024 * 1024

/**
 * Describes the runtime size of the compiler cache.
 *
 * @public
 */
export interface FormKitExpressionCacheStats {
  /**
   * The number of expressions currently cached.
   */
  size: number
  /**
   * The maximum number of expressions allowed in the cache.
   */
  limit: number
  /**
   * The estimated number of bytes used by cached expressions.
   */
  bytes: number
  /**
   * The maximum estimated bytes allowed for cached expressions.
   */
  maxBytes: number
  /**
   * The number of cache hits.
   */
  hits: number
  /**
   * The number of cache misses.
   */
  misses: number
  /**
   * The number of expressions evicted from the cache.
   */
  evictions: number
  /**
   * The ratio of cache hits to all cache lookups.
   */
  hitRate: number
}

interface ExpressionCacheEntry {
  output: FormKitCompilerOutput
  hits: number
  bytes: number
}

/**
 * Returns the current runtime heap size when the environment exposes it.
 *
 * @internal
 */
function runtimeHeapBytes(): number | undefined {
  const performance = (
    globalThis as unknown as {
      performance?: { memory?: { usedJSHeapSize?: number } }
    }
  ).performance
  if (
    performance &&
    performance.memory &&
    typeof performance.memory.usedJSHeapSize === 'number'
  ) {
    return performance.memory.usedJSHeapSize
  }

  const process = (
    globalThis as unknown as {
      process?: { memoryUsage?: () => { heapUsed?: number } }
    }
  ).process
  if (process && typeof process.memoryUsage === 'function') {
    try {
      const heapUsed = process.memoryUsage().heapUsed
      if (typeof heapUsed === 'number') return heapUsed
    } catch {
      // Some sandboxed runtimes expose process but disallow memoryUsage.
    }
  }
  return undefined
}

/**
 * A conservative estimate of the memory attributable to a compiled
 * expression. Compiled expressions are closure trees, so source length alone
 * is not a sufficient proxy for resident memory.
 *
 * @internal
 */
function estimateExpressionCacheBytes(expression: string): number {
  return 2048 + expression.length * 160
}

const runtimeHeap = runtimeHeapBytes()
const defaultExpressionCacheBytes = runtimeHeap
  ? Math.floor(runtimeHeap * EXPRESSION_CACHE_HEAP_FRACTION)
  : EXPRESSION_CACHE_FALLBACK_BYTES

/**
 * Compiled expression cache. Entries are moved to the end on access so the
 * oldest entry is evicted first. Entries that have proven to be reusable are
 * protected from eviction by infrequently used, one-off expressions.
 *
 * Only the unprovided compiler output is cached. Token providers are still
 * created per field instance, which prevents values from leaking between
 * fields that use the same expression.
 *
 * @internal
 */
const expressionCache = new Map<string, ExpressionCacheEntry>()
let expressionCacheLimit = EXPRESSION_CACHE_MAX_ENTRIES
let expressionCacheMaxBytes = defaultExpressionCacheBytes
let expressionCacheBytes = 0
let expressionCacheHits = 0
let expressionCacheMisses = 0
let expressionCacheEvictions = 0

/**
 * Returns a cached compiler output and promotes it to most-recently-used.
 *
 * @internal
 */
function readExpressionCache(
  expression: string
): FormKitCompilerOutput | undefined {
  const entry = expressionCache.get(expression)
  if (!entry) return undefined
  entry.hits++
  expressionCache.delete(expression)
  expressionCache.set(expression, entry)
  expressionCacheHits++
  return entry.output
}

/**
 * Evicts the least-recently-used expression. Expressions that have been
 * reused are retained ahead of cold entries so common schema expressions are
 * not repeatedly displaced by dynamically generated one-offs.
 *
 * @internal
 */
function evictExpressionCache(allowReused = false): boolean {
  let victim: [string, ExpressionCacheEntry] | undefined
  let fallback: [string, ExpressionCacheEntry] | undefined
  for (const item of expressionCache) {
    fallback ??= item
    if (item[1].hits < 1) {
      victim = item
      break
    }
  }
  victim ??= fallback
  if (!victim && allowReused) {
    victim = expressionCache.entries().next().value
  }
  if (!victim) return false
  expressionCache.delete(victim[0])
  expressionCacheBytes -= victim[1].bytes
  expressionCacheEvictions++
  return true
}

/**
 * Stores a compiled expression if it fits within both cache limits.
 *
 * @internal
 */
function writeExpressionCache(
  expression: string,
  output: FormKitCompilerOutput
): void {
  const bytes = estimateExpressionCacheBytes(expression)
  if (bytes > expressionCacheMaxBytes) return

  while (
    expressionCache.size >= expressionCacheLimit ||
    expressionCacheBytes + bytes > expressionCacheMaxBytes
  ) {
    if (!evictExpressionCache()) return
  }

  expressionCache.set(expression, { output, hits: 0, bytes })
  expressionCacheBytes += bytes
}

/**
 * Trims the cache after its configured limits are lowered.
 *
 * @internal
 */
function trimExpressionCache(): void {
  while (
    expressionCache.size > expressionCacheLimit ||
    expressionCacheBytes > expressionCacheMaxBytes
  ) {
    if (!evictExpressionCache(true)) return
  }
}

/**
 * Returns statistics about the compiled expression cache. Useful for
 * performance tests and runtime diagnostics.
 *
 * @public
 */
export function getExpressionCacheStats(): FormKitExpressionCacheStats {
  const lookups = expressionCacheHits + expressionCacheMisses
  return {
    size: expressionCache.size,
    limit: expressionCacheLimit,
    bytes: expressionCacheBytes,
    maxBytes: expressionCacheMaxBytes,
    hits: expressionCacheHits,
    misses: expressionCacheMisses,
    evictions: expressionCacheEvictions,
    hitRate: lookups ? expressionCacheHits / lookups : 0,
  }
}

/**
 * Clears the compiled expression cache and resets its counters.
 *
 * @public
 */
export function clearExpressionCache(): void {
  expressionCache.clear()
  expressionCacheBytes = 0
  expressionCacheHits = 0
  expressionCacheMisses = 0
  expressionCacheEvictions = 0
}

/**
 * Overrides the expression cache limits. A `maxBytes` value of `Infinity`
 * disables byte-based eviction while retaining the entry-count limit.
 *
 * @public
 */
export function configureExpressionCache(options: {
  maxEntries?: number
  maxBytes?: number
}): void {
  if (options.maxEntries !== undefined) {
    expressionCacheLimit = Math.max(1, Math.floor(options.maxEntries))
  }
  if (options.maxBytes !== undefined) {
    expressionCacheMaxBytes = Math.max(0, options.maxBytes)
  }
  trimExpressionCache()
}

/**
 * Tokens are strings that map to functions.
 *
 * @internal
 */
interface FormKitTokens {
  [index: string]: (...args: any[]) => any
}
/**
 * The compiler output, a function that adds the required tokens.
 *
 * @public
 */
export interface FormKitCompilerOutput {
  (tokens?: Record<string, any>): boolean | number | string
  provide: FormKitCompilerProvider
}

/**
 * A function that accepts a callback with a token as the only argument, and
 * must return a function that provides the true value of the token.
 *
 * @public
 */
export type FormKitCompilerProvider = (
  callback: (requirements: string[]) => Record<string, () => any>
) => FormKitCompilerOutput

/**
 * The operand is a value that can be used in a logical operation.
 *
 * @internal
 */
type Operand =
  | string
  | number
  | boolean
  | undefined
  | ((...args: any[]) => boolean | number | string | CallableFunction)

/**
 * Logical operations are always a left/right fn
 *
 * @internal
 */
type LogicOperator = (
  l: any,
  r: any,
  t?: Record<string, any>,
  tt?: any
) => boolean | number | string

/**
 * A set of logical operators used for parsing string logic.
 *
 * @internal
 */
interface LogicOperators {
  [index: string]: LogicOperator
}

function getTailValue(obj: any, addr: string): unknown {
  if (!obj || typeof obj !== 'object') return null
  const segments = addr.split('.')
  let current = obj
  for (const i in segments) {
    const segment = segments[i]
    // Use `in` so prototype members (class getters/methods) still resolve.
    if (!(segment in current)) return undefined
    const value = current[segment]
    if (+i === segments.length - 1) {
      return typeof value === 'function' ? value.bind(current) : value
    }
    if (!value || typeof value !== 'object') return undefined
    current = value
  }
  return undefined
}

/**
 * Describes a registry of operators that occur at different periods during
 * the order of operations. Typically this is:
 * 0: Boolean
 * 1: Comparison
 * 2: Arithmetic
 *
 * @internal
 */
type OperatorRegistry = LogicOperators[]

/**
 * Compiles a logical string like `"a != z || b == c"` into a single function.
 * The return value is an object with a "provide" method that iterates over all
 * requirement tokens to use as replacements.
 *
 * @example
 *
 * ```typescript
 * let name = {
 *   value: 'jon'
 * }
 * const condition = compile("$name == 'bob'").provide((token) => {
 *  return () => name.value // must return a function!
 * })
 *
 * condition() // false
 * ```
 *
 * @param expr - A string to compile.
 *
 * @returns A {@link FormKitCompilerOutput | FormKitCompilerOutput}.
 *
 * @public
 */
export function compile(expr: string): FormKitCompilerOutput {
  const cached = readExpressionCache(expr)
  if (cached) return cached

  expressionCacheMisses++

  /**
   * These tokens are replacements used in evaluating a given condition.
   */
  // const tokens: FormKitTokens = {}

  /**
   * The value of the provide() callback. Used for late binding.
   */
  let provideTokens: (requirements: string[]) => Record<string, () => any>

  /**
   * Associates a provided token map with the callback that created it. A
   * compiled output can be provided many times (and is now shared by the
   * expression cache), so tail-call evaluation must resolve requirements
   * against the token map for the current invocation rather than whichever
   * callback most recently called provide().
   */
  const tokenCallbacks = new WeakMap<
    object,
    (requirements: string[]) => Record<string, () => any>
  >()

  /**
   * These are token requirements like "$name.value" that are need to fulfill
   * a given condition call.
   */
  const requirements = new Set<string>()

  /**
   * Expands the current value if it is a function.
   * @param operand - A left or right hand operand
   * @returns
   */
  const x = function expand(operand: any, tokens?: Record<string, any>): any {
    return typeof operand === 'function' ? operand(tokens) : operand
  }

  /**
   * Comprehensive list of operators. This list MUST be
   * ordered by the length of the operator characters in descending order.
   */
  const operatorRegistry: OperatorRegistry = [
    {
      '&&': (l, r, t) => x(l, t) && x(r, t),
      '||': (l, r, t) => x(l, t) || x(r, t),
    },
    {
      '===': (l, r, t) => !!(x(l, t) === x(r, t)),
      '!==': (l, r, t) => !!(x(l, t) !== x(r, t)),
      '==': (l, r, t) => !!(x(l, t) == x(r, t)),
      '!=': (l, r, t) => !!(x(l, t) != x(r, t)),
      '>=': (l, r, t) => !!(x(l, t) >= x(r, t)),
      '<=': (l, r, t) => !!(x(l, t) <= x(r, t)),
      '>': (l, r, t) => !!(x(l, t) > x(r, t)),
      '<': (l, r, t) => !!(x(l, t) < x(r, t)),
    },
    {
      '+': (l, r, t) => x(l, t) + x(r, t),
      '-': (l, r, t) => x(l, t) - x(r, t),
    },
    {
      '*': (l, r, t) => x(l, t) * x(r, t),
      '/': (l, r, t) => x(l, t) / x(r, t),
      '%': (l, r, t) => x(l, t) % x(r, t),
    },
  ]

  /**
   * A full list of all operator symbols.
   */
  const operatorSymbols = operatorRegistry.reduce((s, g) => {
    return s.concat(Object.keys(g))
  }, [] as string[])

  /**
   * An array of the first character of each operator.
   */
  const operatorChars = new Set(operatorSymbols.map((key) => key.charAt(0)))

  /**
   * Determines if the current character is the start of an operator symbol, if it
   * is, it returns that symbol.
   * @param symbols - An array of symbols that are considered operators
   * @param char - The current character being operated on
   * @param p - The position of the pointer
   * @param expression - The full string expression
   * @returns
   */
  function getOp(
    symbols: string[],
    char: string,
    p: number,
    expression: string
  ): false | undefined | string {
    const candidates = symbols.filter((s) => s.startsWith(char))
    if (!candidates.length) return false
    return candidates.find((symbol) => {
      if (expression.length >= p + symbol.length) {
        const nextChars = expression.substring(p, p + symbol.length)
        if (nextChars === symbol) return symbol
      }
      return false
    })
  }

  /**
   * Determines the step number of the right or left hand operator.
   * @param p - The position of the pointer
   * @param expression - The full string expression
   * @param direction - 1 = right, 0 = left
   */
  function getStep(p: number, expression: string, direction = 1): number {
    let next = direction
      ? expression.substring(p + 1).trim()
      : expression.substring(0, p).trim()
    if (!next.length) return -1
    if (!direction) {
      // left hand direction could include a function name we need to remove
      const reversed = next.split('').reverse()
      const start = reversed.findIndex((char) => operatorChars.has(char))
      next = reversed.slice(start).join('')
    }
    const char = next[0]
    return operatorRegistry.findIndex((operators) => {
      const symbols = Object.keys(operators)
      return !!getOp(symbols, char, 0, next)
    })
  }

  /**
   * Extracts a tail call. For example:
   * ```
   * $foo().bar(baz) + 7
   * ```
   * Would extract "bar(baz)" and return p of 15 (after the (baz)).
   *
   * @param p - The position of a closing parenthetical.
   * @param expression - The full expression being parsed.
   */
  function getTail(pos: number, expression: string): [tail: string, p: number] {
    let tail = ''
    const length = expression.length
    let depth = 0
    for (let p = pos; p < length; p++) {
      const char = expression.charAt(p)
      if (char === '(') {
        depth++
      } else if (char === ')') {
        depth--
      } else if (depth === 0 && char === ' ') {
        continue
      }
      if (depth === 0 && getOp(operatorSymbols, char, p, expression)) {
        return [tail, p - 1]
      } else {
        tail += char
      }
    }
    return [tail, expression.length - 1]
  }

  /**
   * Parse a string expression into a function that returns a boolean. This is
   * the magic behind schema logic like $if.
   * @param expression - A string expression to parse
   * @returns
   */
  function parseLogicals(
    expression: string,
    step = 0
  ): () => boolean | number | string {
    const operators = operatorRegistry[step]
    const length = expression.length
    const symbols = Object.keys(operators)
    let depth = 0
    let quote: false | string = false
    let op: null | ((l: any, r: any) => boolean | number | string) = null
    let operand: Operand = ''
    let left: null | ((r?: any) => boolean | number | string) = null
    let operation: false | undefined | string
    let lastChar = ''
    let char = ''
    let parenthetical = ''
    let parenQuote: false | string = ''
    let startP = 0
    const addTo = (depth: number, char: string) => {
      depth ? (parenthetical += char) : (operand += char)
    }
    for (let p = 0; p < length; p++) {
      lastChar = char
      char = expression.charAt(p)
      if (
        (char === "'" || char === '"') &&
        lastChar !== '\\' &&
        ((depth === 0 && !quote) || (depth && !parenQuote))
      ) {
        if (depth) {
          parenQuote = char
        } else {
          quote = char
        }
        addTo(depth, char)
        continue
      } else if (
        (quote && (char !== quote || lastChar === '\\')) ||
        (parenQuote && (char !== parenQuote || lastChar === '\\'))
      ) {
        addTo(depth, char)
        continue
      } else if (quote === char) {
        quote = false
        addTo(depth, char)
        continue
      } else if (parenQuote === char) {
        parenQuote = false
        addTo(depth, char)
        continue
      } else if (char === ' ') {
        continue
      } else if (char === '(') {
        if (depth === 0) {
          startP = p
        } else {
          parenthetical += char
        }
        depth++
      } else if (char === ')') {
        depth--
        if (depth === 0) {
          // Parenthetical statements cannot be grouped up in the implicit order
          // of left/right statements based on which step they are on because
          // they are parsed on every step and then must be applied to the
          // operator. Example:
          //
          // 5 + (3) * 2
          //
          // This should yield 11 not 16. This order is normally implicit in the
          // sequence of operators being parsed, but with parenthesis the parse
          // happens each time. Instead we need to know if the resulting value
          // should be applied to the left or the right hand operator. The
          // general algorithm is:
          //
          // 1. Does this paren have an operator on the left or right side
          // 2. If not, it's unnecessarily wrapped (3 + 2)
          // 3. If it does, then which order of operation is highest?
          // 4. Wait for the highest order of operation to bind to an operator.

          // If the parenthetical has a preceding token like $fn(1 + 2) then we
          // need to subtract the existing operand length from the start
          // to determine if this is a left or right operation
          const fn =
            typeof operand === 'string' && operand.startsWith('$')
              ? operand
              : undefined
          const hasTail = fn && expression.charAt(p + 1) === '.'
          // It's possible the function has a chained tail call:
          let tail = ''
          if (hasTail) {
            ;[tail, p] = getTail(p + 2, expression)
          }
          const lStep = op ? step : getStep(startP, expression, 0)
          const rStep = getStep(p, expression)
          if (lStep === -1 && rStep === -1) {
            // This parenthetical was unnecessarily wrapped at the root, or
            // these are args of a function call.
            operand = evaluate(parenthetical, -1, fn, tail)
            // If the operand is still a string after evaluation, then it was a
            // quoted string like ("1 + 2") which should actually evaluate to
            // a literal of "1 + 2". It will be cleaned/trimmed as a string a
            // little further on in this block at `if (!op && operand)`.
            if (typeof operand === 'string') operand = parenthetical
          } else if (op && (lStep >= rStep || rStep === -1) && step === lStep) {
            // has a left hand operator with a higher order of operation
            left = op.bind(null, evaluate(parenthetical, -1, fn, tail))
            op = null
            operand = ''
          } else if (rStep > lStep && step === rStep) {
            // should be applied to the right hand operator when it gets one
            operand = evaluate(parenthetical, -1, fn, tail) as string
          } else {
            operand += `(${parenthetical})${hasTail ? `.${tail}` : ''}`
          }
          parenthetical = ''
        } else {
          parenthetical += char
        }
      } else if (
        depth === 0 &&
        (operation = getOp(symbols, char, p, expression))
      ) {
        if (p === 0) {
          error(103, [operation, expression])
        }

        // We identified the operator by looking ahead in the string, so we need
        // our position to move past the operator
        p += operation.length - 1
        if (p === expression.length - 1) {
          error(104, [operation, expression])
        }
        if (!op) {
          // Bind the left hand operand
          if (left) {
            // In this case we've already parsed the left hand operator
            op = operators[operation].bind(null, evaluate(left, step))
            left = null
          } else {
            op = operators[operation].bind(null, evaluate(operand, step))
            operand = ''
          }
        } else if (operand) {
          // Bind the right hand operand, and return the resulting expression as a new left hand operator
          left = op.bind(null, evaluate(operand, step)) as () =>
            | boolean
            | number
            | string
          op = operators[operation].bind(null, left)
          operand = ''
        }
        continue
      } else {
        addTo(depth, char)
      }
    }
    if (operand && op) {
      // If we were left with an operand after the loop, and an op, it should
      // be the right hand assignment.
      op = op.bind(null, evaluate(operand, step))
    }

    // If we don't have an op, but we do have a left hand assignment, then that
    // is actually our operator, so just re-assign it to op
    op = !op && left ? left : op

    if (!op && operand) {
      // If we don't have any op but we do have an operand so there is no boolean
      // logic to perform, but that operand still means something so we need to
      // evaluate it and return it as a function
      op = (v: any, t: Record<string, any>): boolean => {
        return typeof v === 'function' ? v(t) : v
      }
      op = op.bind(null, evaluate(operand, step))
    }

    if (!op && !operand) {
      error(105, expression)
    }
    return op as () => boolean | number | string
  }

  /**
   * Given a string like '$name==bobby' evaluate it to true or false
   * @param operand - A left or right boolean operand — usually conditions
   * @param step - The current order of operation
   * @param fnToken - The token (string) representation of a function being called
   * @returns
   */
  function evaluate(
    operand: Operand,
    step: number,
    fnToken?: string,
    tail?: string //eslint-disable-line
  ): Operand {
    if (fnToken) {
      const fn = evaluate(fnToken, operatorRegistry.length)
      let userFuncReturn: unknown
      // "Tail calls" are dot accessors after a function $foo().value. We need
      // to compile tail calls, and then provide the function result to the
      // exposed tokens.
      let tailCall: false | FormKitCompilerOutput = tail
        ? compile(`$${tail}`)
        : false
      if (typeof fn === 'function') {
        const args = parseArgs(String(operand)).map((arg: string) =>
          evaluate(arg, -1)
        )
        return (tokens: Record<string, any>) => {
          const userFunc = fn(tokens)
          if (typeof userFunc !== 'function') {
            warn(150, fnToken)
            return userFunc
          }
          userFuncReturn = userFunc(
            ...args.map((arg) =>
              typeof arg === 'function' ? arg(tokens) : arg
            )
          )
          if (tailCall) {
            tailCall = tailCall.provide((subTokens) => {
              const rootTokens = (
                tokenCallbacks.get(tokens) || provideTokens
              )(subTokens)
              const t = subTokens.reduce(
                (tokenSet: Record<string, any>, token: string) => {
                  const isTail = token === tail || tail?.startsWith(`${token}(`)
                  if (isTail) {
                    const value = getTailValue(userFuncReturn, token)
                    tokenSet[token] = () => value
                  } else {
                    tokenSet[token] = rootTokens[token]
                  }
                  return tokenSet
                },
                {} as Record<string, any>
              )
              return t
            })
          }
          return tailCall ? tailCall() : (userFuncReturn as string)
        }
      }
    } else if (typeof operand === 'string') {
      // the word true or false will never contain further operations
      if (operand === 'true') return true
      if (operand === 'false') return false
      if (operand === 'undefined') return undefined

      // Truly quotes strings cannot contain an operation, return the string
      if (isQuotedString(operand))
        return rmEscapes(operand.substring(1, operand.length - 1))

      // Actual numbers cannot be contain an operation
      if (!isNaN(+operand)) return Number(operand)

      if (step < operatorRegistry.length - 1) {
        return parseLogicals(operand, step + 1)
      } else {
        if (operand.startsWith('$')) {
          const cleaned = operand.substring(1)
          requirements.add(cleaned)
          return function getToken(tokens: FormKitTokens) {
            return cleaned in tokens ? tokens[cleaned]() : undefined
          }
        }
        // In this case we are dealing with an unquoted string, just treat it
        // as a plain string.
        return operand
      }
    }
    return operand
  }

  /**
   * Compile the string.
   */
  const compiled = parseLogicals(
    expr.startsWith('$:') ? expr.substring(2) : expr
  )

  /**
   * Convert compiled requirements to an array.
   */
  const reqs = Array.from(requirements)

  /**
   * Provides token values via callback to compiled output.
   * @param callback - A callback that needs to provide all token requirements
   * @returns
   */
  function provide(
    callback: (requirements: string[]) => Record<string, () => any>
  ): FormKitCompilerOutput {
    provideTokens = callback
    let tokens = callback(reqs)
    if (tokens && typeof tokens === 'object') {
      if (tokenCallbacks.has(tokens)) {
        tokens = Array.isArray(tokens)
          ? Object.assign([], tokens)
          : Object.assign({}, tokens)
      }
      tokenCallbacks.set(tokens, callback)
    }
    return Object.assign(
      // @ts-ignore - @rollup/plugin-typescript doesn't like this
      compiled.bind(null, tokens),
      { provide }
    )
  }
  const output = Object.assign(compiled, {
    provide,
  })
  writeExpressionCache(expr, output)
  return output
}

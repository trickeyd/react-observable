import { createObservable } from './observable'
import {
  InferNullable,
  Observable,
  ObservableStackItem,
} from '../types/observable'
import { Store } from '../types/store'
import { store$ } from '../store/create-store'
import { Safe } from '../types/access'
import { getIsAppropriateStream } from '../utils/stream'
import { getModuleFunctionName, uuid } from '../utils/general'

interface Props<NullableInferredReturnT> {
  onError?: (err: Error, stack?: ObservableStackItem[]) => void
  initialValue?: NullableInferredReturnT
  singleFlight?: boolean
  /**
   * Default timeout for this command, in milliseconds.
   * Omit, zero, or a non-finite number for no timeout.
   * Each timed call builds its own stream, so a timeout does not block the next call.
   * The underlying work is left running. The promise resolves
   * `[undefined, CommandStreamTimeoutError]` and `onError` is not called.
   */
  timeoutMs?: number
}

export type CommandRunOptions = {
  /**
   * Overrides the stream default for this flight.
   * Omit to use the stream default. Zero or a non-finite number means no timeout.
   * Ignored when this call joins an in-flight `singleFlight` command.
   */
  timeoutMs?: number
}

/** The command promise settled because this flight exceeded its timeout. */
export class CommandStreamTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(`Command stream timed out after ${timeoutMs}ms`)
    this.name = 'CommandStreamTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

type ExecuteReturnType<NullableInferredT> =
  | [NullableInferredT, undefined]
  | [undefined, Error]

export const createCommandStream = <
  ReturnT,
  InputT = undefined,
  IsNullable extends boolean = true,
>(
  initialise: ({
    $,
    store,
  }: {
    $: Observable<InputT>
    store: Store
  }) => Observable<InferNullable<ReturnT, IsNullable>>,
  {
    onError,
    initialValue,
    singleFlight,
    timeoutMs: defaultTimeoutMs,
  }: Props<InferNullable<ReturnT, IsNullable>> = {},
): {
  (
    payload?: InputT,
    runOptions?: CommandRunOptions,
  ): Promise<ExecuteReturnType<InferNullable<ReturnT, IsNullable>>>
  exit$: Observable<InferNullable<ReturnT, IsNullable>>
  isInFlight: () => boolean
} => {
  type NullableInferredReturnT = InferNullable<ReturnT, IsNullable>

  const name = getModuleFunctionName({
    fallback: 'command-stream',
  })

  const entry$ = createObservable<InputT>({
    initialValue: undefined,
    emitWhenValuesAreEqual: true,
    name,
  })
  const exit$ = createObservable<ReturnT, IsNullable>(
    initialValue ? { initialValue } : undefined,
  )
  const isInitialised = createObservable<boolean>({ initialValue: false })
  let inFlight: Promise<ExecuteReturnType<NullableInferredReturnT>> | null =
    null
  let flightCount = 0

  const activeTimeoutMs = (
    timeoutMs: number | undefined,
  ): number | undefined =>
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : undefined

  const openPipeline = (
    source$: Observable<InferNullable<InputT, true>>,
    store: Safe<Store>,
  ) => {
    const stream$: Observable<NullableInferredReturnT> = initialise({
      $: source$ as Observable<InputT>,
      store: store as Store,
    })
    const unlink = stream$.subscribe(
      exit$.set,
      exit$.emitError,
      exit$.emitStreamHalted,
    )
    return () => {
      unlink()
      stream$.cancelStream()
    }
  }

  const execute = (
    payload?: InputT,
    runOptions?: CommandRunOptions,
  ): Promise<ExecuteReturnType<NullableInferredReturnT>> => {
    if (singleFlight && inFlight) {
      return inFlight
    }

    const timeoutMs = activeTimeoutMs(runOptions?.timeoutMs ?? defaultTimeoutMs)

    flightCount += 1
    const promise = new Promise<ExecuteReturnType<NullableInferredReturnT>>(
      (resolve) => {
        let settled = false
        let unsubscribe: (() => void) | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        let releasePipeline: (() => void) | undefined

        const settle = (result: ExecuteReturnType<NullableInferredReturnT>) => {
          if (settled) {
            return
          }
          settled = true
          if (timer !== undefined) {
            clearTimeout(timer)
          }
          unsubscribe?.()
          releasePipeline?.()
          resolve(result)
        }

        if (timeoutMs != null) {
          timer = setTimeout(() => {
            settle([undefined, new CommandStreamTimeoutError(timeoutMs)])
          }, timeoutMs)
        }

        const run = (store: Safe<Store>) => {
          const executionId = uuid()
          const source$ =
            timeoutMs != null
              ? createObservable<InputT>({
                  initialValue: undefined,
                  emitWhenValuesAreEqual: true,
                  name,
                })
              : entry$

          if (timeoutMs != null) {
            releasePipeline = openPipeline(source$, store)
          } else if (!isInitialised.get()) {
            openPipeline(entry$, store)
            isInitialised.set(true)
          }

          const entryEmitCount = source$.getEmitCount()

          const isThisFlight = (stack?: ObservableStackItem[]) =>
            stack
              ? getIsAppropriateStream(stack, executionId, entryEmitCount)
              : false

          unsubscribe = exit$.subscribe(
            (data, stack) => {
              if (isThisFlight(stack)) {
                settle([data as NullableInferredReturnT, undefined])
              }
            },

            (error, stack) => {
              if (isThisFlight(stack)) {
                onError && onError(error, stack)
                settle([undefined, error])
              }
            },

            (stack) => {
              if (isThisFlight(stack)) {
                settle([exit$.get() as NullableInferredReturnT, undefined])
              }
            },
          )

          source$.set(payload, [
            {
              id: executionId,
              name: `createStream:${executionId}`,
              emitCount: entryEmitCount,
              isError: false,
            },
          ])
        }

        if (!!store$.get()) {
          run(store$.get())
        } else {
          store$.subscribeOnce((store: Safe<Store>) => {
            if (settled) {
              return
            }
            run(store)
          })
        }
      },
    )

    promise.finally(() => {
      flightCount -= 1
      if (singleFlight && inFlight === promise) {
        inFlight = null
      }
    })

    if (singleFlight) {
      inFlight = promise
    }

    return promise
  }
  execute.exit$ = exit$
  execute.isInFlight = () => flightCount > 0
  return execute
}

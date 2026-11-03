// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NATIVE_RETURN_URL, onCheckoutReturn, openCheckoutPage } from './checkoutWindow'

type Handler = (e: { url: string }) => void

function installNative(handle: 'direct' | 'promise' | 'throws') {
  let handler: Handler | null = null
  const remove = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const open = vi.fn(async () => {})
  const addListener = vi.fn((_event: string, h: Handler) => {
    if (handle === 'throws') throw new Error('plugin unavailable')
    handler = h
    return handle === 'promise' ? Promise.resolve({ remove }) : { remove }
  })
  ;(window as unknown as { Capacitor: unknown }).Capacitor = {
    isNativePlatform: () => true,
    Plugins: { App: { addListener }, Browser: { open, close } },
  }
  return { addListener, close, open, remove, fire: (url: string) => handler?.({ url }) }
}

afterEach(() => {
  delete (window as unknown as { Capacitor?: unknown }).Capacitor
  vi.restoreAllMocks()
})

describe('onCheckoutReturn', () => {
  it('registers when the bridge returns its handle directly (native stub shape)', () => {
    const app = installNative('direct')
    const onReturn = vi.fn()
    const dispose = onCheckoutReturn(onReturn)

    app.fire(NATIVE_RETURN_URL)
    expect(onReturn).toHaveBeenCalledTimes(1)
    expect(app.close).toHaveBeenCalledTimes(1)
    expect(app.remove).not.toHaveBeenCalled()

    dispose()
    expect(app.remove).toHaveBeenCalledTimes(1)
  })

  it('also accepts the promise-shaped handle from the core proxy', async () => {
    const app = installNative('promise')
    const onReturn = vi.fn()
    const dispose = onCheckoutReturn(onReturn)
    await Promise.resolve()

    app.fire(NATIVE_RETURN_URL)
    expect(onReturn).toHaveBeenCalledTimes(1)

    dispose()
    expect(app.remove).toHaveBeenCalledTimes(1)
  })

  it('ignores URLs that are not the checkout return', () => {
    const app = installNative('direct')
    const onReturn = vi.fn()
    onCheckoutReturn(onReturn)

    app.fire('com.formstr.mail://something-else')
    expect(onReturn).not.toHaveBeenCalled()
    expect(app.close).not.toHaveBeenCalled()
  })

  it('does not throw when the listener cannot be registered', () => {
    installNative('throws')
    expect(() => onCheckoutReturn(vi.fn())()).not.toThrow()
  })

  it('is a no-op on the web', () => {
    const dispose = onCheckoutReturn(vi.fn())
    expect(typeof dispose).toBe('function')
  })
})

describe('openCheckoutPage', () => {
  it('hands the URL to the native browser plugin', async () => {
    const app = installNative('direct')
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null)

    await openCheckoutPage('https://checkout.stripe.com/x')
    expect(app.open).toHaveBeenCalledWith({ url: 'https://checkout.stripe.com/x' })
    expect(windowOpen).not.toHaveBeenCalled()
  })

  it('opens a new tab on the web', async () => {
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null)
    await openCheckoutPage('https://checkout.stripe.com/x')
    expect(windowOpen).toHaveBeenCalledWith('https://checkout.stripe.com/x', '_blank', 'noopener')
  })
})

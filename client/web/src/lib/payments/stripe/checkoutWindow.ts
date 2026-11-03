// Hosted Checkout lives on Stripe's own page. In the native app that opens in
// the system browser / Custom Tab (the same runtime-global plugin access as
// openLink.ts, so the web build stays Capacitor-free) and the buyer comes back
// through a deep link; in a browser it is just a new tab.

interface BrowserPlugin {
  open(options: { url: string }): Promise<void>
  close?(): Promise<void>
}
interface ListenerHandle {
  remove(): void | Promise<void>
}
interface AppPlugin {
  /**
   * The native bridge's injected stub returns the handle directly; the
   * @capacitor/core proxy returns a promise for it. Both are in use.
   */
  addListener(
    event: 'appUrlOpen',
    handler: (e: { url: string }) => void,
  ): ListenerHandle | Promise<ListenerHandle>
}
interface CapacitorGlobal {
  isNativePlatform?: () => boolean
  Plugins?: { Browser?: BrowserPlugin; App?: AppPlugin }
}

function cap(): CapacitorGlobal | undefined {
  return (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor
}

/** Where Checkout sends the buyer back to in the native app; allowlisted by the backend. */
export const NATIVE_RETURN_URL = 'com.formstr.mail://pay-return'

export async function openCheckoutPage(url: string): Promise<void> {
  const browser = cap()?.isNativePlatform?.() ? cap()?.Plugins?.Browser : undefined
  if (browser) {
    await browser.open({ url })
    return
  }
  window.open(url, '_blank', 'noopener')
}

/**
 * Call `onReturn` when the app is re-opened through the checkout deep link, and
 * close the system browser. Returns a disposer.
 */
export function onCheckoutReturn(onReturn: () => void): () => void {
  const plugins = cap()?.isNativePlatform?.() ? cap()?.Plugins : undefined
  const app = plugins?.App
  if (!app) return () => {}
  let remove: (() => void | Promise<void>) | undefined
  let disposed = false
  const attach = (handle: ListenerHandle | null | undefined) => {
    const cleanup = handle?.remove
    if (!cleanup) return
    if (disposed) void cleanup()
    else remove = cleanup
  }
  // A listener that cannot be registered must not crash the app: polling still
  // settles the order, it just cannot wake the poll on the deep-link return.
  let registered: ListenerHandle | Promise<ListenerHandle>
  try {
    registered = app.addListener('appUrlOpen', (event) => {
      if (!event.url.startsWith(NATIVE_RETURN_URL)) return
      void plugins?.Browser?.close?.()
      onReturn()
    })
  } catch {
    return () => {}
  }
  const maybePromise = registered as Promise<ListenerHandle> | null | undefined
  if (maybePromise && typeof maybePromise.then === 'function') {
    void maybePromise.then(attach).catch(() => {})
  } else {
    attach(registered as ListenerHandle | null | undefined)
  }
  return () => {
    disposed = true
    void remove?.()
  }
}

import { apiUrl } from './config'

/**
 * Which products the backend currently sells (`enabled` in products.yaml).
 *
 * This is a public read: the operator's kill switch is about what can be
 * bought, not who may read the status. A failed or unreadable answer is
 * treated as enabled — the server refuses the payment anyway, and a transient
 * network blip must not hide a working workspace from its owner.
 */
export interface ProductStatus {
  products: Record<string, { enabled: boolean } | undefined>
}

export async function fetchProductStatus(): Promise<ProductStatus | null> {
  try {
    const res = await fetch(apiUrl('/api/products/status'))
    if (!res.ok) return null
    const body = (await res.json()) as ProductStatus | null
    if (!body || typeof body.products !== 'object' || body.products === null) return null
    return body
  } catch {
    return null
  }
}

/** Unknown status (failed fetch) counts as enabled. */
export function isProductEnabled(
  status: ProductStatus | null,
  product: string,
): boolean {
  return status?.products?.[product]?.enabled !== false
}

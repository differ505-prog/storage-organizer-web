import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL ?? ''
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY ?? ''

/**
 * The shared edit password is never shipped to the browser as plaintext.
 * Only a SHA-256 digest is injected through the environment, so the built
 * bundle does not contain a readable credential. The digest is compared
 * against the digest of whatever the user typed.
 */
export const sharedPasswordDigest = import.meta.env.VITE_EDIT_PASSWORD_DIGEST ?? ''
export const isEditPasswordConfigured = sharedPasswordDigest.length > 0
export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey)

export const supabase = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: false,
      },
    })
  : null

/** Hex-encode a SHA-256 digest of the given UTF-8 string. */
export async function digestPassword(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)

  // crypto.subtle is only available in secure contexts (https / localhost).
  // Plain-HTTP LAN access would otherwise throw an opaque TypeError.
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('SECURE_CONTEXT_REQUIRED')
  }

  const buffer = await crypto.subtle.digest('SHA-256', bytes)

  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

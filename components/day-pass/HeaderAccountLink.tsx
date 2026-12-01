'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'

// The header's "Log in" vs "My Bookings" link. This is a client component
// purely so it can react to the in-page login dialog: the day-pass checkout
// signs people in without navigating (so they don't lose the days they
// picked), which left the server-rendered header saying "Have an account?
// Log in" to someone who had just logged in (Caroline, 2026-09-17).
//
// `initial` comes from the server render, so the correct link is there on
// first paint with no flicker; the listener only matters after an in-page
// login fires the event below.
export const AUTH_CHANGED_EVENT = 'bizhaus:booking-auth-changed'

/**
 * Asked for by the header's "Log in", answered by any page that can sign
 * somebody in without navigating.
 *
 * Joe pressed this halfway through a booking and was taken out to
 * /my-bookings, losing everything he had filled in, while the Log in
 * inside the form behaved itself (Caroline, 2026-11-30). A page with its
 * own dialog now calls preventDefault() on this and opens that instead.
 * Nothing listening, and the link navigates as before, carrying where to
 * come back to.
 */
export const LOGIN_REQUESTED_EVENT = 'bizhaus:login-requested'

export default function HeaderAccountLink({ initial, initialName = null }: { initial: boolean; initialName?: string | null }) {
  const [isCustomer, setIsCustomer] = useState(initial)
  const [name, setName] = useState<string | null>(initialName)
  const [signingOut, setSigningOut] = useState(false)

  useEffect(() => {
    function recheck() {
      fetch('/api/day-pass/my-account')
        .then(res => res.json())
        .then(data => { setIsCustomer(!!data.customer); setName(data.customer?.first_name ?? null) })
        .catch(() => {})
    }
    window.addEventListener(AUTH_CHANGED_EVENT, recheck)
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, recheck)
  }, [])

  // Signing out had to be done from inside My Bookings, so anybody on a
  // booking page could see they were signed in with no way to stop being
  // (Caroline, 2026-11-30). Reloads rather than navigating, so you stay on
  // the page you were looking at, now signed out.
  async function signOut() {
    setSigningOut(true)
    try {
      await createClient().auth.signOut()
    } finally {
      window.location.reload()
    }
  }

  if (isCustomer) {
    return (
      <span className="flex items-center gap-3 whitespace-nowrap">
        {/* The name is the signal. "My Bookings" alone could as easily be
            an invitation to log in (Caroline, 2026-11-30). Hidden on a
            phone, where the row is tight and the two controls matter
            more than the greeting. */}
        {name && <span className="hidden sm:inline text-sm text-gray-600">Hi, {name}</span>}
        <a href="/my-bookings" className="text-sm text-booking-700 font-medium hover:underline">My Bookings</a>
        <span aria-hidden className="text-gray-300">|</span>
        <button
          type="button"
          onClick={signOut}
          disabled={signingOut}
          className="text-sm text-gray-500 hover:text-gray-700 hover:underline disabled:opacity-50"
        >
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </span>
    )
  }
  return (
    <span className="text-sm text-gray-500 whitespace-nowrap">
      <span className="hidden sm:inline">Have an account? </span>
      <a
        href="/my-bookings/login"
        onClick={e => {
          const asked = new CustomEvent(LOGIN_REQUESTED_EVENT, { cancelable: true })
          const handled = !window.dispatchEvent(asked)
          if (handled) { e.preventDefault(); return }
          // Nothing on this page can do it in place, so go to the login
          // page and come straight back here afterwards.
          e.preventDefault()
          const back = window.location.pathname + window.location.search
          window.location.href = `/my-bookings/login?next=${encodeURIComponent(back)}`
        }}
        className="text-booking-700 font-medium hover:underline"
      >Log in</a>
    </span>
  )
}

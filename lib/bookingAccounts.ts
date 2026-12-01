import { createAdminClient } from '@/lib/supabase/server'

/**
 * Is this an address we could actually reach?
 *
 * "test@test" passes the browser's own type="email" check, which only
 * wants an @, so somebody typed one and got a real account out of it
 * (Caroline, 2026-11-30). Requiring a dot after the @ is the same shape
 * /book's own booking route has always demanded, so an address that got
 * past here would have been rejected a moment later anyway.
 *
 * Deliberately loose beyond that. Anything stricter starts refusing valid
 * addresses, and the only proof an address works is sending to it.
 */
export function isPlausibleEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
}

export type CreateBookingCustomerResult =
  | { ok: true; customerId: string }
  | { ok: false; status: number; error: string }

// Shared account-creation logic for the booking_customers system — used by
// both day-pass and /book, since they intentionally share one lightweight
// account system (see migration 044/045 notes). Kept in one place after a
// bug where day-pass's duplicate-email detection was fixed but would have
// silently stayed broken in a second, separately-hand-copied version.
// phone is here so checkout can stop asking somebody who is signed in for
// a number we already hold (Caroline, 2026-11-30).
export type BookingCustomer = { id: string; first_name: string; last_name: string; email: string; phone: string | null }

// Someone who already has a BizHaus login (staff or a portal member) can't
// sign up for a booking account — the email is taken — and logging in used
// to dead-end because no booking_customers row existed (found 2026-09-02,
// fixed 2026-09-15). This returns their booking account, building it from
// their existing login + portal name. With create=false it only looks
// (so merely visiting /day-pass doesn't add anyone to Booking Accounts);
// create=true is used when they log in there or actually check out.
export async function getOrLinkBookingCustomer(userId: string, create: boolean): Promise<BookingCustomer | null> {
  const admin = createAdminClient()
  const { data: existing } = await admin
    .from('booking_customers')
    .select('id, first_name, last_name, email, phone')
    .eq('id', userId)
    .maybeSingle()
  if (existing) return existing

  const { data: authData } = await admin.auth.admin.getUserById(userId)
  const email = authData?.user?.email?.toLowerCase()
  if (!email) return null

  const { data: profile } = await admin
    .from('profiles')
    .select('first_name, last_name, full_name')
    .eq('id', userId)
    .maybeSingle()
  const [fullFirst, ...fullRest] = (profile?.full_name ?? '').trim().split(/\s+/)
  const first_name = profile?.first_name?.trim() || fullFirst || email.split('@')[0]
  const last_name  = profile?.last_name?.trim() || fullRest.join(' ')

  // A staff or member login being linked for the first time has no
  // booking phone yet; checkout asks for one and saves it.
  const customer = { id: userId, first_name, last_name, email, phone: null }
  if (!create) return customer

  const { error } = await admin.from('booking_customers').upsert(customer, { onConflict: 'id', ignoreDuplicates: true })
  if (error) {
    console.error('[bookingAccounts] Link existing login error:', error.message)
    return null
  }
  return customer
}

export async function createBookingCustomerAccount({
  firstName, lastName, email, password, phone,
}: {
  firstName: string
  lastName: string
  email: string
  password: string
  phone?: string
}): Promise<CreateBookingCustomerResult> {
  if (!firstName.trim() || !lastName.trim() || !email.trim() || !password) {
    return { ok: false, status: 400, error: 'Missing required fields.' }
  }
  // Here rather than in each route, so day pass and rooms cannot drift.
  if (!isPlausibleEmail(email)) {
    return { ok: false, status: 400, error: 'That does not look like an email address. Please check it.' }
  }
  // Required on both products since 2026-10-01 (Joe's call). Same shape
  // check as /book has always used.
  if (!phone?.trim()) {
    return { ok: false, status: 400, error: 'A phone number is required.' }
  }
  if (!/^[\d\s()+\-\.]{7,20}$/.test(phone.trim())) {
    return { ok: false, status: 400, error: 'Invalid phone number.' }
  }
  if (password.length < 8) {
    return { ok: false, status: 400, error: 'Password must be at least 8 characters.' }
  }

  const admin = createAdminClient()
  const normalizedEmail = email.trim().toLowerCase()

  const { data: authData, error: authError } = await admin.auth.admin.createUser({
    email: normalizedEmail,
    password,
    email_confirm: true,
  })

  if (authError) {
    // Match on the stable error code, not the message text — Supabase's
    // actual wording ("...has already been registered") doesn't contain
    // the substring "already registered".
    if (authError.code === 'email_exists' || authError.message.includes('already registered')) {
      return { ok: false, status: 409, error: 'An account with this email already exists. Please log in instead.' }
    }
    console.error('[bookingAccounts] Auth create error:', authError.message)
    return { ok: false, status: 500, error: 'Failed to create account.' }
  }

  const { error: dbError } = await admin.from('booking_customers').insert({
    id: authData.user.id,
    first_name: firstName.trim(),
    last_name: lastName.trim(),
    email: normalizedEmail,
    phone: phone.trim(),
  })

  if (dbError) {
    console.error('[bookingAccounts] DB insert error:', dbError.message)
    // Roll back the auth user so a failed signup doesn't leave an orphaned account.
    await admin.auth.admin.deleteUser(authData.user.id)
    return { ok: false, status: 500, error: 'Failed to create account.' }
  }

  return { ok: true, customerId: authData.user.id }
}

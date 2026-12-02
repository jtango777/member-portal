import { createClient, createAdminClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { stripeForPayment } from '@/lib/stripe'
import { createSalesReceipt, roomQbItemName } from '@/lib/quickbooks'
import { claimForReceipt, releaseReceiptClaim } from '@/lib/qbReceiptClaim'

// Write the QuickBooks receipt for a room booking that never got one
// (Caroline, 2026-12-01).
//
// A receipt can fail without touching the booking or the card: QuickBooks
// needing reconnection, or a product name that matches nothing. Both send an
// alert and leave the sale with no receipt, and until now the only repair was
// typing one into QuickBooks by hand and hoping it matched the shape of every
// other receipt. CCCF987E was the first real case, from the hour El Segundo's
// product name was wrong.
//
// This re-runs the same createSalesReceipt call with the same arguments the
// booking route would have passed, so the result is identical to the one that
// should have been written: same customer matched by email, same product,
// same description and private note.
//
// Deliberately narrow: it refuses a booking that already has a receipt, so it
// can never produce a duplicate, and it is a no-op on anything unpaid.

async function assertAdmin() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null
  const { data: profile } = await supabase.from('profiles').select('is_admin').eq('id', user.id).single()
  return profile?.is_admin ? user : null
}

export async function POST(request: Request) {
  const user = await assertAdmin()
  if (!user) return NextResponse.json({ error: 'Admins only' }, { status: 403 })

  const { confirmation_number } = await request.json()
  if (!confirmation_number) {
    return NextResponse.json({ error: 'confirmation_number is required' }, { status: 400 })
  }

  const admin = createAdminClient()
  const { data: booking, error } = await admin
    .from('external_bookings')
    .select('id, confirmation_number, status, external_name, external_email, external_phone, start_time, end_time, qb_receipt_id, stripe_payment_intent_id, room_id')
    .eq('confirmation_number', confirmation_number)
    .maybeSingle()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!booking) return NextResponse.json({ error: `No booking ${confirmation_number}` }, { status: 404 })

  if (booking.qb_receipt_id) {
    return NextResponse.json({
      error: `${confirmation_number} already has receipt ${booking.qb_receipt_id}. Refusing, so this cannot create a duplicate.`,
    }, { status: 409 })
  }
  if (!booking.stripe_payment_intent_id) {
    return NextResponse.json({ error: `${confirmation_number} has no payment, so there is nothing to receipt.` }, { status: 400 })
  }

  const { data: room } = await admin
    .from('rooms')
    .select('name, external_name, location_id')
    .eq('id', booking.room_id)
    .single()
  if (!room) return NextResponse.json({ error: 'Room not found' }, { status: 404 })

  const itemName = roomQbItemName(room.location_id)
  if (!itemName) {
    return NextResponse.json({
      error: `No conference room product is configured for location ${room.location_id}. Add it to ROOM_QB_ITEM_BY_LOCATION in lib/quickbooks.ts first.`,
    }, { status: 400 })
  }

  // The claim is what stops this racing the webhook's own backup path.
  if (!await claimForReceipt(admin, 'external_bookings', booking.id)) {
    return NextResponse.json({
      error: 'Another receipt attempt is already in flight for this booking. Try again in a minute.',
    }, { status: 409 })
  }

  try {
    const stripe = await stripeForPayment(room.location_id, booking.stripe_payment_intent_id)
    const pi = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id)
    const amount = (pi.amount_received || pi.amount) / 100

    // Pacific, via Intl rather than date-fns: Vercel runs in UTC and
    // formatting a timestamp there has put the wrong time in front of
    // customers twice before.
    const startDt = new Date(booking.start_time)
    const endDt = new Date(booking.end_time)
    const timeOpts: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' }
    const dateOpts: Intl.DateTimeFormatOptions = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Los_Angeles' }
    const startLabel = startDt.toLocaleTimeString('en-US', timeOpts)
    const endLabel = endDt.toLocaleTimeString('en-US', timeOpts)
    const dateLabel = startDt.toLocaleDateString('en-US', dateOpts)
    const roomLabel = room.external_name ?? room.name

    const receipt = await createSalesReceipt(room.location_id, {
      guestName: booking.external_name,
      email: booking.external_email,
      phone: booking.external_phone,
      roomName: roomLabel,
      date: dateLabel,
      time: `${startLabel} – ${endLabel}`,
      amount,
      itemName,
      requireExistingItem: true,
      description: `${roomLabel} — ${dateLabel}, ${startLabel} – ${endLabel}`,
    })

    if (!receipt?.Id) {
      await releaseReceiptClaim(admin, 'external_bookings', booking.id)
      return NextResponse.json({ error: 'QuickBooks returned no receipt id.' }, { status: 502 })
    }

    await admin.from('external_bookings').update({ qb_receipt_id: receipt.Id }).eq('id', booking.id)

    return NextResponse.json({
      ok: true,
      confirmation_number,
      qb_receipt_id: receipt.Id,
      item: itemName,
      amount,
      description: `${roomLabel} — ${dateLabel}, ${startLabel} – ${endLabel}`,
    })
  } catch (err: unknown) {
    await releaseReceiptClaim(admin, 'external_bookings', booking.id)
    const message = err instanceof Error ? err.message : String(err)
    if (message.startsWith('QB_ITEM_NOT_FOUND')) {
      return NextResponse.json({
        error: `QuickBooks has no product named "${itemName}" in this location's books. Fix the name in ROOM_QB_ITEM_BY_LOCATION, then retry.`,
      }, { status: 400 })
    }
    if (message === 'QB_NEEDS_RECONNECT') {
      return NextResponse.json({ error: 'QuickBooks needs reconnecting for this location.' }, { status: 400 })
    }
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

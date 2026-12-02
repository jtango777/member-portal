import { createAdminClient, createClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { getPacificDayBounds, formatReceiptDate } from '@/lib/utils'
import { sendExternalBookingReceipt, sendExternalBookingStaffNotification, sendSystemAlert } from '@/lib/email'
import { rateLimit } from '@/lib/rate-limit'
import { createSalesReceipt, roomQbItemName } from '@/lib/quickbooks'
import { claimForReceipt, releaseReceiptClaim } from '@/lib/qbReceiptClaim'
import { roomBookingError } from '@/lib/bookingRules'
import { bookingPhoneFor } from '@/lib/locations'
import { getClosureMap } from '@/lib/settings'
import Stripe from 'stripe'
import { stripeFor } from '@/lib/stripe'
import { format } from 'date-fns'


function pacificToUTC(dateStr: string, timeStr: string): Date {
  const { start: dayStart } = getPacificDayBounds(dateStr)
  const [h, m] = timeStr.split(':').map(Number)
  return new Date(dayStart.getTime() + h * 3600000 + m * 60000)
}

// Any failure AFTER a successful payment has to give the money back —
// otherwise the customer is charged with no booking. Staff get an alert
// either way. (Added with the day-pass version, 2026-09-15.)
async function refundAndAlert(stripe: Stripe, paymentIntentId: string, reason: string, details: Record<string, unknown>) {
  let refunded = false
  try {
    await stripe.refunds.create({ payment_intent: paymentIntentId })
    refunded = true
  } catch (err) {
    console.error('[book/request] Refund failed:', paymentIntentId, err)
  }
  try {
    await sendSystemAlert(refunded ? `${reason} — charge refunded` : `${reason} — REFUND FAILED, refund by hand`, {
      payment_intent: paymentIntentId, ...details,
    })
  } catch (err) {
    console.error('[book/request] Alert failed:', err)
  }
}

export async function POST(request: Request) {
  const ip = request.headers.get('x-forwarded-for') ?? 'unknown'
  if (!rateLimit(ip, 10, 60_000)) {
    return NextResponse.json({ error: 'Too many requests. Please try again later.' }, { status: 429 })
  }

  const admin = createAdminClient()
  const body  = await request.json()

  const { room_id, date, start, end, name, email, phone, company_name, notes, customer_id, stripe_payment_intent_id } = body

  if (!room_id || !date || !start || !end || !name || !email || !phone || !customer_id) {
    return NextResponse.json({ error: 'Missing required fields.' }, { status: 400 })
  }

  /**
   * Proof of who is booking, which replaced a second "I'm not a robot"
   * check here (Caroline, 2026-11-23).
   *
   * The page used to carry two of those boxes, one for the account and one
   * for this call, because a tick is good for a single use. It also meant
   * this route took `customer_id` on trust: it checked such a customer
   * existed, never that the sender was that customer. The box was doing
   * the guarding, and badly.
   *
   * The session does it properly. booking_customers.id is the auth user's
   * id (lib/bookingAccounts), so these must be the same person. New
   * customers are signed in by the form right after their account is made,
   * before this runs, so there is always a session by now.
   */
  const { data: { user } } = await (await createClient()).auth.getUser()
  if (!user || user.id !== customer_id) {
    return NextResponse.json({ error: 'Please sign in again and retry your booking.' }, { status: 401 })
  }

  // Confirm the account is real before trusting anything else in the body.
  const { data: customer } = await admin.from('booking_customers').select('id').eq('id', customer_id).single()
  if (!customer) return NextResponse.json({ error: 'Account not found.' }, { status: 404 })


  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: 'Invalid email address.' }, { status: 400 })
  }

  if (!/^[\d\s()+\-\.]{7,20}$/.test(phone)) {
    return NextResponse.json({ error: 'Invalid phone number.' }, { status: 400 })
  }

  // The room is fetched before the rule check because every Stripe call
  // below needs to know which entity's account the money is on, including
  // the refund issued when the rules are broken (2026-10-06).
  const { data: room } = await admin
    .from('rooms')
    .select('id, name, external_name, price_per_hour, location_id, location:locations(name)')
    .eq('id', room_id)
    .eq('external_bookable', true)
    .single()

  if (!room) return NextResponse.json({ error: 'Room not found.' }, { status: 404 })

  const stripe = stripeFor(room.location_id)

  // The booking rules again (the payment step checks them first). Anyone
  // hitting this route directly skips the page entirely, so this is the
  // check that actually protects the calendar.
  const ruleProblem = roomBookingError(date, start, end, await getClosureMap('rooms'), bookingPhoneFor(room.location_id))
  if (ruleProblem) {
    if (stripe_payment_intent_id) {
      await refundAndAlert(stripe, stripe_payment_intent_id, 'Room booking broke the booking rules', { room_id, date, start, end, reason: ruleProblem })
      return NextResponse.json({ error: `${ruleProblem} That charge has been refunded.` }, { status: 400 })
    }
    return NextResponse.json({ error: ruleProblem }, { status: 400 })
  }

  const startTime = pacificToUTC(date, start)
  const endTime   = pacificToUTC(date, end)

  if (endTime <= startTime) {
    return NextResponse.json({ error: 'End time must be after start time.' }, { status: 400 })
  }

  // Require payment for paid rooms
  if (room.price_per_hour && room.price_per_hour > 0) {
    if (!stripe_payment_intent_id) {
      return NextResponse.json({ error: 'Payment is required for this room.' }, { status: 400 })
    }

    const pi = await stripe.paymentIntents.retrieve(stripe_payment_intent_id)

    if (pi.status !== 'succeeded') {
      return NextResponse.json({ error: 'Payment has not been completed.' }, { status: 400 })
    }

    // One payment, one booking. Without this, a customer could pay once
    // and then send the same payment again for a second slot, getting it
    // free (found in testing, 2026-09-22). Never refund here: that money
    // belongs to the booking that used it first.
    const { data: alreadyUsed } = await admin
      .from('external_bookings')
      .select('id')
      .eq('stripe_payment_intent_id', stripe_payment_intent_id)
      .maybeSingle()
    if (alreadyUsed) {
      return NextResponse.json({ error: 'That payment has already been used for another booking. Please start a new booking.' }, { status: 409 })
    }

    const [sh, sm] = start.split(':').map(Number)
    const [eh, em] = end.split(':').map(Number)
    const hours = ((eh * 60 + em) - (sh * 60 + sm)) / 60
    const expectedCents = Math.round(hours * (room.price_per_hour as number) * 100)
    // Exact match, so an overpayment is refunded rather than pocketed.
    if (pi.amount !== expectedCents) {
      await refundAndAlert(stripe, pi.id, 'Room booking payment did not match the booking', { expectedCents, paidCents: pi.amount, room_id, date, start, end })
      return NextResponse.json({ error: 'Your booking changed after payment was set up, so we refunded that charge. Please try again.' }, { status: 400 })
    }
  }

  // Check for conflicts
  const { data: conflicts } = await admin
    .from('reservations')
    .select('id')
    .eq('room_id', room_id)
    .lt('start_time', endTime.toISOString())
    .gt('end_time', startTime.toISOString())

  if (conflicts && conflicts.length > 0) {
    if (stripe_payment_intent_id) {
      await refundAndAlert(stripe, stripe_payment_intent_id, 'Room booking lost the slot after payment', { room_id, date, start, end })
    }
    return NextResponse.json(
      { error: 'This time slot was just booked, so we refunded that charge. Please go back and select another time.' },
      { status: 409 }
    )
  }

  // Create a blocking reservation (slot held immediately)
  const { data: reservation, error: resError } = await admin
    .from('reservations')
    .insert({
      room_id,
      user_id:              null,   // no member user for external bookings
      company_id:           null,
      title:                `External Booking — ${name}`,
      notes:                null,
      start_time:           startTime.toISOString(),
      end_time:             endTime.toISOString(),
      is_external_booking:  true,
    })
    .select('id')
    .single()

  if (resError || !reservation) {
    console.error('[book/request] Reservation insert error:', resError?.message)
    if (stripe_payment_intent_id) {
      await refundAndAlert(stripe, stripe_payment_intent_id, 'Room booking could not be saved after payment', { room_id, date, start, end, error: resError?.message })
    }
    if (resError?.message?.includes('no_overlapping_reservations')) {
      return NextResponse.json({ error: 'This time slot was just booked, so we refunded that charge. Please go back and select another time.' }, { status: 409 })
    }
    return NextResponse.json({ error: 'Something went wrong creating your reservation, so we refunded that charge. Please try again.' }, { status: 500 })
  }

  // Generated here, not derived from the row's id, so it is a real stored
  // value staff can search for when somebody rings up quoting it
  // (Caroline, 2026-11-20). Same shape as a day pass number.
  const confirmationNumber = crypto.randomUUID().slice(0, 8).toUpperCase()

  // Create the external booking record
  const { data: booking, error: bookingError } = await admin
    .from('external_bookings')
    .insert({
      confirmation_number: confirmationNumber,
      room_id,
      reservation_id:  reservation.id,
      customer_id,
      external_name:   name.trim(),
      external_email:  email.trim().toLowerCase(),
      external_phone:  phone.trim(),
      company_name:    company_name?.trim() || null,
      notes:           notes?.trim() || null,
      start_time:      startTime.toISOString(),
      end_time:        endTime.toISOString(),
      status:          'confirmed',
      stripe_payment_intent_id: stripe_payment_intent_id ?? null,
    })
    .select('id')
    .single()

  if (bookingError || !booking) {
    // Roll back the reservation if external booking fails
    await admin.from('reservations').delete().eq('id', reservation.id)
    // The database refused a payment that already paid for another booking
    // (migration 053). That's the reuse check above losing a race, not a
    // failed booking — never refund here, the money is the first booking's.
    if (bookingError?.message?.includes('external_bookings_one_payment_per_booking')) {
      return NextResponse.json({ error: 'That payment has already been used for another booking. Please start a new booking.' }, { status: 409 })
    }
    if (stripe_payment_intent_id) {
      await refundAndAlert(stripe, stripe_payment_intent_id, 'Room booking could not be saved after payment', { room_id, date, start, end, error: bookingError?.message })
    }
    return NextResponse.json({ error: 'Something went wrong saving your booking, so we refunded that charge. Please try again or email support@bizhaus.com.' }, { status: 500 })
  }

  // Shared formatting for both emails below — computed once so a second
  // Stripe lookup isn't needed for the staff notification. Wrapped in its
  // own try/catch (same as the emails that use it) so a Stripe hiccup
  // here still can't fail the booking response — it just means the
  // emails go out with a blank amount instead of not going out at all.
  let cardLast4: string | null = null
  let cardBrand: string | null = null
  let amountPaid = ''

  try {
    if (stripe_payment_intent_id) {
      const pi = await stripe.paymentIntents.retrieve(stripe_payment_intent_id)
      amountPaid = `$${(pi.amount / 100).toFixed(2)}`

      if (pi.latest_charge) {
        const charge = await stripe.charges.retrieve(pi.latest_charge as string)
        cardLast4 = charge.payment_method_details?.card?.last4 ?? null
        cardBrand = charge.payment_method_details?.card?.brand ?? null
      }
    }
  } catch (err) {
    console.error('[email] Failed to look up payment details for confirmation emails:', err)
  }

  const padTime = (t: string) => t.includes(':') && t.indexOf(':') < 2 ? '0' + t : t
  const formattedDate = format(new Date(date + 'T12:00:00'), 'EEEE, MMMM d, yyyy')
  const startLabel = format(new Date(`2000-01-01T${padTime(start)}:00`), 'h:mm a')
  const endLabel = format(new Date(`2000-01-01T${padTime(end)}:00`), 'h:mm a')
  const loc = room.location as { name: string } | { name: string }[] | null
  const locationName = Array.isArray(loc) ? loc[0]?.name ?? '' : loc?.name ?? ''
  // Hardcoded per location in lib/quickbooks.ts. No longer read from the
  // location's qb_room_item column, whose values were all wrong: see
  // ROOM_QB_ITEM_BY_LOCATION for the history.
  const roomItemName = roomQbItemName(room.location_id)

  // Create the QuickBooks sales receipt right here, not in the Stripe
  // webhook — the webhook fires the instant Stripe confirms payment, often
  // *before* the inserts above have actually landed, since this route and
  // the webhook run concurrently with no guaranteed ordering. Creating the
  // receipt here instead means the row is guaranteed to already exist.
  // Free rooms (no price_per_hour) never have a payment intent, so nothing
  // to receipt for those. The webhook's backup could land while this is
  // waiting on QuickBooks and make a second receipt, so the booking is
  // claimed first and only the claim holder goes on (lib/qbReceiptClaim.ts).
  if (stripe_payment_intent_id && await claimForReceipt(admin, 'external_bookings', booking.id)) {
    try {
      if (!roomItemName) {
        throw new Error(
          `QB_ITEM_NOT_FOUND: no conference room product/service is configured for location ${room.location_id}`
        )
      }
      // amountPaid was already looked up just above for the emails — reuse
      // it rather than a second Stripe call, unless that lookup itself
      // failed (left it as ''), in which case fetch it directly here.
      const amountDollars = amountPaid
        ? Number(amountPaid.replace(/[^0-9.]/g, ''))
        : (await stripe.paymentIntents.retrieve(stripe_payment_intent_id)).amount / 100

      const receipt = await createSalesReceipt(room.location_id, {
        guestName: name.trim(),
        email: email.trim().toLowerCase(),
        phone: phone.trim(),
        roomName: (room.external_name ?? room.name) as string,
        date: formattedDate,
        time: `${startLabel} – ${endLabel}`,
        amount: amountDollars,
        // The conference room product already in that company's books; the
        // name differs per entity, so it comes from the location.
        itemName: roomItemName,
        // Never let a near-miss name invent a second conference room product
        // and split the revenue line in two (Caroline, 2026-12-01). A miss
        // throws, lands in the catch below, and alerts staff — the booking
        // and the card are untouched either way.
        requireExistingItem: true,
        description: `${room.external_name ?? room.name} — ${formattedDate}, ${startLabel} – ${endLabel}`,
      })
      if (receipt?.Id) {
        await admin.from('external_bookings').update({ qb_receipt_id: receipt.Id }).eq('id', booking.id)
      }
    } catch (err: any) {
      await releaseReceiptClaim(admin, 'external_bookings', booking.id)
      if (err?.message === 'QB_NEEDS_RECONNECT') {
        console.warn('[qb] Location needs reconnection — skipping sales receipt')
        await sendSystemAlert('QuickBooks needs reconnecting', {
          location_id: room.location_id, confirmation_number: confirmationNumber,
        })
      } else if (err?.message?.startsWith('QB_ITEM_NOT_FOUND')) {
        // The one failure a person can fix in a minute, so say exactly what
        // to fix rather than leaving a stack trace in an alert.
        console.error('[qb]', err.message)
        await sendSystemAlert('QuickBooks product name does not match the books', {
          location_id: room.location_id,
          confirmation_number: confirmationNumber,
          looked_for: roomItemName,
          what_to_do: `No product/service matching "${roomItemName}" exists in this location's QuickBooks. The booking and the payment are fine, but no receipt was written. Either the product is named something else in these books, or it is missing. Capitalization does not matter, the wording and punctuation do. The names live in ROOM_QB_ITEM_BY_LOCATION in lib/quickbooks.ts, one per location. Fix that, then enter this one receipt by hand.`,
        })
      } else {
        console.error('[qb] Failed to create sales receipt:', err)
        await sendSystemAlert('Room booking QB receipt creation failed', {
          location_id: room.location_id, confirmation_number: confirmationNumber,
          error: err?.message ?? String(err),
        })
      }
    }
  }

  // Send confirmation / receipt email (non-blocking — don't fail the booking if email fails)
  try {
    await sendExternalBookingReceipt(email.trim().toLowerCase(), {
      confirmationNumber,
      room: (room.external_name ?? room.name) as string,
      location: locationName,
      date: formattedDate,
      time: `${startLabel} – ${endLabel}`,
      // The real instants as well as the labels, so the email can attach a
      // calendar invite for the booking.
      startTime,
      endTime,
      guestName: name.trim(),
      amountPaid,
      cardLast4,
      cardBrand,
      paymentDate: formatReceiptDate(),
    })
    console.log('[email] Receipt sent successfully')
  } catch (err) {
    console.error('[email] Failed to send external booking receipt:', err)
  }

  // Staff notification — separate try/catch so a failure here never
  // affects the customer's own confirmation email above.
  try {
    await sendExternalBookingStaffNotification({
      confirmationNumber,
      guestName: name.trim(),
      guestEmail: email.trim().toLowerCase(),
      room: (room.external_name ?? room.name) as string,
      location: locationName,
      date: formattedDate,
      time: `${startLabel} – ${endLabel}`,
      amountPaid,
    })
  } catch (err) {
    console.error('[email] Failed to send external booking staff notification:', err)
    await sendSystemAlert('Room booking staff notification email failed', {
      confirmation_number: confirmationNumber, error: err instanceof Error ? err.message : String(err),
    })
  }

  return NextResponse.json({ ok: true, booking_id: booking.id }, { status: 201 })
}

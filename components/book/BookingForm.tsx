'use client'

import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { format } from 'date-fns'
import { ArrowLeft, CheckCircle, Clock, MapPin, Users, Eye, EyeOff } from 'lucide-react'
import { stripePromiseFor } from '@/lib/stripeClient'
import {
  Elements,
  PaymentElement,
  useStripe,
  useElements,
} from '@stripe/react-stripe-js'
import { cn } from '@/lib/utils'
import Recaptcha, { RecaptchaHandle } from '@/components/Recaptcha'
import { createClient } from '@/lib/supabase/client'
import { AUTH_CHANGED_EVENT, LOGIN_REQUESTED_EVENT } from '@/components/day-pass/HeaderAccountLink'
import { money } from '@/lib/money'


type ExistingCustomer = { id: string; first_name: string; last_name: string; email: string; phone?: string | null }

type Props = {
  roomId:       string
  /** Picks the Stripe account, which is per entity (2026-10-06). */
  locationId:   string
  roomName:     string
  locationName: string
  locationSlug: string
  capacity:     number
  pricePerHour: number
  date:         string
  start:        string
  end:          string
  startLabel:   string
  endLabel:     string
}

function slotToMinutes(slot: string): number {
  const [h, m] = slot.split(':').map(Number)
  return h * 60 + m
}

// ── Inner form — has access to Stripe hooks ────────────────────────────────
function CheckoutForm({
  roomId, roomName, locationName, locationSlug,
  capacity, pricePerHour, date, start, end, startLabel, endLabel,
  estimatedTotal, formattedDate, existingCustomer, setExistingCustomer, accountKnown, onSuccess,
}: Props & { estimatedTotal: number; formattedDate: string; existingCustomer: ExistingCustomer | null; setExistingCustomer: (c: ExistingCustomer) => void; accountKnown: boolean; onSuccess: (email: string) => void }) {
  const stripe   = useStripe()
  const elements = useElements()

  const [firstName, setFirstName] = useState('')
  const [lastName,  setLastName]  = useState('')
  const [email,   setEmail]   = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [phone,   setPhone]   = useState('')
  // Joe was asked for a number his account already had (Caroline,
  // 2026-11-30). Filled in only while the box is still empty, so it never
  // lands on top of something being typed, and left editable: the number
  // for a booking is who to ring about that booking, which is not always
  // the one on file.
  useEffect(() => {
    const known = existingCustomer?.phone
    if (known) setPhone(current => current.trim() ? current : known)
  }, [existingCustomer])
  const [company, setCompany] = useState('')
  const [notes,   setNotes]   = useState('')
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const [recaptchaToken, setRecaptchaToken] = useState<string | null>(null)
  const recaptchaRef = useRef<RecaptchaHandle>(null)

  // Name on the card, asked for separately because the card is often not
  // in the name of the person booking (Caroline, 2026-11-24). Same shape
  // as Tucson's checkout.
  //
  // It follows the account name until somebody edits it, rather than being
  // copied once: a new customer types their name a few fields above this,
  // so a one-off copy at mount would only ever catch an empty string.
  const [cardFirst, setCardFirst] = useState('')
  const [cardLast,  setCardLast]  = useState('')
  const [cardNameEdited, setCardNameEdited] = useState(false)
  const accountFirst = existingCustomer ? existingCustomer.first_name : firstName
  const accountLast  = existingCustomer ? existingCustomer.last_name  : lastName
  const shownCardFirst = cardNameEdited ? cardFirst : accountFirst
  const shownCardLast  = cardNameEdited ? cardLast  : accountLast
  const cardName = `${shownCardFirst.trim()} ${shownCardLast.trim()}`.trim()
  // One "I'm not a robot" box, and only for someone making an account. A
  // tick is good for a single use, which is why there used to be two: one
  // for the account, one for the booking. The booking now proves who you
  // are with your session instead, so one tick is enough and somebody
  // already signed in needs none (Caroline, 2026-11-23).
  const recaptchaBox = useRef<HTMLDivElement>(null)
  // Logging in happens in a dialog over the page, same as day pass — being
  // sent to /my-bookings/login mid-checkout means losing the room and time
  // you picked (Caroline, 2026-09-17).
  const [showLogin, setShowLogin] = useState(false)
  // The header's "Log in" asks before it navigates. Answering it here
  // keeps somebody mid-checkout exactly where they are, which is what
  // the Log in inside this form already did (Caroline, 2026-11-30).
  useEffect(() => {
    function handle(e: Event) {
      e.preventDefault()
      setShowLogin(true)
      setLoginError(null)
    }
    window.addEventListener(LOGIN_REQUESTED_EVENT, handle)
    return () => window.removeEventListener(LOGIN_REQUESTED_EVENT, handle)
  }, [])
  const [loggingIn, setLoggingIn] = useState(false)
  const [loginEmail, setLoginEmail] = useState('')
  const [loginPassword, setLoginPassword] = useState('')
  const [loginError, setLoginError] = useState<string | null>(null)

  async function handleLogin() {
    setLoggingIn(true)
    setLoginError(null)
    const { error } = await createClient().auth.signInWithPassword({ email: loginEmail.trim(), password: loginPassword })
    if (error) { setLoginError('Incorrect email or password.'); setLoggingIn(false); return }
    const res = await fetch('/api/day-pass/my-account', { method: 'POST' })
    const data = await res.json()
    if (!res.ok || !data.customer) {
      setLoginError(data.error ?? 'Could not load your account. Please try again.')
      setLoggingIn(false)
      return
    }
    window.dispatchEvent(new Event(AUTH_CHANGED_EVENT))
    setExistingCustomer(data.customer)
    setShowLogin(false)
    setLoggingIn(false)
  }

  async function handleSignOut() {
    await createClient().auth.signOut()
    window.location.reload()
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!stripe || !elements) return
    // Belt and braces: the sign-up fields and the robot check are not on
    // screen until this is known, so nothing should be demanded of them yet.
    if (!accountKnown) {
      setError('One moment, still checking whether you have an account.')
      return
    }
    if (!existingCustomer && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      // The browser's own type="email" accepts "test@test", so somebody
      // typed one and got an account (Caroline, 2026-11-30). Same shape
      // the server now insists on, said here so they hear it sooner.
      setError('That does not look like an email address. Please check it.')
      return
    }
    if (!existingCustomer && password.length < 8) {
      setError('Your password needs to be at least 8 characters.')
      return
    }
    if (!shownCardFirst.trim() || !shownCardLast.trim()) {
      setError('Please give the first and last name on the card.')
      return
    }
    // Google expires a tick after about two minutes, so it can lapse while
    // a card is being filled in. Say so and go to it rather than leaving
    // someone to hunt for what is wrong (Chris, testing, 2026-11-23).
    if (!existingCustomer && !recaptchaToken) {
      setError('Please tick the "I\'m not a robot" check. It expires after a couple of minutes, so it may need doing again.')
      recaptchaBox.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }

    setLoading(true)
    setError(null)

    // 1. One last look before anything is created or charged.
    //
    // Runs before the account, not just before the payment: a collision
    // used to leave a brand new account behind for a booking that never
    // happened (Caroline, 2026-11-30).
    //
    // The slot is not held while somebody fills this in, so two people can
    // sit on the same time and both pay. The server checks again after
    // payment and refunds the loser, which is safe but a wretched
    // experience: charged, then told it is gone, then waiting days for the
    // refund. Checking here shrinks the window from the length of a
    // checkout to about a second (Caroline, 2026-11-30).
    //
    // It narrows the race, it does not end it. The database constraint and
    // the refund after payment are still what make this correct.
    try {
      const availRes = await fetch(`/api/book/availability?roomId=${roomId}&date=${date}`)
      const blocked: string[] = (await availRes.json())?.blockedSlots ?? []
      // Slot values are unpadded, e.g. "9:00" and "14:30", same as the API.
      const slot = (mins: number) => `${Math.floor(mins / 60)}:${mins % 60 === 0 ? '00' : '30'}`
      const toMins = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m }
      const wanted: string[] = []
      for (let m = toMins(start); m < toMins(end); m += 30) wanted.push(slot(m))
      if (wanted.some(w => blocked.includes(w))) {
        setError('Sorry, somebody just booked this time. You have not been charged. Please go back and pick another slot.')
        setLoading(false)
        return
      }
    } catch {
      // The check itself failing must not block a legitimate booking: the
      // server still checks after payment, and refunds if the slot has gone.
    }


    // 2. Create the account if this isn't an already-logged-in
    // customer — /meetingrooms now requires one, same as day-pass.
    let customerId = existingCustomer?.id
    const guestName = existingCustomer ? `${existingCustomer.first_name} ${existingCustomer.last_name}` : `${firstName.trim()} ${lastName.trim()}`
    const guestEmail = existingCustomer ? existingCustomer.email : email.trim()

    if (customerId) {
      // Staff/member logins may not have a booking account row yet — make
      // sure it exists before paying, or the booking would fail afterward.
      const linkRes = await fetch('/api/day-pass/my-account', { method: 'POST' })
      if (!linkRes.ok) {
        setError((await linkRes.json()).error ?? 'Something went wrong with your account.')
        setLoading(false)
        return
      }
    } else {
      const accRes = await fetch('/api/book/create-account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ first_name: firstName, last_name: lastName, email, password, phone, recaptcha_token: recaptchaToken }),
      })
      const accData = await accRes.json()
      if (!accRes.ok) {
        setError(accData.error ?? 'Something went wrong creating your account.')
        recaptchaRef.current?.reset()
        setLoading(false)
        return
      }
      customerId = accData.customer_id

      // Creating the account via the admin API (server-side) doesn't log
      // the browser in — sign in explicitly so they're actually
      // authenticated once this completes, not just left with an account
      // that exists but no session.
      await createClient().auth.signInWithPassword({ email, password })
      // Header says "Log in" until told otherwise — see HeaderAccountLink.
      window.dispatchEvent(new Event(AUTH_CHANGED_EVENT))
    }

    // 3. Confirm payment with Stripe
    const { error: stripeError, paymentIntent } = await stripe.confirmPayment({
      elements,
      redirect: 'if_required',
      // Stripe is told not to collect the name (see the PaymentElement
      // options), so it has to be handed over here.
      confirmParams: {
        payment_method_data: { billing_details: { name: cardName } },
      },
    })

    if (stripeError) {
      setError(stripeError.message ?? 'Payment failed. Please try again.')
      setLoading(false)
      return
    }

    if (paymentIntent?.status !== 'succeeded') {
      setError('Payment was not completed. Please try again.')
      setLoading(false)
      return
    }

    // 4. Create booking in DB
    const res = await fetch('/api/book/request', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        room_id:            roomId,
        date, start, end,
        customer_id:        customerId,
        name:               guestName,
        email:              guestEmail,
        phone:              phone.trim(),
        company_name:       company.trim() || null,
        notes:              notes.trim() || null,
        stripe_payment_intent_id: paymentIntent.id,
      }),
    })

    const data = await res.json()
    if (res.ok) {
      onSuccess(guestEmail)
    } else {
      setError(data.error ?? 'Booking saved but something went wrong. Contact us at support@bizhaus.com.')
      // The reCAPTCHA token is single-use — even though booking failed for an
      // unrelated reason, Google may have already consumed it. Reset so a
      // retry gets a fresh one instead of silently failing on resubmit.
      recaptchaRef.current?.reset()
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-8">
      {showLogin && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/40 px-4"
          onClick={() => setShowLogin(false)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between mb-5">
              <h2 className="text-xl font-bold text-gray-900">Log in</h2>
              <button type="button" onClick={() => setShowLogin(false)} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
            </div>
            <div className="flex flex-col gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">Email</label>
                <input type="email" value={loginEmail} onChange={e => setLoginEmail(e.target.value)} autoComplete="email" autoFocus
                  className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">Password</label>
                <input type="password" value={loginPassword} onChange={e => setLoginPassword(e.target.value)} autoComplete="current-password"
                  onKeyDown={e => { if (e.key === 'Enter' && loginEmail.trim() && loginPassword) { e.preventDefault(); handleLogin() } }}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
                <a href="/forgot-password?context=day-pass" className="inline-block mt-1.5 text-xs text-booking-600 hover:text-booking-700 font-medium">Forgot password?</a>
              </div>
              {loginError && (
                <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-3">{loginError}</div>
              )}
              <button type="button" onClick={handleLogin} disabled={loggingIn || !loginEmail.trim() || !loginPassword}
                className="bg-booking-600 hover:bg-booking-700 disabled:bg-booking-300 disabled:cursor-not-allowed text-white text-sm font-semibold py-3 rounded-lg transition-colors">
                {loggingIn ? 'Logging in…' : 'Log in & continue'}
              </button>
              <p className="text-sm text-gray-500 text-center">
                New to BizHaus?{' '}
                <button type="button" onClick={() => setShowLogin(false)} className="font-semibold text-booking-600 hover:text-booking-700">Create an account</button>
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Your details — a white card on the warm page ground, same as the
          day pass checkout (design pass, 2026-09-17). Also keeps the inputs,
          which have no background of their own, reading as white fields. */}
      <div className="space-y-5 bg-white rounded-xl ring-1 ring-gray-200/80 p-5 sm:p-6">
        <div className="flex items-baseline justify-between">
          <h2 className="font-semibold text-gray-900 text-lg">Your details</h2>
          {accountKnown && !existingCustomer && (
            <button type="button" onClick={() => { setShowLogin(true); setLoginError(null) }} className="text-sm text-gray-500">
              Have an account? <span className="font-semibold text-booking-600 hover:text-booking-700">Log in</span>
            </button>
          )}
        </div>

        {existingCustomer && (
          <div className="flex items-center justify-between text-sm text-gray-500 bg-gray-50 border border-gray-200 rounded-lg px-4 py-3">
            <span>Booking as <span className="font-medium text-gray-700">{existingCustomer.first_name} {existingCustomer.last_name}</span> ({existingCustomer.email})</span>
            <button type="button" onClick={handleSignOut} className="text-gray-400 hover:text-gray-600 underline">Not you? Sign out</button>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          {accountKnown && !existingCustomer && (
            <>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">First name <span className="text-red-500">*</span></label>
                <input required value={firstName} onChange={e => setFirstName(e.target.value)}
                  placeholder="Jane"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">Last name <span className="text-red-500">*</span></label>
                <input required value={lastName} onChange={e => setLastName(e.target.value)}
                  placeholder="Smith"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">Email <span className="text-red-500">*</span></label>
                <input required type="email" value={email} onChange={e => setEmail(e.target.value)}
                  placeholder="jane@company.com"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
              </div>
            </>
          )}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">Phone <span className="text-red-500">*</span></label>
            <input required type="tel" value={phone} onChange={e => {
                const digits = e.target.value.replace(/\D/g, '').slice(0, 10)
                if (digits.length <= 3) setPhone(digits.length > 0 ? `(${digits}` : '')
                else if (digits.length <= 6) setPhone(`(${digits.slice(0,3)}) ${digits.slice(3)}`)
                else setPhone(`(${digits.slice(0,3)}) ${digits.slice(3,6)}-${digits.slice(6)}`)
              }}
              placeholder="(310) 555-0000"
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">Company <span className="text-gray-400 font-normal">(optional)</span></label>
            <input value={company} onChange={e => setCompany(e.target.value)}
              placeholder="Acme Inc."
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
          </div>
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1.5">Notes <span className="text-gray-400 font-normal">(optional)</span></label>
          <textarea value={notes} onChange={e => setNotes(e.target.value)}
            rows={3} placeholder="Anything we should know about your booking…"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500 resize-none" />
        </div>

        {accountKnown && !existingCustomer && (
          <div className="border-t border-gray-100 pt-5 space-y-3">
            <div>
              <h3 className="font-semibold text-gray-900">Create a password</h3>
              <p className="text-sm text-gray-500">We&apos;ll create your BizHaus account at the same time, so you can view and manage this booking later.</p>
            </div>
            <div className="max-w-sm">
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Password <span className="text-red-500">*</span></label>
              <div className="relative">
                <input required type={showPassword ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 pr-10 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
                <button type="button" onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              <p className="text-xs text-gray-400 mt-1.5">Must be at least 8 characters.</p>
            </div>
            <p className="text-xs text-gray-400 leading-relaxed">
              By continuing, I agree to the <a href="/terms" target="_blank" rel="noopener noreferrer" className="text-booking-600 hover:text-booking-700">Website Terms of Service</a> and the <a href="/privacy" target="_blank" rel="noopener noreferrer" className="text-booking-600 hover:text-booking-700">Privacy Policy</a>.
            </p>
          </div>
        )}
      </div>

      {/* Payment */}
      <div className="space-y-4">
        <h2 className="font-semibold text-gray-900 text-lg">Payment</h2>
        <div className="bg-white ring-1 ring-gray-200/80 rounded-xl p-5 space-y-4">
          {/* Ours rather than Stripe's own name field, which it shows only
              for some payment methods and cannot prefill from the account. */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">First name on card <span className="text-red-500">*</span></label>
              <input required value={shownCardFirst}
                onChange={e => { setCardNameEdited(true); setCardFirst(e.target.value); setCardLast(shownCardLast) }}
                placeholder="Jane" autoComplete="cc-given-name"
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Last name on card <span className="text-red-500">*</span></label>
              <input required value={shownCardLast}
                onChange={e => { setCardNameEdited(true); setCardLast(e.target.value); setCardFirst(shownCardFirst) }}
                placeholder="Smith" autoComplete="cc-family-name"
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-booking-500" />
            </div>
          </div>
          {/* The name is asked for above, so Stripe must not ask again.
              'never' is also what allows passing it in confirmParams. */}
          <PaymentElement options={{ fields: { billingDetails: { name: 'never' } } }} />
        </div>
      </div>

      {/* Cancellation policy. One sentence, no tick box: this is now the
          only place cancellation is mentioned before paying, so the
          availability page no longer carries a line of its own
          (Caroline, 2026-11-20). */}
      <div className="bg-white ring-1 ring-gray-200/80 rounded-xl p-4 text-sm text-gray-600">
        {/* Says to use My Bookings, because since 2026-11-20 you can, and
            this still read as though ringing us were the only way
            (Caroline, 2026-11-30). The email is kept for after the
            cutoff, when the button is gone and we are the only option. */}
        <p><span className="font-semibold text-gray-900">Cancellation policy:</span> Bookings can be cancelled up to 9 PM the night before for full credit toward a future date. To cancel, go to{' '}
          <a href="/my-bookings" className="text-booking-600 hover:underline">My Bookings</a>.</p>
      </div>

      <div className="flex justify-center">
        {accountKnown && !existingCustomer && (
          <div ref={recaptchaBox}>
            <Recaptcha ref={recaptchaRef} onChange={setRecaptchaToken} />
          </div>
        )}
      </div>

      {error && (
        <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-3">{error}</p>
      )}

      {/* Only the states the customer cannot do anything about disable this.
          An unticked or expired robot check used to disable it too, which
          made the button dead with nothing on screen saying why: the checks
          for that in handleSubmit could never run, because you could not
          click the thing that runs them (Chris, testing, 2026-11-23). */}
      <button
        type="submit"
        disabled={loading || !stripe}
        className={cn(
          'w-full py-3.5 rounded-lg text-sm font-semibold transition-colors',
          loading || !stripe
            ? 'bg-booking-300 text-white cursor-not-allowed'
            : 'bg-booking-600 hover:bg-booking-700 text-white'
        )}
      >
        {/* The amount is already on the summary beside this button, in
            full, and the deed is reserving the room rather than handing
            over a figure (Caroline, 2026-11-20). */}
        {loading ? 'Processing…' : 'Complete Reservation'}
      </button>
    </form>
  )
}

// ── Outer wrapper — loads Stripe + fetches client secret ──────────────────
export default function BookingForm(props: Props) {
  const { pricePerHour, start, end, date, roomId, locationSlug, roomName, locationName, capacity, startLabel, endLabel } = props

  const durationHours  = (slotToMinutes(end) - slotToMinutes(start)) / 60
  const estimatedTotal = durationHours * pricePerHour
  const formattedDate  = format(new Date(date + 'T12:00:00'), 'EEEE, MMMM d, yyyy')

  const [clientSecret, setClientSecret] = useState<string | null>(null)
  const [confirmed,    setConfirmed]    = useState(false)
  const [confirmedEmail, setConfirmedEmail] = useState('')
  const [existingCustomer, setExistingCustomer] = useState<ExistingCustomer | null>(null)

  useEffect(() => {
    // These four come from the URL and do not change while the page is
    // open, so nothing can race today. Guarded anyway: if they ever do
    // change, the wrong payment intent is the worst possible thing to
    // be holding (Caroline, 2026-11-20).
    let stale = false
    fetch('/api/book/create-payment-intent', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ room_id: roomId, date, start, end }),
    })
      .then(r => r.json())
      .then(d => { if (!stale) setClientSecret(d.clientSecret) })
    return () => { stale = true }
  }, [roomId, date, start, end])

  // Same shared booking_customers account system as day-pass — if this
  // visitor is already signed in (e.g. came from day-pass, or booking
  // again), skip straight past account creation.
  // Also covers staff/member logins that don't have a booking account yet.
  // Until this answers, the form does not know which it is dealing with.
  // It used to assume "new customer" and correct itself a moment later,
  // which flashed the sign-up fields and the robot check at somebody
  // already signed in and then took them away again (a tester booked at
  // Marina, came back for El Segundo, and found the box gone, 2026-11-24).
  //
  // `finally` rather than `then`: a failed request has to release the form
  // too, or a network blip leaves a new customer with no way to sign up.
  const [accountKnown, setAccountKnown] = useState(false)
  useEffect(() => {
    fetch('/api/day-pass/my-account')
      .then(res => res.json())
      .then(data => { if (data.customer) setExistingCustomer(data.customer) })
      .catch(() => {})
      .finally(() => setAccountKnown(true))
  }, [])

  // ── Confirmation ────────────────────────────────────────────────────────
  if (confirmed) {
    return (
      <div className="max-w-lg mx-auto text-center space-y-6 py-12">
        <div className="w-14 h-14 rounded-full bg-green-50 flex items-center justify-center mx-auto">
          <CheckCircle size={32} className="text-green-600" />
        </div>
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Booking confirmed!</h1>
          <p className="text-gray-500 mt-2">A confirmation has been sent to {confirmedEmail}.</p>
        </div>
        <div className="bg-white ring-1 ring-gray-200/80 rounded-xl p-5 text-left space-y-3">
          <div className="flex justify-between text-sm">
            <span className="text-gray-500">Room</span>
            <span className="font-medium text-gray-900">{roomName} · {locationName}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span className="text-gray-500">Date</span>
            <span className="font-medium text-gray-900">{formattedDate}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span className="text-gray-500">Time</span>
            <span className="font-medium text-gray-900">{startLabel} – {endLabel}</span>
          </div>
          <div className="flex justify-between text-sm pt-2 border-t border-gray-100">
            <span className="text-gray-500">Total paid</span>
            <span className="font-semibold text-gray-900">{money(estimatedTotal)}</span>
          </div>
        </div>
        <Link href="/meetingrooms" className="inline-flex items-center gap-1.5 text-sm text-booking-600 hover:text-booking-700 font-medium">
          ← Back to all locations
        </Link>
      </div>
    )
  }

  return (
    <div className="max-w-2xl mx-auto space-y-8">
      <Link href={`/meetingrooms/${locationSlug}`}
        className="inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-700 transition-colors">
        <ArrowLeft size={15} /> Back to availability
      </Link>

      <h1 className="text-2xl font-bold text-gray-900 tracking-tight">Checkout</h1>

      {/* Booking summary */}
      <div className="bg-white ring-1 ring-gray-200/80 rounded-xl p-5 space-y-3">
        <h2 className="font-semibold text-gray-900">Booking summary</h2>
        {/* Each item as wide as it needs, with one gap between them.
            Three equal columns made the spacing look wrong, because the
            contents are nowhere near equal: "El Segundo" left a hole
            while the date ran out of room and broke across three lines
            (Caroline, 2026-11-30). */}
        <div className="flex flex-col sm:flex-row sm:flex-wrap gap-y-3 sm:gap-x-10 text-sm">
          <div className="flex items-start gap-2 text-gray-600">
            <MapPin size={15} className="mt-0.5 shrink-0 text-booking-600" />
            <div>
              <p className="font-medium text-gray-900">{roomName}</p>
              <p>{locationName}</p>
            </div>
          </div>
          <div className="flex items-start gap-2 text-gray-600">
            <Clock size={15} className="mt-0.5 shrink-0 text-booking-600" />
            <div>
              <p className="font-medium text-gray-900 whitespace-nowrap">{startLabel} – {endLabel}</p>
              {/* The longest thing here, and breaking it put "2026" on a
                  line of its own. */}
              <p className="whitespace-nowrap">{formattedDate}</p>
            </div>
          </div>
          <div className="flex items-start gap-2 text-gray-600">
            <Users size={15} className="mt-0.5 shrink-0 text-booking-600" />
            <div>
              <p className="font-medium text-gray-900">Up to {capacity} people</p>
              <p>${pricePerHour}/hr · {durationHours}h</p>
            </div>
          </div>
        </div>
        <div className="flex justify-between items-center pt-3 border-t border-gray-100">
          <span className="text-sm text-gray-500">Total</span>
          <span className="text-lg font-bold text-gray-900">{money(estimatedTotal)}</span>
        </div>
      </div>

      {!clientSecret ? (
        <div className="text-center py-12 text-sm text-gray-400">Loading payment form…</div>
      ) : (
        <Elements stripe={stripePromiseFor(props.locationId)} options={{ clientSecret, appearance: { theme: 'stripe' } }}>
          <CheckoutForm
            {...props}
            estimatedTotal={estimatedTotal}
            formattedDate={formattedDate}
            existingCustomer={existingCustomer}
            accountKnown={accountKnown}
            setExistingCustomer={setExistingCustomer}
            onSuccess={(email) => { setConfirmed(true); setConfirmedEmail(email) }}
          />
        </Elements>
      )}
    </div>
  )
}

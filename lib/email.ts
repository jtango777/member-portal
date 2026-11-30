import { Resend } from 'resend'
import { getEmailCopy, getDoorCodes } from '@/lib/settings'
import { fillTags, paragraphs, bulletLines, emphasise, DEFAULT_COPY } from '@/lib/emailCopy'
import { ROOM_CANCEL_CUTOFF_LABEL } from '@/lib/roomCancel'
import { DAY_PASS_LOCATIONS_BY_NAME, DayPassLocation } from './locations'
import { buildIcs, googleCalendarUrl, type CalendarEvent } from './calendar'
import { buildDayPassIcs, dayPassGoogleCalendarUrl, dayPassDayBounds } from './dayPassCalendar'

const resend = new Resend(process.env.RESEND_API_KEY)

/**
 * An .ics as a Resend attachment. Lives here rather than in lib/calendar
 * because Buffer is Node-only and that file is also bundled for the
 * browser by the day pass page (2026-11-21).
 */
function icsAttachment(filename: string, ics: string) {
  return { filename, content: Buffer.from(ics, 'utf8').toString('base64') }
}

/**
 * The "add to your calendar" block: a little date tile beside the links.
 *
 * It was one long sentence and read as an afterthought (Caroline,
 * 2026-11-21). The tile does double duty, showing the date it would add.
 *
 * Built out of nested tables with explicit fonts and background colours,
 * which is the only layout email clients agree on. Outlook ignores
 * border-radius, so it squares the corners off there and is otherwise
 * identical. Nothing here is an image: an icon file would be blocked by
 * every client that blocks remote images by default.
 */
function calendarBlockHtml(googleUrl: string | null, start: Date, dayCount = 1): string {
  // Explicitly Pacific. Vercel runs UTC, and a late booking would otherwise
  // show tomorrow's date on the tile.
  const pacific = (opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', ...opts }).format(start)
  const month = pacific({ month: 'short' }).toUpperCase()
  const day = pacific({ day: 'numeric' })

  const second = dayCount > 1
    ? `All ${dayCount} days are in the attached invite.`
    : googleUrl
      ? `<a href="${googleUrl}" style="color:#4f9645;text-decoration:none;font-weight:600;">Google Calendar</a>`
        + `, or open the attached invite.`
      : 'Open the attached invite.'

  return `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 26px;border-collapse:collapse;">
      <tr>
        <td style="vertical-align:middle;padding:0 13px 0 0;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:46px;border-collapse:separate;border:1px solid #e3e6e3;border-radius:8px;overflow:hidden;background:#ffffff;">
            <tr><td align="center" style="background:#4f9645;color:#ffffff;font-family:${FONT};font-size:9.5px;font-weight:bold;letter-spacing:0.09em;padding:3px 0;line-height:1.3;">${month}</td></tr>
            <tr><td align="center" style="color:#232823;font-family:${FONT};font-size:19px;font-weight:bold;padding:3px 0 5px;line-height:1.2;">${day}</td></tr>
          </table>
        </td>
        <td style="vertical-align:middle;">
          <div style="font-family:${FONT};font-size:14px;font-weight:600;color:#334155;padding-bottom:3px;">Add to your calendar</div>
          <div style="font-family:${FONT};font-size:13px;color:#64748b;line-height:1.5;">${second}</div>
        </td>
      </tr>
    </table>`
}
const FROM = process.env.RESEND_FROM_EMAIL ?? 'BizHaus <noreply@bizhaus.com>'
const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'
// Customer-facing links (day pass, /book, My Bookings) live on the booking
// site; staff links stay on the portal. Falls back to APP_URL where there's
// only one host, i.e. staging and local (2026-09-17).
const BOOKINGS_URL = process.env.NEXT_PUBLIC_BOOKINGS_URL ?? APP_URL
const STAFF_EMAIL = process.env.STAFF_NOTIFICATION_EMAIL ?? 'hello@bizhaus.com'

const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`

function emailWrapper(content: string) {
  return `
    <div style="font-family:${FONT};background:#f1f5f9;padding:40px 16px;">
      <div style="max-width:520px;margin:0 auto;">
        <!-- Header -->
        <div style="background:#0f172a;border-radius:10px 10px 0 0;padding:24px 32px;">
          <span style="color:white;font-size:20px;font-weight:700;letter-spacing:-0.3px;">BizHaus</span>
          <span style="color:#94a3b8;font-size:13px;margin-left:10px;">Member Portal</span>
        </div>
        <!-- Body -->
        <div style="background:#ffffff;padding:32px;border-radius:0 0 10px 10px;border:1px solid #e2e8f0;border-top:none;">
          ${content}
        </div>
        <!-- Footer -->
        <p style="text-align:center;color:#94a3b8;font-size:12px;margin-top:20px;">
          BizHaus · Member Portal
        </p>
      </div>
    </div>
  `
}

// Day pass / external booking emails use the site's real green branding
// (#6ec664, pulled from bizhaus.com's own CSS) instead of the member
// portal's dark/blue look — these go to non-members, who never see the
// member portal at all, so the blue "Member Portal" wrapper read as the
// wrong product.
const BOOKING_GREEN = '#6ec664'
// Hosted, not inline base64 — Gmail (and most major email clients) silently
// refuse to render base64 data: URI images in HTML email for security
// reasons. This was inline before 2026-08-31, which meant the logo never
// actually rendered in any real inbox (Caroline caught it via a real staff
// notification email in her own Gmail). File already exists at
// public/brand/bizhaus-logo.png and is served at this exact path.
const LOGO_URL = `${process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'}/brand/bizhaus-logo.png`


// Location details used by the day-pass letter templates below. These used
// to be a second hand-kept copy of app/day-pass/page.tsx's list; both now
// read lib/locations.ts (2026-09-30). The letters print `shortAddress`,
// which is the same text this copy held, so they read exactly as before.

// Letter-style wrapper for the day-pass confirmation email — plainer and
// more personal than the receipt-style bookingEmailWrapper above, per
// Caroline's redesign request (Aug 2026): less "automated," more like a
// real email from the team.
function letterEmailWrapper(content: string) {
  return `
    <div style="font-family:Georgia,'Times New Roman',serif;background:#f1f5f9;padding:40px 16px;">
      <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;">
        <div style="padding:28px 40px 20px;border-bottom:1px solid #eef0ee;">
          <img src="${LOGO_URL}" alt="BizHaus" style="height:22px;width:auto;" />
        </div>
        <div style="padding:36px 40px 40px;">
          ${content}
        </div>
        <div style="background:#fafafa;border-top:1px solid #eef0ee;padding:20px 40px;font-family:${FONT};">
          <p style="margin:0;font-size:12.5px;color:#94a3a0;">© ${new Date().getFullYear()} BizHaus &middot; <a href="mailto:bookings@bizhaus.com" style="color:#3f7a37;">bookings@bizhaus.com</a></p>
        </div>
      </div>
    </div>
  `
}

function bookingEmailWrapper(content: string, badge: string) {
  return `
    <div style="font-family:${FONT};background:#f1f5f9;padding:40px 16px;">
      <div style="max-width:520px;margin:0 auto;">
        <!-- Header -->
        <div style="background:#ffffff;border-radius:10px 10px 0 0;padding:24px 32px;border:1px solid #e2e8f0;border-bottom:none;">
          <img src="${LOGO_URL}" alt="BizHaus" style="height:20px;width:auto;vertical-align:middle;" />
          <span style="background:${BOOKING_GREEN};color:white;font-size:12px;font-weight:700;padding:4px 10px;border-radius:5px;margin-left:10px;">${badge}</span>
        </div>
        <!-- Body -->
        <div style="background:#ffffff;padding:32px;border-radius:0 0 10px 10px;border:1px solid #e2e8f0;border-top:none;">
          ${content}
        </div>
        <!-- Footer -->
        <p style="text-align:center;color:#94a3b8;font-size:12px;margin-top:20px;">
          © ${new Date().getFullYear()} BizHaus ·
          <a href="mailto:bookings@bizhaus.com" style="color:#94a3b8;">bookings@bizhaus.com</a>
        </p>
      </div>
    </div>
  `
}

const INVITE_SUBJECT = "You're invited to the BizHaus Member Portal"

function inviteEmailHtml(token: string) {
  const link = `${APP_URL}/setup-account?token=${token}`
  return emailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 8px;font-size:22px;font-weight:700;">You're invited!</h2>
      <p style="color:#475569;line-height:1.6;margin:0 0 24px;">You've been given access to the BizHaus Member Portal — book rooms, connect with the community, and more. Click below to set up your account.</p>
      <a href="${link}" style="display:inline-block;background:#2563eb;color:white;padding:13px 28px;border-radius:7px;text-decoration:none;font-weight:600;font-size:15px;margin-bottom:24px;">Set Up My Account →</a>
      <p style="color:#94a3b8;font-size:13px;margin:0;border-top:1px solid #f1f5f9;padding-top:20px;">This link expires in 7 days. If you weren't expecting this, you can safely ignore it.</p>
    `)
}

// Throws on failure. It used to only console.error and return normally,
// so every caller's try/catch treated a rejected send as a success — the
// single-invite routes reported "email sent" when it wasn't, and Invite
// All counted failures as sent. Caught 2026-09-14.
export async function sendInviteEmail(to: string, token: string) {
  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: INVITE_SUBJECT,
    html: inviteEmailHtml(token),
  })
  if (error) {
    console.error('[email] Resend error sending invite email:', error)
    throw new Error(error.message)
  }
}

// Up to 100 invites in one Resend API call. Resend's batch endpoint is
// all-or-nothing, so this either sends every email in the list or none of
// them — which lets the caller safely roll back invite tokens on failure
// instead of leaving people marked "Invited" with no email.
export async function sendInviteEmailsBatch(invites: { to: string; token: string }[]): Promise<{ ok: true } | { ok: false; error: string }> {
  if (invites.length === 0) return { ok: true }
  if (invites.length > 100) return { ok: false, error: 'Batch too large (max 100)' }
  const { error } = await resend.batch.send(invites.map(i => ({
    from: FROM,
    to: i.to,
    subject: INVITE_SUBJECT,
    html: inviteEmailHtml(i.token),
  })))
  if (error) {
    console.error('[email] Resend batch error sending invites:', error)
    return { ok: false, error: error.message }
  }
  return { ok: true }
}

export async function sendConfirmationEmail(
  to: string,
  details: { title: string; room: string; location: string; date: string; time: string; booker: string }
) {
  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: `Reservation confirmed: ${details.title}`,
    html: emailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 20px;font-size:22px;font-weight:700;">Reservation Confirmed ✓</h2>
      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr><td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">Meeting</td><td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.title}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Room</td><td style="padding:10px 14px;color:#1e293b;">${details.room} — ${details.location}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Date</td><td style="padding:10px 14px;color:#1e293b;">${details.date}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Time</td><td style="padding:10px 14px;color:#1e293b;">${details.time}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Booked by</td><td style="padding:10px 14px;color:#1e293b;">${details.booker}</td></tr>
      </table>
      ${marinaRoomAccessBlock(details.location, (await getDoorCodes())[details.location] ?? '', await getEmailCopy())}
      <p style="color:#94a3b8;font-size:13px;margin:0;border-top:1px solid #f1f5f9;padding-top:20px;">Need to cancel? Log in to BizHaus and cancel from the calendar — at least 12 hours before your reservation.</p>
    `),
  })
  if (error) console.error('[email] Resend error sending confirmation email:', error)
}

/**
 * How to let yourself in at Marina del Rey, for a room booking.
 *
 * Marina is a satellite space with nobody at the desk in the morning,
 * which is why a day pass there already gets its own confirmation with
 * the door code on it. A conference room booking had no access
 * information at all, at any location: someone could pay for the Marina
 * room and be told the time and the price and nothing about the door
 * (Caroline, 2026-11-20).
 *
 * Returns an empty string for every other location, so the caller can
 * drop it in unconditionally.
 */
export function marinaRoomAccessBlock(
  locationName: string,
  doorCode: string,
  copy: Record<string, string> = DEFAULT_COPY,
): string {
  const loc = DAY_PASS_LOCATIONS_BY_NAME[locationName]
  if (!loc?.isMarina) return ''
  const tags = { doorCode: doorCode || loc.doorCode || '', address: loc.address }
  const line = (key: string) => emphasise(fillTags(copy[`marina_room_access.${key}`], tags))
  return `
      <div style="border-top:1px solid #e2e8f0;margin:0 0 24px;padding-top:20px;">
        <h3 style="color:#0f172a;margin:0 0 8px;font-size:15px;font-weight:700;">${line('heading')}</h3>
        ${paragraphs(line('intro')).map(para =>
          `<p style="color:#475569;font-size:14px;line-height:1.65;margin:0 0 14px;">${para}</p>`).join('')}
        <table style="border-collapse:collapse;width:100%;">
          ${bulletLines(line('details')).map(b => `
            <tr>
              <td style="padding:0 0 12px;font-size:14px;color:#334155;line-height:1.6;vertical-align:top;">
                ${b.label ? `<span style="color:#3f7a37;font-weight:700;">${b.label}:</span> ` : ''}${b.text}
              </td>
            </tr>`).join('')}
        </table>
      </div>
`
}

/** The room receipt's body, exported so the admin preview renders the real email. */
export function roomReceiptHtml(
  details: {
    confirmationNumber: string; room: string; location: string; date: string; time: string
    guestName: string; amountPaid: string; paymentDate: string
  },
  cardLine: string,
  copy: Record<string, string> = DEFAULT_COPY,
  accessBlock = '',
  calendarBlock = '',
): string {
  return bookingEmailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 4px;font-size:22px;font-weight:700;">Booking Confirmed ✓</h2>
      <p style="color:#64748b;font-size:13px;margin:0 0 16px;">Confirmation #${details.confirmationNumber}</p>
      <p style="color:#334155;font-size:14.5px;line-height:1.6;margin:0 0 24px;">${emphasise(fillTags(copy['room_receipt.intro'], {
        firstName: details.guestName.trim().split(/\s+/)[0] || details.guestName,
        room: details.room,
        location: details.location,
      }))}</p>

      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr>
          <td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">Guest</td>
          <td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.guestName}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Room</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.room} — ${details.location}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Date</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.date}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Time</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.time}</td>
        </tr>
      </table>
${calendarBlock}
      <h3 style="color:#0f172a;margin:0 0 12px;font-size:15px;font-weight:700;">Payment Receipt</h3>
      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr>
          <td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">Amount</td>
          <td style="padding:10px 14px;font-weight:700;color:#0f172a;">${details.amountPaid}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Paid with</td>
          <td style="padding:10px 14px;color:#1e293b;">${cardLine}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Date</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.paymentDate}</td>
        </tr>
      </table>

      ${accessBlock}

      <a href="${BOOKINGS_URL}/my-bookings" style="display:inline-block;background:#6ec664;color:white;padding:13px 28px;border-radius:7px;text-decoration:none;font-weight:600;font-size:15px;margin-bottom:24px;">View My Reservations →</a>

      <p style="color:#94a3b8;font-size:13px;margin:0;border-top:1px solid #f1f5f9;padding-top:20px;">
        <strong style="color:#64748b;">Cancellation policy:</strong> Bookings can be cancelled up to 9 PM the night before for full credit toward a future date.
        <a href="${BOOKINGS_URL}/my-bookings" style="color:#4f9645;text-decoration:none;font-weight:600;">Click here to cancel</a>.
        After that, contact us at
        <a href="mailto:bookings@bizhaus.com" style="color:#4f9645;text-decoration:none;">bookings@bizhaus.com</a>.
      </p>
    `, 'Meeting Rooms')
}

export async function sendExternalBookingReceipt(
  to: string,
  details: {
    confirmationNumber: string
    room: string
    location: string
    date: string
    time: string
    guestName: string
    amountPaid: string
    cardLast4: string | null
    cardBrand: string | null
    paymentDate: string
    /**
     * The real start and end, as UTC instants. Separate from the `date` and
     * `time` strings above, which are already formatted for reading and
     * cannot be turned back into a timestamp (Joe's list, 2026-11-21).
     */
    startTime?: Date
    endTime?: Date
  }
) {
  const cardLine = details.cardLast4
    ? `${(details.cardBrand ?? 'Card').charAt(0).toUpperCase() + (details.cardBrand ?? 'card').slice(1)} ending in ${details.cardLast4}`
    : 'Card on file'

  // No times, no calendar entry. The booking still confirms: an older
  // caller that does not pass them should not lose its receipt.
  const event: CalendarEvent | null = details.startTime && details.endTime
    ? {
        uid: `room-${details.confirmationNumber}@bizhaus.com`,
        // "Small conference room at BizHaus El Segundo". The room names on
        // their own ("Small", "Medium +") say nothing once the event is
        // sitting in somebody's calendar a fortnight later
        // (Caroline, 2026-11-24).
        title: `${details.room} conference room at BizHaus ${details.location}`,
        start: details.startTime,
        end: details.endTime,
        location: DAY_PASS_LOCATIONS_BY_NAME[details.location]?.address ?? details.location,
        details: `Confirmation #${details.confirmationNumber}`,
      }
    : null

  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: fillTags((await getEmailCopy())['room_receipt.subject'], { room: details.room, date: details.date }),
    html: roomReceiptHtml(details, cardLine, await getEmailCopy(),
      // The code comes from the locations table, so staff change it in
      // one place for both day passes and rooms.
      marinaRoomAccessBlock(details.location, (await getDoorCodes())[details.location] ?? '', await getEmailCopy()),
      event ? calendarBlockHtml(googleCalendarUrl(event), event.start) : ''),
    ...(event && {
      attachments: [icsAttachment(
        `bizhaus-${details.confirmationNumber}.ics`,
        buildIcs([event], '-//BizHaus//Meeting Rooms//EN'),
      )],
    }),
  })
  if (error) console.error('[email] Resend error sending external booking receipt:', error)
}

/** The letter-style shell, exported so the admin preview shows the real email. */
export function wrapLetterEmail(inner: string): string {
  return letterEmailWrapper(inner)
}

export async function sendDayPassConfirmation(
  to: string,
  details: {
    confirmationNumber: string
    location: string
    date: string
    guestName: string
    amountPaid: string
    cardLast4: string | null
    cardBrand: string | null
    paymentDate: string
    /**
     * The booked days as plain ISO dates, in order. The `date` field above
     * is already a sentence ("3 days: Wed, Nov 25, ...") and cannot be read
     * back as dates (Joe's list, 2026-11-21).
     */
    dates?: string[]
  }
) {
  const firstName = details.guestName.trim().split(/\s+/)[0] || details.guestName
  const loc = DAY_PASS_LOCATIONS_BY_NAME[details.location]
  const copy = await getEmailCopy()
  const tags = { firstName, location: details.location, date: details.date }
  // The code comes from the database, so staff can change it themselves.
  const doorCode = (await getDoorCodes())[details.location] ?? loc?.doorCode ?? ''

  // The same two options My Bookings has offered since September. Google's
  // template URL carries one event only, so several days get the .ics
  // alone, which holds every day in one file.
  //
  // Handed into the letter rather than appended to it: this is a letter,
  // and appending put "Add to your calendar" below "See you soon, The
  // BizHaus Team" (2026-11-21).
  const dates = details.dates ?? []
  const calEvent = dates.length && loc
    ? { locationName: loc.name, address: loc.address, confirmationNumber: details.confirmationNumber }
    : null
  const calendarBlock = calEvent
    ? calendarBlockHtml(
        dates.length === 1 ? dayPassGoogleCalendarUrl({ ...calEvent, date: dates[0] }) : null,
        // The tile shows the first day; several days say so in the text.
        dayPassDayBounds(dates[0]).start,
        dates.length,
      )
    : ''

  const html = loc?.isMarina
    ? marinaConfirmationEmail(firstName, details, loc, copy, doorCode, calendarBlock)
    : standardConfirmationEmail(firstName, details, loc, copy, tags, calendarBlock)

  const { data, error } = await resend.emails.send({
    from: FROM,
    to,
    subject: fillTags(copy['day_pass_confirmation.subject'], tags),
    html: letterEmailWrapper(html),
    ...(calEvent && {
      attachments: [icsAttachment(
        `bizhaus-day-pass-${details.confirmationNumber}.ics`,
        buildDayPassIcs({ ...calEvent, dates }),
      )],
    }),
  })
  if (error) {
    console.error('[email] Resend error sending day pass confirmation:', error)
  }
  return { data, error }
}

export function standardConfirmationEmail(
  firstName: string,
  details: { confirmationNumber: string; location: string; date: string; amountPaid: string },
  loc: DayPassLocation | undefined,
  copy: Record<string, string>,
  tags: Record<string, string>,
  calendarBlock = '',
) {
  return `
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 22px;">Hi ${firstName},</p>
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 18px;">
      ${paragraphs(emphasise(fillTags(copy['day_pass_confirmation.body'], tags)))
        .join(`</p><p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 28px;">`)}

    <table style="border-collapse:collapse;width:100%;margin-bottom:28px;font-family:${FONT};">
      <tr>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#8b948d;font-size:13px;width:120px;">Location</td>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#232823;font-size:13.5px;">${loc ? `${details.location}, ${loc.shortAddress}` : details.location}</td>
      </tr>
      <tr>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#8b948d;font-size:13px;">Date</td>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#232823;font-size:13.5px;">${details.date}</td>
      </tr>
      <tr>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#8b948d;font-size:13px;">Time</td>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#232823;font-size:13.5px;">9:00am &ndash; 5:00pm</td>
      </tr>
      <tr>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;border-bottom:1px solid #eef0ee;color:#8b948d;font-size:13px;">Total paid</td>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;border-bottom:1px solid #eef0ee;color:#232823;font-size:13.5px;font-weight:bold;">${details.amountPaid}</td>
      </tr>
    </table>

${calendarBlock}
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 6px;">
      Reply to this email if you have any questions${loc ? `, or give us a call at ${loc.phone}` : ''}.
    </p>
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:24px 0 0;">
      See you soon,<br/>The BizHaus Team
    </p>
    <p style="font-family:${FONT};font-size:12px;color:#b7bdb6;line-height:1.6;margin:20px 0 0;">
      Reference #${details.confirmationNumber} if you need to reach us about this booking.
    </p>
  `
}

export function marinaConfirmationEmail(
  firstName: string,
  details: { confirmationNumber: string; date: string },
  loc: DayPassLocation,
  copy: Record<string, string> = DEFAULT_COPY,
  doorCode?: string,
  calendarBlock = '',
) {
  // The code comes from the locations table when one is passed in; the value
  // in lib/locations is only the fallback for a preview or a failed read.
  const tags = { doorCode: doorCode || loc.doorCode || '', address: loc.address }
  const line = (key: string) => emphasise(fillTags(copy[`marina_confirmation.${key}`], tags))
  const photo = (name: string) => `${BOOKINGS_URL}/day-pass/${name}`
  const bullet = (label: string, text: string) => `
    <tr>
      <td style="padding:0 0 16px;font-family:${FONT};font-size:14.5px;color:#3a3f3a;line-height:1.65;vertical-align:top;">
        ${label ? `<span style="color:#3f7a37;font-weight:700;">${label}:</span> ` : ''}${text}
      </td>
    </tr>
  `

  return `
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 22px;">Hi ${firstName},</p>
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 6px;">
      ${paragraphs(line('intro')).map((para, i) => i === 0
        ? para
        : `</p><p style="font-family:${FONT};font-size:14px;color:#6b746c;line-height:1.6;margin:0 0 26px;">${para}`).join('')}

    <table style="border-collapse:collapse;width:100%;margin-bottom:8px;">
      ${bulletLines(line('details')).map(b => bullet(b.label, b.text)).join('')}
    </table>

    <p style="font-family:${FONT};font-size:14.5px;color:#3a3f3a;line-height:1.65;margin:6px 0 10px;">
      <span style="color:#3f7a37;font-weight:700;">Open desk areas:</span> ${line('desks')}
    </p>
    <table style="width:100%;border-collapse:collapse;margin-bottom:26px;">
      <tr>
        <td style="padding:0 4px 0 0;width:33.33%;"><img src="${photo('marina-desk-1.jpg')}" style="width:100%;height:auto;border-radius:8px;display:block;" alt="Open desk area" /></td>
        <td style="padding:0 4px;width:33.33%;"><img src="${photo('marina-desk-2.jpg')}" style="width:100%;height:auto;border-radius:8px;display:block;" alt="Open desk area" /></td>
        <td style="padding:0 0 0 4px;width:33.33%;"><img src="${photo('marina-desk-3.jpg')}" style="width:100%;height:auto;border-radius:8px;display:block;" alt="Open desk area" /></td>
      </tr>
    </table>

    <table style="border-collapse:collapse;width:100%;margin-bottom:28px;font-family:${FONT};background:#fafbfa;border-radius:8px;">
      <tr><td style="padding:12px 16px;color:#8b948d;font-size:12.5px;">Date</td><td style="padding:12px 16px;color:#232823;font-size:13px;text-align:right;">${details.date}</td></tr>
    </table>

${calendarBlock}
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 6px;">
      Reply to this email if you have any questions, or give us a call.
    </p>
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:24px 0 0;">
      See you soon,<br/>The BizHaus Team
    </p>
    <p style="font-family:${FONT};font-size:12px;color:#b7bdb6;line-height:1.6;margin:20px 0 0;">
      Reference #${details.confirmationNumber} if you need to reach us about this booking.
    </p>
  `
}

export async function sendExternalBookingStaffNotification(
  details: { confirmationNumber: string; guestName: string; guestEmail: string; room: string; location: string; date: string; time: string; amountPaid: string }
) {
  const { error } = await resend.emails.send({
    from: FROM,
    to: STAFF_EMAIL,
    subject: `New room booking: ${details.guestName} — ${details.room}, ${details.location}`,
    html: bookingEmailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 4px;font-size:22px;font-weight:700;">New Room Booking</h2>
      <p style="color:#64748b;font-size:13px;margin:0 0 24px;">Confirmation #${details.confirmationNumber}</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr>
          <td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">Guest</td>
          <td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.guestName} (${details.guestEmail})</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Room</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.room} — ${details.location}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Date</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.date}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Time</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.time}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Amount paid</td>
          <td style="padding:10px 14px;font-weight:700;color:#0f172a;">${details.amountPaid}</td>
        </tr>
      </table>
      <a href="${APP_URL}/dashboard/admin/reservations" style="display:inline-block;background:#6ec664;color:white;padding:13px 28px;border-radius:7px;text-decoration:none;font-weight:600;font-size:15px;">View Bookings →</a>
    `, 'Meeting Rooms'),
  })
  if (error) console.error('[email] Resend error sending external booking staff notification:', error)
}

export async function sendDayPassStaffNotification(
  details: { confirmationNumber: string; guestName: string; guestEmail: string; location: string; date: string; amountPaid: string }
) {
  const { error } = await resend.emails.send({
    from: FROM,
    to: STAFF_EMAIL,
    subject: `New day pass: ${details.guestName} — ${details.location}`,
    html: bookingEmailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 4px;font-size:22px;font-weight:700;">New Day Pass Booked</h2>
      <p style="color:#64748b;font-size:13px;margin:0 0 24px;">Confirmation #${details.confirmationNumber}</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr>
          <td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">Guest</td>
          <td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.guestName} (${details.guestEmail})</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Location</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.location}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Date</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.date}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Amount paid</td>
          <td style="padding:10px 14px;font-weight:700;color:#0f172a;">${details.amountPaid}</td>
        </tr>
      </table>
      <a href="${APP_URL}/dashboard/admin/day-passes" style="display:inline-block;background:#6ec664;color:white;padding:13px 28px;border-radius:7px;text-decoration:none;font-weight:600;font-size:15px;">View Day Passes →</a>
    `, 'Day Pass'),
  })
  if (error) console.error('[email] Resend error sending day pass staff notification:', error)
}

export async function sendDayPassCancellationStaffNotification(
  details: { confirmationNumber: string; guestName: string; guestEmail: string; location: string; date: string; refundAmount: string }
) {
  const { error } = await resend.emails.send({
    from: FROM,
    to: STAFF_EMAIL,
    subject: `Day pass cancelled: ${details.guestName} — ${details.location}`,
    html: bookingEmailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 4px;font-size:22px;font-weight:700;">Day Pass Cancelled</h2>
      <p style="color:#64748b;font-size:13px;margin:0 0 24px;">Confirmation #${details.confirmationNumber}</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr>
          <td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">Guest</td>
          <td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.guestName} (${details.guestEmail})</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Location</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.location}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Date</td>
          <td style="padding:10px 14px;color:#1e293b;">${details.date}</td>
        </tr>
        <tr style="border-top:1px solid #e2e8f0;">
          <td style="padding:10px 14px;color:#64748b;font-size:13px;">Refunded</td>
          <td style="padding:10px 14px;font-weight:700;color:#0f172a;">${details.refundAmount}</td>
        </tr>
      </table>
      <a href="${APP_URL}/dashboard/admin/day-passes" style="display:inline-block;background:#6ec664;color:white;padding:13px 28px;border-radius:7px;text-decoration:none;font-weight:600;font-size:15px;">View Day Passes →</a>
    `, 'Day Pass'),
  })
  if (error) console.error('[email] Resend error sending day pass cancellation staff notification:', error)
}

// Customer-facing counterpart to the staff alert above — same letter style
// as the day pass confirmation. Added 2026-09-15 after the first real test
// cancel showed the customer got no email at all, only staff did.
export function dayPassCancellationEmailHtml(details: { guestName: string; location: string; dates: string[]; remainingDates?: string[]; refundAmount: string; confirmationNumber: string; credited?: boolean }, copy: Record<string, string> = DEFAULT_COPY) {
  const firstName = details.guestName.trim().split(/\s+/)[0] || details.guestName
  const loc = DAY_PASS_LOCATIONS_BY_NAME[details.location]
  const dateLabel = details.dates.join('<br/>')
  // `credited` is the staff override path: the booking is cancelled but the
  // money stays with us as credit toward a future visit, so every line that
  // would promise a card refund has to say something else.
  const credited = details.credited === true
  const partial = (details.remainingDates?.length ?? 0) > 0
  const opening = credited
    ? (partial
      ? `We've cancelled ${details.dates.length > 1 ? 'those days' : 'that day'} at our <strong>${details.location}</strong> location and are holding <strong>${details.refundAmount}</strong> as credit toward a future day pass. The rest of your booking is unchanged.`
      : `Your day pass at our <strong>${details.location}</strong> location has been cancelled, and we're holding <strong>${details.refundAmount}</strong> as credit toward a future day pass.`)
    : (partial
      ? `We've cancelled ${details.dates.length > 1 ? 'those days' : 'that day'} at our <strong>${details.location}</strong> location and refunded <strong>${details.refundAmount}</strong> to your original payment method. The rest of your booking is unchanged.`
      : `Your day pass at our <strong>${details.location}</strong> location has been cancelled, and we've refunded <strong>${details.refundAmount}</strong> to your original payment method.`)
  return letterEmailWrapper(`
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 22px;">Hi ${firstName},</p>
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 28px;">
      ${opening}
    </p>

    <table style="border-collapse:collapse;width:100%;margin-bottom:28px;font-family:${FONT};">
      <tr>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#8b948d;font-size:13px;width:120px;vertical-align:top;">Cancelled</td>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#232823;font-size:13.5px;">${dateLabel}</td>
      </tr>
      ${(details.remainingDates?.length ?? 0) > 0 ? `
      <tr>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#8b948d;font-size:13px;vertical-align:top;">Still booked</td>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#232823;font-size:13.5px;">${details.remainingDates!.join('<br/>')}</td>
      </tr>` : ''}
      <tr>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#8b948d;font-size:13px;">Location</td>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;color:#232823;font-size:13.5px;">${loc ? `${details.location}, ${loc.shortAddress}` : details.location}</td>
      </tr>
      <tr>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;border-bottom:1px solid #eef0ee;color:#8b948d;font-size:13px;">${credited ? 'Credit' : 'Refunded'}</td>
        <td style="padding:9px 0;border-top:1px solid #eef0ee;border-bottom:1px solid #eef0ee;color:#232823;font-size:13.5px;font-weight:bold;">${details.refundAmount}</td>
      </tr>
    </table>

    ${(() => {
      // No paragraph at all when the note is blank, rather than an empty
      // one leaving a gap (Caroline, 2026-11-20).
      const note = credited
        ? copy['day_pass_cancellation.credited_note']
        : copy['day_pass_cancellation.refunded_note']
      return note?.trim()
        ? `<p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 18px;">${emphasise(note)}</p>`
        : ''
    })()}
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 6px;">
      ${credited
        ? emphasise(copy['day_pass_cancellation.signoff']).replace(/you can book another day pass\.?$/i, "we'll see you another day.")
        : emphasise(copy['day_pass_cancellation.signoff']).replace(/book another day pass/i, `<a href="${BOOKINGS_URL}/day-pass" style="color:#3f7a37;">book another day pass</a>`)}
    </p>
    <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:24px 0 0;">
      Hope to see you soon,<br/>The BizHaus Team
    </p>
    <p style="font-family:${FONT};font-size:12px;color:#b7bdb6;line-height:1.6;margin:20px 0 0;">
      Reference #${details.confirmationNumber}
    </p>
  `)
}

export async function sendDayPassCancellationEmail(
  to: string,
  details: { guestName: string; location: string; dates: string[]; remainingDates?: string[]; refundAmount: string; confirmationNumber: string; credited?: boolean }
) {
  const partial = (details.remainingDates?.length ?? 0) > 0
  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: partial
      ? `${details.dates.length} day${details.dates.length > 1 ? 's' : ''} cancelled from your BizHaus Day Pass — ${details.location}`
      : `Your BizHaus Day Pass has been cancelled — ${details.location}`,
    html: dayPassCancellationEmailHtml(details, await getEmailCopy()),
  })
  if (error) console.error('[email] Resend error sending day pass cancellation email:', error)
}

// For a conference room booking cancelled by staff (Caroline, 2026-09-28).
// Rooms are sold non-refundable, so this only ever goes out when we've
// chosen to make an exception — either the money goes back, or we hold it
// for whatever date they rebook.
/** The room cancellation body, exported so the admin preview renders it. */
export function roomCancellationHtml(
  details: { guestName: string; room: string; location: string; when: string; amount: string; credited: boolean; confirmationNumber?: string },
  copy: Record<string, string> = DEFAULT_COPY,
): string {
  const firstName = details.guestName.trim().split(/\s+/)[0] || details.guestName
  // Both optional in the sense that an emptied box leaves them out rather
  // than printing nothing where a sentence should be (Caroline, 2026-11-23).
  const closing = (copy['room_cancellation.closing'] ?? '').trim()
  const signoff = (copy['room_cancellation.signoff'] ?? '').trim()
  return letterEmailWrapper(`
      <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 22px;">Hi ${firstName},</p>
      <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 22px;">
        ${emphasise(fillTags(copy['room_cancellation.opening'], {
          room: details.room, location: details.location, when: details.when,
        }))}
      </p>
      <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 22px;">
        ${emphasise(fillTags(
          // Always the credit wording: a cancelled room is never refunded.
          copy['room_cancellation.credited_note'],
          { amount: details.amount, confirmation: details.confirmationNumber ?? '' },
        ))}
      </p>
      ${closing ? `
      <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:0 0 22px;">
        ${emphasise(closing)}
      </p>` : ''}
      <p style="font-family:${FONT};font-size:15px;color:#3a3f3a;line-height:1.7;margin:24px 0 0;">
        ${emphasise(signoff).split('\n').join('<br/>')}
      </p>
  `)
}

// For a conference room booking cancelled by staff (Caroline, 2026-09-28).
// Rooms are sold non-refundable, so this only ever goes out when we've
// chosen to make an exception.
export async function sendRoomBookingCancellationEmail(
  to: string,
  details: { guestName: string; room: string; location: string; when: string; amount: string; credited: boolean; confirmationNumber?: string }
) {
  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: `Your BizHaus room booking has been cancelled`,
    html: roomCancellationHtml(details, await getEmailCopy()),
  })
  if (error) console.error('[email] Resend error sending room booking cancellation email:', error)
}

export async function sendCancellationEmail(
  to: string,
  details: { title: string; room: string; location: string; date: string; time: string }
) {
  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: `Reservation cancelled: ${details.title}`,
    html: emailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 8px;font-size:22px;font-weight:700;">Reservation Cancelled</h2>
      <p style="color:#475569;line-height:1.6;margin:0 0 20px;">The following reservation has been cancelled:</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr><td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">Meeting</td><td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.title}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Room</td><td style="padding:10px 14px;color:#1e293b;">${details.room} — ${details.location}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Date</td><td style="padding:10px 14px;color:#1e293b;">${details.date}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Time</td><td style="padding:10px 14px;color:#1e293b;">${details.time}</td></tr>
      </table>
      <p style="color:#94a3b8;font-size:13px;margin:0;border-top:1px solid #f1f5f9;padding-top:20px;">Questions? Contact your BizHaus admin.</p>
    `),
  })
  if (error) console.error('[email] Resend error sending cancellation email:', error)
}

/**
 * Staff copy of a customer cancelling their own room booking.
 *
 * A cancellation is the moment somebody needs to know a room has come
 * free, and it is also the only warning that a credit now exists which
 * will be redeemed by telephone against this number
 * (Caroline, 2026-11-20).
 */
export async function sendRoomCancellationStaffNotification(details: {
  guestName: string; guestEmail: string; room: string; location: string
  when: string; amount: string; confirmationNumber: string
}) {
  const recipients = STAFF_EMAIL.split(',').map(a => a.trim()).filter(Boolean)
  const { error } = await resend.emails.send({
    from: FROM,
    to: recipients,
    subject: `Room booking cancelled: ${details.room} ${details.when} (${details.location})`,
    html: emailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 8px;font-size:22px;font-weight:700;">Room booking cancelled</h2>
      <p style="color:#475569;line-height:1.6;margin:0 0 20px;">
        Cancelled by the customer before the ${ROOM_CANCEL_CUTOFF_LABEL} cutoff, so the room is back on sale.
        No money has moved: <strong>${details.amount}</strong> stays with us as credit, to be claimed by phone or email
        against cancellation code <strong>${details.confirmationNumber}</strong>.
      </p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr><td style="padding:10px 14px;color:#64748b;font-size:13px;width:120px;">Guest</td><td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.guestName}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Email</td><td style="padding:10px 14px;color:#1e293b;">${details.guestEmail}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Room</td><td style="padding:10px 14px;color:#1e293b;">${details.room} — ${details.location}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Was booked for</td><td style="padding:10px 14px;color:#1e293b;">${details.when}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Cancellation code</td><td style="padding:10px 14px;color:#1e293b;">${details.confirmationNumber}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Credit held</td><td style="padding:10px 14px;font-weight:700;color:#0f172a;">${details.amount}</td></tr>
      </table>
    `),
  })
  if (error) console.error('[email] Resend error sending room cancellation staff notification:', error)
}

export async function sendRoomAccessGrantedEmail(to: string, name: string) {
  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: "You're set up to book rooms",
    html: emailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 8px;font-size:22px;font-weight:700;">You're all set, ${name}!</h2>
      <p style="color:#475569;line-height:1.6;margin:0 0 24px;">Your BizHaus admin just gave you access to book conference rooms. Click below to check availability and reserve a room.</p>
      <a href="${APP_URL}/dashboard/rooms" style="display:inline-block;background:#2563eb;color:white;padding:13px 28px;border-radius:7px;text-decoration:none;font-weight:600;font-size:15px;">Book a Room →</a>
    `),
  })
  if (error) console.error('[email] Resend error sending room access granted email:', error)
}

export async function sendCancellationRequestEmail(
  details: { name: string; email: string; title: string; room: string; location: string; date: string; time: string }
) {
  const { error } = await resend.emails.send({
    from: FROM,
    to: STAFF_EMAIL,
    subject: `Cancellation request (within 12h): ${details.title}`,
    html: emailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 8px;font-size:22px;font-weight:700;">Cancellation requested</h2>
      <p style="color:#475569;line-height:1.6;margin:0 0 24px;">This reservation starts within 12 hours, so ${details.name} couldn't cancel it themselves — please review and cancel it in Admin if appropriate.</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr><td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">Requested by</td><td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.name} (${details.email})</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Meeting</td><td style="padding:10px 14px;color:#1e293b;">${details.title}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Room</td><td style="padding:10px 14px;color:#1e293b;">${details.room} — ${details.location}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Date</td><td style="padding:10px 14px;color:#1e293b;">${details.date}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Time</td><td style="padding:10px 14px;color:#1e293b;">${details.time}</td></tr>
      </table>
      <a href="${APP_URL}/dashboard/admin/reservations" style="display:inline-block;background:#2563eb;color:white;padding:13px 28px;border-radius:7px;text-decoration:none;font-weight:600;font-size:15px;">Open Reservations →</a>
    `),
  })
  if (error) console.error('[email] Resend error sending cancellation request email:', error)
}

export async function sendFeedbackNotificationEmail(
  details: { name: string; email: string; category: string; message: string }
) {
  const { error } = await resend.emails.send({
    from: FROM,
    to: STAFF_EMAIL,
    subject: `New feedback (${details.category}): ${details.name}`,
    html: emailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 8px;font-size:22px;font-weight:700;">New feedback submitted</h2>
      <table style="border-collapse:collapse;width:100%;margin-bottom:20px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr><td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">From</td><td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.name} (${details.email})</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Category</td><td style="padding:10px 14px;color:#1e293b;">${details.category}</td></tr>
      </table>
      <p style="color:#475569;line-height:1.6;margin:0 0 24px;white-space:pre-wrap;background:#f8fafc;border-radius:7px;padding:14px;">${details.message}</p>
      <a href="${APP_URL}/dashboard/admin/feedback" style="display:inline-block;background:#2563eb;color:white;padding:13px 28px;border-radius:7px;text-decoration:none;font-weight:600;font-size:15px;">View Feedback →</a>
    `),
  })
  if (error) console.error('[email] Resend error sending feedback notification email:', error)
}

export async function sendRoomAccessRequestEmail(details: { name: string; email: string; location?: string | null }) {
  const { error } = await resend.emails.send({
    from: FROM,
    to: STAFF_EMAIL,
    subject: `Room access requested: ${details.name}${details.location ? ` (${details.location})` : ''}`,
    html: emailWrapper(`
      <h2 style="color:#0f172a;margin:0 0 8px;font-size:22px;font-weight:700;">Room access requested</h2>
      <p style="color:#475569;line-height:1.6;margin:0 0 24px;">A member portal user has requested access to book rooms. Activate them by assigning a company and hours allotment in Members.</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:24px;background:#f8fafc;border-radius:7px;overflow:hidden;">
        <tr><td style="padding:10px 14px;color:#64748b;font-size:13px;width:110px;">Name</td><td style="padding:10px 14px;font-weight:600;color:#0f172a;">${details.name}</td></tr>
        <tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Email</td><td style="padding:10px 14px;color:#1e293b;">${details.email}</td></tr>
        ${details.location ? `<tr style="border-top:1px solid #e2e8f0;"><td style="padding:10px 14px;color:#64748b;font-size:13px;">Location</td><td style="padding:10px 14px;color:#1e293b;">${details.location}</td></tr>` : ''}
      </table>
      <a href="${APP_URL}/dashboard/admin/members" style="display:inline-block;background:#2563eb;color:white;padding:13px 28px;border-radius:7px;text-decoration:none;font-weight:600;font-size:15px;">Open Members →</a>
    `),
  })
  if (error) console.error('[email] Resend error sending room access request email:', error)
}

// Generic alert for a background operation that failed silently before —
// anything that used to be only a console.error with no one watching Vercel
// logs. First use: QuickBooks sales receipt creation, which failed for
// months (a hardcoded account id, then a dead webhook domain, then a race
// condition — three separate bugs, none of them ever surfaced to a person)
// before being caught by chance during manual testing 2026-09-02. Deliberately
// simple/plain-text rather than a branded template — this is an internal
// ops alert, not a customer-facing email, and needs to stay readable even
// if this function itself is being called from a half-broken code path.
export async function sendSystemAlert(subject: string, details: Record<string, unknown> | string) {
  const body = typeof details === 'string' ? details : JSON.stringify(details, null, 2)
  // STAFF_NOTIFICATION_EMAIL may be several addresses, comma separated, so
  // these can go to a small group rather than the whole-team inbox: they are
  // plumbing diagnostics nobody else can act on, and the people who can act
  // on them change over time (Caroline, 2026-10-13).
  const recipients = STAFF_EMAIL.split(',').map(a => a.trim()).filter(Boolean)
  const { error } = await resend.emails.send({
    from: FROM,
    to: recipients,
    subject: `⚠️ BizHaus Alert: ${subject}`,
    html: `
      <div style="font-family:${FONT};padding:24px;">
        <h2 style="color:#b91c1c;margin:0 0 12px;font-size:18px;">${subject}</h2>
        <pre style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:16px;white-space:pre-wrap;font-size:13px;color:#1e293b;">${body}</pre>
        <p style="color:#94a3b8;font-size:12px;margin-top:16px;">This is an automated alert — something that used to fail silently now sends this instead. Check Vercel logs for the full stack trace if needed.</p>
      </div>
    `,
  })
  // Deliberately just console.error here, not recursive alerting — if
  // Resend itself is down there's nowhere further to escalate to from code.
  if (error) console.error('[email] Resend error sending system alert (meta, I know):', error)
}

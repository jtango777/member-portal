import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  // Deploys are gated on the typechecker again (2026-10-01).
  //
  // This was `ignoreBuildErrors: true`, which meant Vercel compiled, saw the
  // errors, and shipped anyway. It cost us: a `phone` argument used but never
  // destructured broke account creation for every new day pass customer, and
  // the build that deployed it had already caught it and been told not to
  // care. Turning this back on means a build that does not typecheck does not
  // reach customers.
  //
  // There was an `eslint: { ignoreDuringBuilds: true }` here too. Next 16
  // removed that option entirely, so it had stopped doing anything.
  typescript: {
    ignoreBuildErrors: false,
  },
  // The booking account pages moved out from under /day-pass (they cover
  // room bookings too). Keep old links — e.g. in confirmation emails
  // already sent — working.
  async redirects() {
    return [
      { source: '/day-pass/account', destination: '/my-bookings', permanent: false },
      { source: '/day-pass/login', destination: '/my-bookings/login', permanent: false },
      // Conference rooms moved from /book to /meetingrooms
      // (Caroline, 2026-11-30). Anything already pointing at the old path
      // keeps working: links handed out, bookmarks, and anywhere off this
      // site we do not know about. The query string is carried over by
      // Next, which matters because the checkout page depends on it
      // entirely.
      //
      // Not /rooms, which would have fought the room photos: those are
      // served from public/rooms, so /rooms/es-library-room.jpg and a
      // /rooms/[location] page would have been competing for the same
      // path.
      { source: '/book', destination: '/meetingrooms', permanent: false },
      { source: '/book/:path*', destination: '/meetingrooms/:path*', permanent: false },
    ]
  },
}

export default nextConfig

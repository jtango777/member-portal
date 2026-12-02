import { createAdminClient } from '@/lib/supabase/server'

const QB_BASE = process.env.QB_ENVIRONMENT === 'production'
  ? 'https://quickbooks.api.intuit.com'
  : 'https://sandbox-quickbooks.api.intuit.com'

const QB_MINOR_VERSION = '73'
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer'
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke'

interface QBTokenRow {
  id: string
  location_id: string
  realm_id: string
  access_token: string
  refresh_token: string
  expires_at: string
}

async function getTokens(locationId: string): Promise<QBTokenRow | null> {
  const admin = createAdminClient()
  const { data } = await admin
    .from('qb_tokens')
    .select('*')
    .eq('location_id', locationId)
    .single()
  return data
}

async function refreshIfNeeded(tokens: QBTokenRow): Promise<string> {
  if (new Date(tokens.expires_at) > new Date(Date.now() + 60_000)) {
    return tokens.access_token
  }

  const admin = createAdminClient()

  // Mark token as refreshing to prevent concurrent refresh race condition
  const { data: current } = await admin
    .from('qb_tokens')
    .select('refresh_token, expires_at')
    .eq('id', tokens.id)
    .single()

  // If another request already refreshed it, use the new token
  if (current && new Date(current.expires_at) > new Date(Date.now() + 60_000)) {
    const { data: updated } = await admin
      .from('qb_tokens')
      .select('access_token')
      .eq('id', tokens.id)
      .single()
    return updated!.access_token
  }

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${process.env.QB_CLIENT_ID}:${process.env.QB_CLIENT_SECRET}`).toString('base64')}`,
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: current?.refresh_token ?? tokens.refresh_token,
    }),
  })

  const data = await res.json()
  if (!res.ok) {
    if (data.error === 'invalid_grant') {
      await admin
        .from('qb_tokens')
        .update({ needs_reconnect: true, updated_at: new Date().toISOString() })
        .eq('id', tokens.id)
      throw new Error('QB_NEEDS_RECONNECT')
    }
    throw new Error(`QB token refresh failed: ${JSON.stringify(data)}`)
  }

  await admin
    .from('qb_tokens')
    .update({
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: new Date(Date.now() + data.expires_in * 1000).toISOString(),
      needs_reconnect: false,
      updated_at: new Date().toISOString(),
    })
    .eq('id', tokens.id)

  return data.access_token
}

async function qbFetch(
  method: string,
  path: string,
  realmId: string,
  accessToken: string,
  body?: unknown
) {
  const separator = path.includes('?') ? '&' : '?'
  const url = `${QB_BASE}/v3/company/${realmId}${path}${separator}minorversion=${QB_MINOR_VERSION}`

  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json()
  if (!res.ok) throw new Error(`QB API error: ${JSON.stringify(data)}`)
  return data
}

// Every QuickBooks company file has its own chart of accounts with its own
// ids — there's no universal "account 1". Look up a real Income account by
// type instead of guessing an id, so this works across every location's
// separate QB company file, not just whichever one happened to have an
// account 1 that was actually Income.
async function findIncomeAccount(realmId: string, accessToken: string) {
  const query = encodeURIComponent("SELECT * FROM Account WHERE AccountType = 'Income' AND Active = true")
  const result = await qbFetch('GET', `/query?query=${query}`, realmId, accessToken)
  const accounts = result.QueryResponse?.Account
  if (!accounts || accounts.length === 0) {
    throw new Error('QB_NO_INCOME_ACCOUNT: no active Income account found in this company file')
  }
  // Prefer the default "Sales of Product Income" / "Services" style account
  // QB ships new companies with, but fall back to the first Income account
  // rather than failing outright.
  return accounts.find((a: any) => a.Name === 'Services') ?? accounts[0]
}

// The product/service the sale is booked against, matching what already
// exists in that company's books ("Day Pass", "Event / Conference Rm Fee",
// "Conference Room Fee").
//
// `requireExisting` is the difference between the two callers, and it is
// about which failure you would rather have (Caroline, 2026-12-01):
//
//   - false (day passes, unchanged): a name that matches nothing gets
//     created. The receipt always lands, at the cost of possibly starting a
//     second revenue line that looks almost identical to the real one.
//   - true (room bookings): a name that matches nothing throws. No receipt
//     is written and staff get an alert, which the booking route already
//     handles without touching the customer's card or their reservation.
//     Nothing is silently invented in the books.
//
// Strict is the right default for rooms because the alternative is invisible:
// conference room revenue splits across two near-identical lines in Sales by
// Product/Service and nobody finds out until they reconcile.
async function findOrCreateItem(
  realmId: string,
  accessToken: string,
  itemName: string,
  requireExisting = false
) {
  const safeName = itemName.replace(/'/g, "\\'")
  const query = encodeURIComponent(`SELECT * FROM Item WHERE Name = '${safeName}'`)
  const result = await qbFetch('GET', `/query?query=${query}`, realmId, accessToken)

  if (result.QueryResponse?.Item?.length > 0) {
    return result.QueryResponse.Item[0]
  }

  // The equality query above is the cheap path and it misses on a
  // capitalization difference. Before concluding the product does not exist,
  // read the item list and compare properly, so "Event / Conference Rm Fee"
  // finds "Event / conference rm fee" instead of either failing (strict) or
  // creating a near-duplicate (lenient). Costs one extra call, and only when
  // the fast path already missed (Caroline, 2026-12-01).
  //
  // Note this only ever searches Item. A name that looks right but matches
  // nothing here is often an *income account* rather than a product: El
  // Segundo has an account called "Event & Conference Room" whose product is
  // "Event / Conference Rm Fee", and confusing the two is what sent us
  // looking for a product that was never there (Caroline, 2026-12-01).
  const wanted = itemName.trim().toLowerCase()
  const all = await qbFetch(
    'GET',
    `/query?query=${encodeURIComponent('SELECT Id, Name, Active FROM Item MAXRESULTS 1000')}`,
    realmId,
    accessToken
  )
  const loose = (all.QueryResponse?.Item ?? []).find(
    (i: { Name?: string }) => (i.Name ?? '').trim().toLowerCase() === wanted
  )
  if (loose) {
    console.warn(`[qb] Matched product/service "${loose.Name}" for requested "${itemName}" in realm ${realmId} (capitalization differs).`)
    return loose
  }

  if (requireExisting) {
    throw new Error(`QB_ITEM_NOT_FOUND: no product/service named "${itemName}" in realm ${realmId}`)
  }

  console.warn(`[qb] No product/service named "${itemName}" in realm ${realmId} — creating it. Check the name matches the books, or this starts a new revenue line.`)
  const incomeAccount = await findIncomeAccount(realmId, accessToken)

  const newItem = await qbFetch('POST', '/item', realmId, accessToken, {
    Name: itemName,
    Type: 'Service',
    IncomeAccountRef: { value: incomeAccount.Id, name: incomeAccount.Name },
  })

  return newItem.Item
}

async function findOrCreateCustomer(
  realmId: string,
  accessToken: string,
  name: string,
  email: string,
  phone: string
) {
  const safeEmail = email.replace(/'/g, "\\'")
  const query = encodeURIComponent(`SELECT * FROM Customer WHERE PrimaryEmailAddr = '${safeEmail}'`)
  const result = await qbFetch('GET', `/query?query=${query}`, realmId, accessToken)

  if (result.QueryResponse?.Customer?.length > 0) {
    return result.QueryResponse.Customer[0]
  }

  // Create them under their plain name, the way every customer already in
  // these books is named. We used to always write `Name (email)` because
  // QuickBooks rejects a duplicate display name outright, which would have
  // lost the receipt — but that only happens on an actual clash, so hold the
  // email suffix back for exactly that case. Caroline spotted the mismatch
  // on the first real production receipt (2026-09-28); the email was always
  // set properly on the record either way, it just also cluttered the name.
  const base = {
    PrimaryEmailAddr: { Address: email },
    PrimaryPhone: { FreeFormNumber: phone },
  }
  try {
    const newCustomer = await qbFetch('POST', '/customer', realmId, accessToken, {
      DisplayName: name,
      ...base,
    })
    return newCustomer.Customer
  } catch (err) {
    // Almost always QuickBooks' "Duplicate Name Exists" (6240). That can be
    // this very guest, created a moment ago by a second booking request
    // running alongside this one, so look them up by email again before
    // making anyone new (Joe, 2026-11-04: DeShawn Samad got two customers).
    const again = await qbFetch('GET', `/query?query=${query}`, realmId, accessToken)
    if (again.QueryResponse?.Customer?.length > 0) {
      return again.QueryResponse.Customer[0]
    }
    // Someone else in the books is already called this. Retry with the
    // email appended, which is unique by definition, rather than dropping
    // the sale.
    console.warn('[quickbooks] Plain customer name rejected, retrying with email suffix:', name, err)
    const newCustomer = await qbFetch('POST', '/customer', realmId, accessToken, {
      DisplayName: `${name} (${email})`,
      ...base,
    })
    return newCustomer.Customer
  }
}

/**
 * The product/service each location's conference room bookings are billed
 * against, as it actually reads in that company's books.
 *
 * All three verified against each company's own Sales > Products and services
 * list on 2026-12-01, and each is a single item carrying a price and a sales
 * description — neither of which our code sets when it creates one, so a
 * person made all three. These same three strings were previously in
 * `locations.qb_room_item`, and they were correct.
 *
 * Hardcoded here rather than read from that column (Caroline, 2026-12-01)
 * because findOrCreateItem used to *create* a product whose name it could not
 * find rather than refuse, so a wrong name opens a second revenue line beside
 * the real one and nobody finds out until they reconcile. That never actually
 * happened — the names were right — but the trapdoor was real, and a value in
 * version control plus requireExistingItem below closes it.
 *
 * Only ever set a name here that has been read off that company's own list. A
 * name from memory is how El Segundo's correct value got replaced with a
 * wrong one for about an hour on 2026-12-01, which stopped its receipts until
 * a screenshot settled it.
 *
 * Matching is case-insensitive (see findOrCreateItem), so capitalization here
 * does not have to be exact. The words and the punctuation do.
 */
const ROOM_QB_ITEM_BY_LOCATION: Record<string, string> = {
  // Costa Mesa
  '11111111-1111-1111-1111-111111111103': 'Conference Room Fee',
  // El Segundo. Read off Sales > Products and services in BizHaus 1730
  // Holly, LP on 2026-12-01. It carries a price and a sales description,
  // which our own code never sets, so this item was created by a person and
  // El Segundo's receipts have always been landing correctly.
  '11111111-1111-1111-1111-111111111101': 'Event / Conference Rm Fee',
  // Marina del Rey
  '11111111-1111-1111-1111-111111111102': 'Event / Conference Rm Fee',
}

/**
 * Null for a location with no product configured, rather than a guess — a
 * fourth location must not quietly open a new revenue line in its books.
 *
 * Deliberately does not throw. Both callers resolve this after the customer's
 * card has already been charged, and only one of them sits inside the
 * try/catch that turns a QuickBooks problem into a staff alert. Throwing here
 * would have failed the whole booking request for a bookkeeping detail, so
 * the callers check for null inside their own try block instead.
 */
export function roomQbItemName(locationId: string): string | null {
  return ROOM_QB_ITEM_BY_LOCATION[locationId] ?? null
}

export async function createSalesReceipt(
  locationId: string,
  details: {
    guestName: string
    email: string
    phone: string
    roomName: string
    date: string
    time: string
    amount: number
    /** QuickBooks product/service to book against, e.g. "Day Pass". Comes
     *  from the location row, since the names differ per entity. */
    itemName: string
    /** What the receipt line reads, e.g. "Day Pass — Friday, October 2". */
    description: string
    /** Refuse to invent the product/service if `itemName` matches nothing in
     *  that company's books, instead of creating it. Room bookings set this;
     *  see findOrCreateItem for why the two callers differ. */
    requireExistingItem?: boolean
  }
) {
  const tokens = await getTokens(locationId)
  if (!tokens) {
    console.error('[qb] No QB tokens found for location:', locationId)
    return null
  }

  const accessToken = await refreshIfNeeded(tokens)

  const customer = await findOrCreateCustomer(
    tokens.realm_id,
    accessToken,
    details.guestName,
    details.email,
    details.phone
  )

  const item = await findOrCreateItem(
    tokens.realm_id,
    accessToken,
    details.itemName,
    details.requireExistingItem ?? false
  )

  const receipt = await qbFetch('POST', '/salesreceipt', tokens.realm_id, accessToken, {
    CustomerRef: { value: customer.Id },
    // Fills the receipt's own Email field. Nothing is sent from QuickBooks
    // (the customer already got our confirmation via Resend), it just means
    // the address is there if anyone ever wants to resend from the books.
    BillEmail: { Address: details.email },
    Line: [
      {
        Amount: details.amount,
        DetailType: 'SalesItemLineDetail',
        Description: details.description,
        SalesItemLineDetail: {
          ItemRef: { value: item.Id, name: item.Name },
          Qty: 1,
          UnitPrice: details.amount,
        },
      },
    ],
    PrivateNote: `Booked via BizHaus — ${details.roomName}, ${details.date}, ${details.time}`,
  })

  return receipt.SalesReceipt
}

// Voids a sales receipt already created by createSalesReceipt above — used
// when a day pass gets self-serve cancelled, so QB's books reflect the
// refund instead of still showing revenue for a day that got cancelled.
// QB's void operation needs the receipt's current SyncToken, not just its
// Id, so this fetches the receipt first rather than assuming the token
// from creation time is still valid.
export async function voidSalesReceipt(locationId: string, receiptId: string) {
  const tokens = await getTokens(locationId)
  if (!tokens) {
    console.error('[qb] No QB tokens found for location:', locationId)
    return null
  }

  const accessToken = await refreshIfNeeded(tokens)

  const current = await qbFetch('GET', `/salesreceipt/${receiptId}`, tokens.realm_id, accessToken)
  const syncToken = current.SalesReceipt.SyncToken

  // Sales receipts void with ?include=void + sparse — NOT ?operation=void
  // (that's the invoice/payment form). Using operation=void made QB reject
  // every day-pass cancellation with "can't void this credit card amount"
  // (caught in the first real test cancel, 2026-09-15).
  const voided = await qbFetch('POST', '/salesreceipt?include=void', tokens.realm_id, accessToken, {
    Id: receiptId,
    SyncToken: syncToken,
    sparse: true,
  })

  return voided.SalesReceipt
}

export async function disconnectQuickBooks(locationId: string) {
  const tokens = await getTokens(locationId)
  if (!tokens) return

  // Revoke the token at Intuit
  try {
    await fetch(REVOKE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(`${process.env.QB_CLIENT_ID}:${process.env.QB_CLIENT_SECRET}`).toString('base64')}`,
      },
      body: JSON.stringify({ token: tokens.refresh_token }),
    })
  } catch (err) {
    console.error('[qb] Token revocation failed (continuing with local cleanup):', err)
  }

  // Remove local tokens
  const admin = createAdminClient()
  await admin.from('qb_tokens').delete().eq('id', tokens.id)
}

export async function getConnectionStatus(locationId: string) {
  const tokens = await getTokens(locationId)
  if (!tokens) return { connected: false, needsReconnect: false }
  return {
    connected: true,
    needsReconnect: !!(tokens as any).needs_reconnect,
    realmId: tokens.realm_id,
  }
}

/**
 * A read-only QuickBooks query against one location's company file, with the
 * access token refreshed the same way every other call here does.
 *
 * Exported so the Stripe payout work can look up accounts and existing
 * transactions without each caller re-implementing token handling, and so
 * the shape of a real deposit can be inspected rather than guessed at
 * (2026-10-06).
 */
export async function qbQuery(locationId: string, sql: string) {
  const tokens = await getTokens(locationId)
  if (!tokens) return null
  const accessToken = await refreshIfNeeded(tokens)
  return qbFetch('GET', `/query?query=${encodeURIComponent(sql)}`, tokens.realm_id, accessToken)
}

// ---------------------------------------------------------------------------
// Recording a Stripe payout as a bank deposit
//
// The books knew about every sale but nothing about the money arriving, so
// each sale sat in Undeposited Funds waiting for a person, and Stripe's fee
// was recorded nowhere at all. QuickBooks said $195 while the bank received
// $189.04, and somebody reconciled the difference by hand, every time
// (Caroline, 2026-10-05).
//
// One deposit per payout: the sales it covers lifted out of Undeposited
// Funds, plus a negative line for the fees, totalling exactly what the bank
// received. That single entry records the fee and clears Undeposited Funds
// at once, which is why there is no separate fee expense; booking both would
// count every fee twice.
// ---------------------------------------------------------------------------

/**
 * The expense accounts card processing fees are already booked to, named
 * differently per company: Marina has "Credit Card Processing Fees", El
 * Segundo and Costa Mesa have "Credit Card Fees" (Joe, 2026-10-05). All are
 * sub-accounts of Bank Service Charges, and a QuickBooks sub-account is
 * looked up by its leaf name, not the "Parent:Child" path.
 */
const STRIPE_FEE_ACCOUNT_NAMES = ['Credit Card Processing Fees', 'Credit Card Fees']

/**
 * Deliberately never creates. These accounts already exist in all three
 * companies, so finding none means the names here have drifted from the
 * books, and quietly creating one would split the fee history in two.
 */
/**
 * The "Stripe" vendor the fee line is attributed to, so the Received From
 * column names it and the fees are easy to pick out of a deposit. Matches
 * how the deposits were being entered by hand (Caroline, 2026-10-15).
 *
 * Best effort: the sale lines take their Received From from the receipts
 * themselves, so a missing vendor should cost the fee line its label, not
 * the whole deposit.
 */
async function findOrCreateStripeVendor(realmId: string, accessToken: string) {
  try {
    const found = await qbFetch(
      'GET',
      `/query?query=${encodeURIComponent(`SELECT Id, DisplayName FROM Vendor WHERE DisplayName = 'Stripe'`)}`,
      realmId,
      accessToken
    )
    const existing = found.QueryResponse?.Vendor?.[0]
    if (existing) return existing
    const made = await qbFetch('POST', '/vendor', realmId, accessToken, { DisplayName: 'Stripe' })
    return made.Vendor ?? null
  } catch (err) {
    console.error('[qb] Could not find or create the Stripe vendor:', err)
    return null
  }
}

async function findExpenseAccount(realmId: string, accessToken: string, names: string[]) {
  const list = names.map(n => `'${n.replace(/'/g, "\\'")}'`).join(', ')
  const result = await qbFetch(
    'GET',
    `/query?query=${encodeURIComponent(`SELECT * FROM Account WHERE Name IN (${list})`)}`,
    realmId,
    accessToken
  )

  const found: { Id: string; Name: string }[] = result.QueryResponse?.Account ?? []
  if (found.length === 0) {
    throw new Error(
      `QB_NO_FEE_ACCOUNT: none of ${names.join(' / ')} exist in realm ${realmId}.`
    )
  }
  // Keep the order above rather than whatever QuickBooks returns, so a
  // company holding both always books to the same one.
  return found.sort((a, b) => names.indexOf(a.Name) - names.indexOf(b.Name))[0]
}

async function findAccountByName(realmId: string, accessToken: string, name: string) {
  const safe = name.replace(/'/g, "\\'")
  const result = await qbFetch(
    'GET',
    `/query?query=${encodeURIComponent(`SELECT Id, Name FROM Account WHERE Name = '${safe}'`)}`,
    realmId,
    accessToken
  )
  return result.QueryResponse?.Account?.[0] ?? null
}

/**
 * The bank account a payout deposits into, matched the same way the admin
 * picker lists them: AccountType 'Bank' and active.
 *
 * This used to be a plain name lookup across every account type, while
 * /api/admin/qb-bank-accounts only ever offered Bank accounts. The two
 * could therefore disagree, and did: Marina's saved name matched something
 * that was not a bank account, so QuickBooks took the deposit and then
 * rejected it with "Select a bank account for this deposit" (2026-10-15).
 *
 * Returns the names it did find when there is no match, so the alert email
 * says what to pick instead of just that it failed.
 */
async function findBankAccountByName(realmId: string, accessToken: string, name: string) {
  const result = await qbFetch(
    'GET',
    `/query?query=${encodeURIComponent(`SELECT Id, Name FROM Account WHERE AccountType = 'Bank' AND Active = true`)}`,
    realmId,
    accessToken
  )
  const banks: { Id: string; Name: string }[] = result.QueryResponse?.Account ?? []
  const wanted = name.trim().toLowerCase()
  return {
    match: banks.find(a => a.Name.trim().toLowerCase() === wanted) ?? null,
    available: banks.map(a => a.Name),
  }
}

export type PayoutDeposit = {
  /** Stripe's payout id, used to make this idempotent. */
  payoutId: string
  /** The date the money reached the bank, as YYYY-MM-DD in Pacific. */
  date: string
  /** QuickBooks sales receipt ids this payout covers, with their amounts. */
  receipts: { id: string; amount: number }[]
  /** Total Stripe kept, as a positive number. Booked as a negative line. */
  feeTotal: number
  /** The bank account's name in this company's chart of accounts. */
  bankAccountName: string
}

/**
 * Records one Stripe payout. Returns null rather than throwing on anything
 * recoverable: a missing deposit is a bookkeeping correction, and throwing
 * here would make Stripe retry the webhook forever.
 */
export async function recordPayoutDeposit(
  locationId: string,
  d: PayoutDeposit
): Promise<{ deposit: { Id: string } | null; error: string | null }> {
  if (d.receipts.length === 0) return { deposit: null, error: 'No receipts to deposit.' }

  // Set just before the POST, so a rejection can report the exact body.
  let lastRequest: Record<string, unknown> | null = null

  const tokens = await getTokens(locationId)
  if (!tokens) {
    console.error('[qb] No QB tokens for location:', locationId)
    return { deposit: null, error: `QuickBooks is not connected for location ${locationId}.` }
  }

  try {
    const accessToken = await refreshIfNeeded(tokens)

    // Idempotent on the payout id, because Stripe sends both payout.paid and
    // payout.reconciliation_completed, and retries anything we answer slowly.
    //
    // Matched in code rather than in the query. Asking QuickBooks for
    // `WHERE PrivateNote LIKE ...` is rejected outright with "property
    // 'PrivateNote' is not queryable", which is what stopped the first real
    // payout from being recorded at all (2026-10-13). TxnDate is queryable,
    // and a day holds few enough deposits to scan.
    const existing = await qbFetch(
      'GET',
      `/query?query=${encodeURIComponent(`SELECT * FROM Deposit WHERE TxnDate = '${d.date}'`)}`,
      tokens.realm_id,
      accessToken
    )
    const already = (existing.QueryResponse?.Deposit ?? []).find(
      (dep: { PrivateNote?: string }) => (dep.PrivateNote ?? '').includes(d.payoutId)
    )
    if (already) return { deposit: already, error: null }

    const { match: bank, available } = await findBankAccountByName(
      tokens.realm_id, accessToken, d.bankAccountName
    )
    if (!bank) {
      const msg = available.length
        ? `No bank account named "${d.bankAccountName}" in this company file. `
          + `Set it to one of these at Admin → QuickBooks: ${available.join(', ')}.`
        : `No bank account named "${d.bankAccountName}", and this company file has no active bank accounts at all.`
      console.error('[qb]', msg)
      return { deposit: null, error: msg }
    }

    const feeAccount = d.feeTotal > 0
      ? await findExpenseAccount(tokens.realm_id, accessToken, STRIPE_FEE_ACCOUNT_NAMES)
      : null

    // A line that links an existing sale deliberately carries NO DetailType.
    //
    // This looks wrong and is not: QuickBooks' own stored deposits, read back
    // from the API, have exactly this shape. Including DetailType makes it
    // demand DepositLineDetail.AccountRef, and supplying one is worse than
    // failing — the request is accepted, the link is silently dropped, and
    // you get a deposit that moves money from the bank account into itself
    // while the sales stay stuck in Undeposited Funds.
    //
    // Three formats were shipped and rejected before this one. Proven against
    // an Intuit sandbox (2026-10-15): three $39 sales plus a -$4.29 fee line
    // move Undeposited Funds by -$117.00 and the bank by +$112.71, with all
    // three links kept. Verify balances, not just a 200 response, if this
    // ever has to change.
    const lines: Record<string, unknown>[] = d.receipts.map(r => ({
      Amount: r.amount,
      LinkedTxn: [{ TxnId: r.id, TxnType: 'SalesReceipt', TxnLineId: '0' }],
      DepositLineDetail: {},
    }))

    if (feeAccount && d.feeTotal > 0) {
      const stripeVendor = await findOrCreateStripeVendor(tokens.realm_id, accessToken)
      lines.push({
        Amount: -d.feeTotal,
        DetailType: 'DepositLineDetail',
        Description: `Stripe fees — payout ${d.payoutId}`,
        DepositLineDetail: {
          AccountRef: { value: feeAccount.Id, name: feeAccount.Name },
          // Puts "Stripe" in the Received From column. The sale lines get
          // theirs from the linked receipt's customer.
          ...(stripeVendor ? { Entity: { value: stripeVendor.Id, name: 'Stripe', type: 'Vendor' } } : {}),
        },
      })
    }

    const payload = {
      DepositToAccountRef: { value: bank.Id, name: bank.Name },
      TxnDate: d.date,
      PrivateNote: `Stripe payout ${d.payoutId}`,
      Line: lines,
    }
    // Kept so the catch below can put it in the alert. Three attempts at
    // this have each been a guess at what QuickBooks wanted, because the
    // alert only ever carried QuickBooks' complaint and never what we
    // actually sent (2026-10-15).
    lastRequest = payload

    const deposit = await qbFetch('POST', '/deposit', tokens.realm_id, accessToken, payload)

    return { deposit: deposit.Deposit, error: null }
  } catch (err) {
    // The message carries QuickBooks' own rejection text, which is the only
    // thing that says what it actually objected to. It used to be logged and
    // nowhere else, so the alert said "could not be recorded" and nothing
    // more, and the logs had already rolled by the time anyone looked
    // (Caroline, 2026-10-13).
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[qb] Could not record payout deposit:', msg)
    console.error('[qb] Deposit we sent:', JSON.stringify(lastRequest))
    return {
      deposit: null,
      error: lastRequest ? `${msg}\n\nWhat we sent:\n${JSON.stringify(lastRequest, null, 2)}` : msg,
    }
  }
}

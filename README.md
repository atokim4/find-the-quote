# Find the quote

Paste an interview transcript, search it by meaning, keep the passages you want. A personal project, built in December
2026 to do the part that takes money properly: accounts, a paid plan, metered AI, refunds, cancellations and deletion.

**[Try it](https://find-the-quote.pages.dev)**: no email needed, payments there are simulated, demo accounts are deleted after
a day. To see the interesting part, move to Pro with "Lose the message" ticked, then press "Check my payment now".

## How the money part works
- A credit is **held before** the AI call and spent together with storing the answer. No spend, no answer. A crash gives
  the credit back; a retry with the same key gets the stored answer without paying again.
- A Stripe message only means "look again". The app then reads the subscription, invoices and refunds from Stripe. Each
  reading takes a numbered ticket first, so an old reading can't overwrite a newer one.
- A timer compares accounts with Stripe and repairs what a lost message left behind. `explain_account` says in plain
  English why an account is locked and what was done.
- Deleting an account stops payments first. If a step fails, the timer carries on from there.

Refund rules are written at the top of `apply_billing` in `supabase/migrations/0003_billing.sql`.

## Notices for UK subscribers
The code and tests are here; the live demo doesn't show this part yet.

From 2027 the UK asks for dated notices around subscription payments. `functions-src/lib/uk-rules.ts` works out which ones, from
the government's "Subscription contracts" guidance (December 2026): plain functions, dates in, dates out, each rule with its
section number. Contracts made before 1 January 2027 are outside the rules and get none.

- The notices are planned from what Stripe says, written down once each, and sent by the timer. A cancelled or changed
  subscription drops or moves what hasn't gone out. A timer that dies leaves nothing out and sends nothing twice, as long as
  the mail service accepts a repeated id only once.
- There is no mail service here. A notice lands on the billing page, which also has the way out: one button to stop the next
  payment, one to use the 14-day right and get money back.
- Three things are ours, not the guidance's: reminders go out 7 days ahead (`settings.reminder_days`), the extra one before a yearly
  renewal 30 days ahead, and a cooling-off refund keeps a share for the days used, unless `settings.cooling_off_refund` says
  `nothing`. In the first 14 days everything goes back, because the app doesn't ask for the consent that keeping a share needs.
- After a declined card there is no paid time to keep, so cancelling here ends the subscription at once.
- If the price changes after a reminder went out, a second one names the new price. A reminder that could not go out in time is
  counted as `notices_missed` in the timer's answer, for a person to look into.
- Not covered: the full pre-contract information (Annex B: business address, complaints and so on) and the pointer to it that Annex A asks for, discount coupons, goods, and
  one-off bank holidays.

This is one developer's reading of the text. Have an adviser confirm the wording and the dates before you rely on them.

## Simulated payments
Without a Stripe key the app runs on a stand-in (`functions-src/lib/simulated-stripe.ts`): its own books in the database,
answering through the real `stripe` package, sending signed messages to the real webhook. The checkout page then has a
"lose the message" switch, so anyone can see what happens to a person who paid and got nothing. The page always says which
mode it is in. With a test key the same code talks to Stripe; live keys are refused.

## Search
Each answer is read together with the short question before it. On its own, "And the money?" beats every answer about money.
With gte-small on the two sample interviews and 16 questions written beforehand, the wanted passage was in the first three
15 times this way and 11 times with every turn read alone. A small test on our own texts, not a benchmark.

Hosted Supabase stops a function after 2 seconds of CPU. Eight passages per call hit that, so one credit reads four. If the host
still stops a call, the page asks again with the same key, and the held credit is free after 30 seconds at the latest.

## Run it
`TOOLS` is a folder with `pg/bin` (Postgres with pgvector), `bin/postgrest` and `auth/auth`. No Docker.

    npm ci && npm run typecheck && npm test
    npm run build && npm run local      # http://localhost:5173, simulated payments, a word-count stand-in for the AI model
    npm run walk                        # the whole app in Chrome, 1280 and 390 pixels wide
    npm run protections                 # takes each protection out; its named test must fail
    npm run faults -- 20                # seeded faults against a real Postgres
    node test/faults/notices.ts 10      # the notices, with timers dying at random points
    node test/live-walk.ts SITE         # the same walk against a deployed site; live-access.ts and live-crowd.ts beside it
    npm run deno-check:simulated        # the generated functions in Deno (DENO = its path), no Stripe key

## Put it online (both free tiers)
1. Supabase: run the files in `supabase/migrations` in order. Turn "Confirm email" off, or set up your own mail sender.
2. Deploy the seven functions in `supabase/functions` with "Verify JWT" off; each checks its caller itself. Secrets: `APP_URL`,
   `STRIPE_WEBHOOK_SECRET` (any `whsec_…` value while simulated) and `SWEEP_SECRET`.
3. `npm run build`, then `node dev/configure.ts <project url> <publishable key>`, and upload `dist/` to a static host that reads
   `_headers`, such as Cloudflare Pages.
4. Let `pg_cron` post to the `sweep` function every ten minutes with the header `x-sweep-secret`.

## Layout
`supabase/migrations` tables, credits, billing, demo · `functions-src` the code · `supabase/functions` one generated file per
function (`npm run bundle`) · `web` the pages · `dev/stack.ts` Postgres, PostgREST and Supabase Auth as local programs ·
`test` named tests, `test/faults` seeded fault runs, `test/real` against Stripe's sandbox, `test/deno` the generated files

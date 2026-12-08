# Regional Top-up presentation

Raw account counters remain unchanged in imports and storage. Presentation and
ordering share the domain helper `packages/game-domain/src/build/top-up.ts`.

- Global: the existing raw / 100 USD convention.
- Korea: raw / 100 KRW, converted using the existing dated rate of 1339.25 KRW/USD.
- Taiwan: requested native-currency presentation using raw / 100 TWD and a
  manually selected rate of 32 TWD/USD, dated 2026-12-08. This is a display policy,
  not a live FX quote or independently verified Taiwan wire-unit definition.

Taiwan example: raw 103300 displays as 1,033.00 TWD (approximately 32.28 USD).
The approximate USD amount is on the next line below the native amount.
A receipt or controlled before/after purchase is still needed to establish that
scale independently. Missing fields remain unknown; `TotalRecharge` is a
different raw metric and must not substitute for `TotalRechargeValue`.

Change the explicit manual rate in the domain helper and rebuild both API and
Web, so sorting and displayed USD use the same value. Private player-directory
pages and native collectors are not part of the public source distribution.

Public player JSON imports also accept optional `owner.account` using the
existing Build account-counter schema. The matching own profile retains those
raw counters; foreign inspected rows do not inherit the owner's values. Older
JSON bundles without this optional field remain valid.

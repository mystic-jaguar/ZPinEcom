# Running ZPIN on the VPS

Covers the three app backends (ecom, vendor, delivery). The website backends (pm2, user `ayush`) are not covered yet.

## Release a backend change

    zpin-deploy ecom staging      # newest pushed code, on staging
    zpin-deploy ecom live         # the image just tested, on production, no downtime
    zpin-deploy ecom rollback     # back to the previous production image

`delivery` works the same. The seller backend has no git checkout on the VPS, so its code is sent from a PC:

    git -C ZPinVendorApp archive HEAD:backend | ssh jay@<vps> zpin-deploy vendor staging

How it avoids downtime: a standby copy starts on port 5012/5016/5017, nginx (`deploy/zpin-upstreams.conf`)
uses it only while the main port refuses connections, and a stopping backend finishes its open requests.

## Staging

Own database, login, Redis and keys; no live Razorpay or Cloudinary keys; every email is caught by Mailpit.
Ports 6002 ecom, 6007 seller, 6006 delivery, 8026 mail. Secrets, login password included: `~/staging/secrets`.
Accounts: `seller1@staging.test`, `rider1@staging.test`; sign up for a customer and read the code in Mailpit.

    . ~/staging/secrets
    H=$(docker exec -e P="$LOGIN_PW" zpin-vendor node -e 'console.log(require("bcryptjs").hashSync(process.env.P,10))')
    cd / && sudo -u postgres STAGING_PASSWORD_HASH="$H" staging-data   # fresh data from the newest backup
    docker exec staging-redis redis-cli -p 6380 flushall

Image uploads and online payment do not work there until test keys exist.

## Make people update an app

    insert into platform_settings (key, value) values ('min_app_version_customer', '1.0.2')
      on conflict (key) do update set value = excluded.value, updated_at = now();

Keys: `min_app_version_customer`, `min_app_version_seller`, `min_app_version_delivery`. Works within a minute; delete the
row to undo. Only raise it once that version is at 100% on Google Play, or people are sent to a store with nothing newer.

## Load test

`loadtest/loadtest.js`, on the VPS against a staging-data copy. 2026-12-31, 100 shoppers at once, mixed browsing:
83 requests/s and 2.5 s for the slowest 5% before the product list fix, 288 requests/s and 0.9 s after.

# Database backup

Every hour the VPS dumps `zpin_ecommerce` (shared by all six backends), restores the dump into a
throwaway database `zpin_backup_check`, compares the table count, and only then keeps it.

- Files: `/var/backups/zpin/zpin_ecommerce_<UTC time>.dump`, kept 14 days, readable by `postgres` only.
- Status: `systemctl list-timers zpin-db-backup.timer` and `journalctl -u zpin-db-backup -n 20`
- Run one now: `sudo systemctl start zpin-db-backup`
- A failed run emails ZPIN's own mailbox (`SMTP_USER` of the ecom container).

Not covered: the dumps sit on the same server as the database, uploaded images live in Cloudinary,
and the encrypted columns are unreadable without `DATA_ENCRYPTION_KEY` from the backends' `.env`.

## Install or update (on the VPS, from this folder)

    sudo install -d -o postgres -g postgres -m 700 /var/backups/zpin
    sudo install -m 755 zpin-db-backup zpin-db-backup-alert /usr/local/bin/
    sudo install -m 644 *.service *.timer /etc/systemd/system/
    sudo systemctl daemon-reload && sudo systemctl enable --now zpin-db-backup.timer

## Restore for real

Restore beside the live database first, look at it, then swap the names.

    sudo ls -t /var/backups/zpin | head
    sudo -u postgres createdb -T template0 -O zpin_user zpin_restored
    sudo -u postgres pg_restore --exit-on-error -d zpin_restored /var/backups/zpin/<file>

To swap: stop the six backends (3 containers, 3 pm2 apps of `ayush`), then

    sudo -u postgres psql -c 'alter database zpin_ecommerce rename to zpin_ecommerce_broken'
    sudo -u postgres psql -c 'alter database zpin_restored rename to zpin_ecommerce'

and start them again. On a new server, first create the role `zpin_user` with the password from `.env`
and install PostGIS.

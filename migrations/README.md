# Plugin migrations

Intentionally empty.

This plugin stores nothing of its own. The directory exists because the host
requires `database.migrationsDir` on any plugin that declares a `database`
block, and this plugin declares one only to whitelist the core tables it reads
(`database.coreReadTables`). Reading those through `ctx.db.query` needs an
active plugin namespace, which the host provisions from the `database` block.

With no `.sql` files here the host provisions the namespace and applies nothing,
which is the intent. Do not add a migration unless the plugin genuinely starts
storing its own data.

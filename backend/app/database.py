from __future__ import annotations

from pathlib import Path

import asyncpg

from app.config import Settings

MIGRATION_LOCK_ID = 6_842_026


async def create_pool(settings: Settings) -> asyncpg.Pool:
    return await asyncpg.create_pool(
        dsn=settings.database_url,
        min_size=settings.pool_min_size,
        max_size=settings.pool_max_size,
        command_timeout=30,
    )


async def run_migrations(pool: asyncpg.Pool, migration_dir: Path) -> None:
    files = sorted(migration_dir.glob("[0-9]*.sql"))
    if not files:
        raise RuntimeError(f"No SQL migrations found in {migration_dir}")

    async with pool.acquire() as connection:
        async with connection.transaction():
            await connection.execute("SELECT pg_advisory_xact_lock($1)", MIGRATION_LOCK_ID)
            await connection.execute(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version TEXT PRIMARY KEY,
                    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
                """
            )
            for migration in files:
                applied = await connection.fetchval(
                    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = $1)",
                    migration.name,
                )
                if applied:
                    continue
                await connection.execute(migration.read_text(encoding="utf-8"))
                await connection.execute(
                    "INSERT INTO schema_migrations(version) VALUES ($1)", migration.name
                )

        async with connection.transaction():
            await purge_expired_data(connection)


async def purge_expired_data(connection: asyncpg.Connection) -> None:
    await connection.execute("DELETE FROM voice_files WHERE expires_at <= NOW()")
    await connection.execute("DELETE FROM email_links WHERE expires_at <= NOW()")
    await connection.execute("DELETE FROM mail_usage WHERE day < CURRENT_DATE - 7")
    await connection.execute(
        "DELETE FROM conversations WHERE temporary = TRUE AND temporary_expires_at <= NOW()"
    )
    await connection.execute(
        "DELETE FROM sessions WHERE account_id IS NULL AND expires_at < NOW()"
    )
    await connection.execute("DELETE FROM google_nonces WHERE expires_at <= NOW()")
    await connection.execute(
        "DELETE FROM auth_attempts WHERE window_started_at < NOW() - INTERVAL '1 day'"
    )
    await connection.execute(
        """
        DELETE FROM account_auth_credentials
        WHERE expires_at <= NOW()
           OR revoked_at < NOW() - INTERVAL '30 days'
        """
    )
    await connection.execute(
        "DELETE FROM daily_live_usage WHERE usage_day < (NOW() AT TIME ZONE 'UTC')::date - 7"
    )

/**
 * A Postgres connection pool for any part of the app that uses the database. The timeouts are
 * short, so a slow or unreachable database fails a request fast instead of holding it.
 */
import { Pool } from "pg";

export function createPool(connectionString: string): Pool {
	const pool = new Pool({
		connectionString,
		max: 5,
		connectionTimeoutMillis: 2000,
		// Postgres cancels a statement after 2 s. The client stops waiting at 2.5 s, in case even that doesn't arrive.
		statement_timeout: 2000,
		query_timeout: 2500,
	});
	// Without a listener, an error on an idle client (for example when Postgres restarts) crashes the process.
	pool.on("error", (error) => console.error("[db] idle_client_error", errorFields(error)));
	return pool;
}

/**
 * The parts of an error that are safe to log: its name and code. Its message can hold host names
 * or query values, and the connection string holds the password, so neither is ever logged.
 */
export function errorFields(error: unknown): { name: string; code: string | undefined } {
	const code: unknown = (error as { code?: unknown } | null | undefined)?.code;
	return { name: error instanceof Error ? error.name : typeof error, code: typeof code === "string" ? code : undefined };
}

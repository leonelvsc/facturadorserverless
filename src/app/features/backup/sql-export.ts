import { type Source, tr } from '../../core/i18n/tr';
import { type DatabaseLike, inTransaction } from '../../data/database';
import { MIGRATIONS, SCHEMA_TABLES_IN_ORDER, migrate } from '../../data/migrations';
import type { Workspace } from '../../data/models';
import { SyncRepo } from '../../data/repos/sync-repo';

export const BACKUP_HEADER = '-- Facturador backup v1';

/** Live AFIP access tickets (12 h credentials) never go into a backup file: only their table is kept. */
const EXCLUDED_ROWS = new Set(['afip_ticket']);

const NUMERIC_TYPES = new Set(['smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision']);
const NUMBER_TEXT = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

interface Column {
  name: string;
  type: string;
}

const quote = (v: string): string => `'${v.replaceAll("'", "''")}'`;

/** `v` is the column cast to text, so every type arrives as its exact Postgres text form. */
function literal(v: string | null, type: string): string {
  if (v === null) return 'NULL';
  if (NUMERIC_TYPES.has(type) && NUMBER_TEXT.test(v)) return v;
  if (type === 'boolean') return v === 'true' || v === 't' ? 'true' : 'false';
  if (type === 'jsonb' || type === 'json') return `${quote(v)}::${type}`;
  return quote(v);
}

async function columnsOf(db: DatabaseLike, table: string): Promise<Column[]> {
  const rows = await db.query<{ name: string; type: string }>(
    `select column_name as name, data_type as type from information_schema.columns
     where table_schema = 'public' and table_name = $1 order by ordinal_position`,
    [table],
  );
  return rows;
}

/**
 * A restorable `.sql` file (spec §5.3): header, the schema DDL, one INSERT per row in parent-before-child
 * order, all in one transaction. The signing key only travels as the passphrase-encrypted copy in backup_secret.
 */
export async function exportDatabaseSql(
  db: DatabaseLike,
  meta: { workspace: string; createdAt: Date },
): Promise<string> {
  const out: string[] = [
    BACKUP_HEADER,
    `-- workspace: ${meta.workspace}`,
    `-- created_at: ${meta.createdAt.toISOString()}`,
    `-- schema_version: ${MIGRATIONS.at(-1)?.version ?? 0}`,
    '-- pglite: 0.6.1',
    'BEGIN;',
    ...MIGRATIONS.map((m) => m.sql.trim()),
  ];
  for (const table of SCHEMA_TABLES_IN_ORDER) {
    if (EXCLUDED_ROWS.has(table)) continue;
    const cols = await columnsOf(db, table);
    if (!cols.length) continue;
    const select = cols.map((c) => `"${c.name}"::text as "${c.name}"`).join(', ');
    const names = cols.map((c) => `"${c.name}"`).join(', ');
    const rows = await db.query<Record<string, string | null>>(`select ${select} from "${table}"`);
    for (const row of rows) {
      const values = cols.map((c) => literal(row[c.name], c.type)).join(', ');
      out.push(`INSERT INTO ${table} (${names}) VALUES (${values});`);
    }
  }
  out.push('COMMIT;');
  return `${out.join('\n')}\n`;
}

const WORKSPACE_LABEL: Record<Workspace, Source> = { demo: 'la demo', real: 'tu espacio con CUIT' };
const NOT_A_BACKUP = 'El archivo no es un backup de Facturador.';

/** The value of a `-- name: value` header line, or null. */
function headerValue(sql: string, name: string): string | null {
  const end = sql.indexOf('\nBEGIN;');
  const head = end < 0 ? sql : sql.slice(0, end);
  const m = new RegExp(`^-- ${name}: (.+)$`, 'm').exec(head);
  return m ? m[1].trim() : null;
}

/**
 * The rows of `table` as text (NULL as null), read from the file's own INSERTs without running anything. A quoted
 * value may span lines (a certificate PEM does), so this walks the text instead of splitting it into lines.
 */
function insertedRows(sql: string, table: string): Record<string, string | null>[] {
  const marker = `\nINSERT INTO ${table} (`;
  const rows: Record<string, string | null>[] = [];
  let at = sql.indexOf(marker);
  while (at >= 0) {
    const namesEnd = sql.indexOf(') VALUES (', at);
    if (namesEnd < 0) break;
    const names = sql
      .slice(at + marker.length, namesEnd)
      .split(',')
      .map((n) => n.trim().replace(/^"|"$/g, ''));
    const values: (string | null)[] = [];
    let i = namesEnd + ') VALUES ('.length;
    while (i < sql.length) {
      while (sql[i] === ' ') i++;
      if (sql[i] === "'") {
        let v = '';
        i++;
        while (i < sql.length) {
          if (sql[i] === "'" && sql[i + 1] === "'") {
            v += "'"; // an escaped quote
            i += 2;
          } else if (sql[i] === "'") {
            i++; // the closing quote
            break;
          } else {
            v += sql[i++];
          }
        }
        while (i < sql.length && sql[i] !== ',' && sql[i] !== ')') i++; // a ::jsonb cast
        values.push(v);
      } else {
        const start = i;
        while (i < sql.length && sql[i] !== ',' && sql[i] !== ')') i++;
        const raw = sql.slice(start, i).trim();
        values.push(raw === 'NULL' ? null : raw);
      }
      if (sql[i] !== ',') break;
      i++;
    }
    rows.push(Object.fromEntries(names.map((n, k) => [n, values[k] ?? null])));
    at = sql.indexOf(marker, i);
  }
  return rows;
}

/**
 * I3: refuses a file that belongs elsewhere before anything is dropped: another workspace's backup, one written by
 * a newer schema, or (into the real workspace) demo data, whose simulated CAEs must never pass for real invoices.
 */
function checkRestorable(sql: string, workspace: Workspace): void {
  if (sql.split(/\r?\n/, 1)[0].trim() !== BACKUP_HEADER) throw new Error(tr(NOT_A_BACKUP));
  const from = headerValue(sql, 'workspace');
  const version = Number(headerValue(sql, 'schema_version'));
  if ((from !== 'demo' && from !== 'real') || !Number.isInteger(version)) throw new Error(tr(NOT_A_BACKUP));
  if (from !== workspace) {
    throw new Error(tr('Ese backup es de {0} y estás en {1}: no se puede restaurar acá.', tr(WORKSPACE_LABEL[from]), tr(WORKSPACE_LABEL[workspace])));
  }
  if (version > (MIGRATIONS.at(-1)?.version ?? 0)) {
    throw new Error(tr('Ese backup es de una versión más nueva de Facturador. Recargá la página para actualizar la app y volvé a probar.'));
  }
  if (workspace === 'real') {
    const demo = [...insertedRows(sql, 'company'), ...insertedRows(sql, 'invoice')].some((r) => r['environment'] === 'demo');
    if (demo) {
      throw new Error(tr('Ese backup tiene datos de la demo (AFIP simulado): no se puede restaurar en tu espacio con CUIT.'));
    }
  }
}

/** What a restore replaces: every app table and the migration log. The sync log (sync_*) is not in a backup. */
const RESTORED_TABLES = ['schema_migration', ...SCHEMA_TABLES_IN_ORDER].map((t) => `"${t}"`).join(', ');

/** The file's statements without its own BEGIN and final COMMIT, so they run inside the restore's transaction. */
function statementsOf(sql: string): string {
  const begin = /\r?\nBEGIN;\r?\n/.exec(sql);
  const commit = /\r?\nCOMMIT;\s*$/.exec(sql);
  if (!begin || !commit || commit.index < begin.index) throw new Error(tr(NOT_A_BACKUP));
  return sql.slice(begin.index + begin[0].length, commit.index);
}

/**
 * Replaces every app table with a backup file of this `workspace`, all in one transaction (or not at all), then
 * synced to IndexedDB by save(). The sync log and this register's sync identity stay as they are, the register ids
 * this device used before included (a `setting` the backup would otherwise replace), and so does its pull cursor:
 * migration 4 runs again (the file's copy, then migrate()) and would mark it for a re-read from the mailbox's
 * retention floor, but a restore replaces no sync table, so there is nothing to read again (a mark a real update left
 * stays, its re-read not done yet). facturador.applying (transaction-local) keeps the sync triggers from logging the
 * restored rows as new edits, and with sync on the rows the other registers created or changed since the backup are
 * applied again.
 */
export async function restoreDatabaseSql(db: DatabaseLike, sql: string, opts: { workspace: Workspace }): Promise<void> {
  checkRestorable(sql, opts.workspace);
  const statements = statementsOf(sql);
  await db.save(async (tx) => {
    const before = new SyncRepo(inTransaction(tx));
    const formerRegisters = await before.formerRegisterIds();
    const pullCursor = (await before.state())?.pullCursor ?? null;
    await tx.exec(
      `drop table if exists ${RESTORED_TABLES} cascade;\nselect set_config('facturador.applying', 'on', true);\n${statements}`,
    );
    // DDL refuses a table with deferred checks still pending, so check the restored rows' foreign keys now (the
    // commit would), then go back to deferred.
    await tx.query('set constraints all immediate');
    const t = inTransaction(tx);
    // schema_migration is not part of a backup: recreate it (a v1 file also gets migration 2's columns and triggers).
    await migrate(t);
    await tx.query('set constraints all deferred');
    const sync = new SyncRepo(t);
    await sync.keepPullCursor(pullCursor);
    await sync.rememberFormerRegisters(formerRegisters);
    await sync.reapplyAfterRestore();
  });
}

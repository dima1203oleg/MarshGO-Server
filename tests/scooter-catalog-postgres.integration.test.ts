import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Pool } from 'pg';

const databaseUrl = process.env.SCOOTER_CATALOG_TEST_DATABASE_URL;
if (databaseUrl && !['127.0.0.1', 'localhost', '::1'].includes(new URL(databaseUrl).hostname)) {
  throw new Error('Scooter catalog PostgreSQL tests are restricted to a loopback database');
}

const source = readFileSync(new URL('../server/index.ts', import.meta.url), 'utf8');
const scooterBranch = source.slice(source.indexOf("if (tile.id === 'scooter')"));
const query = scooterBranch.match(/`(SELECT DISTINCT[\s\S]*?)`/)?.[1];
assert.ok(query, 'production scooter query must be extractable');

const base = {
  provider_type: 'scooter', source_type: 'gbfs', status: 'enabled', health: 'healthy', commercial_use: true,
  license: 'test-only', compatibility_status: 'CONFIRMED', return_rule: 'FREE_FLOATING_ZONE',
  operator_matches: true, network_member: true,
};
const cases = [
  ['healthy', {}, 1],
  ['degraded', { health: 'degraded' }, 0],
  ['offline', { health: 'offline' }, 0],
  ['unknown', { health: 'unknown' }, 0],
  ['null health', { health: null }, 0],
  ['disabled provider', { status: 'disabled' }, 0],
  ['unconfirmed compatibility', { compatibility_status: 'UNKNOWN' }, 0],
  ['wrong return rule', { return_rule: 'REQUIRES_DOCK' }, 0],
  ['wrong provider type', { provider_type: 'bike' }, 0],
  ['wrong source type', { source_type: 'rest' }, 0],
  ['commercial use false', { commercial_use: false }, 0],
  ['commercial use null', { commercial_use: null }, 0],
  ['license null', { license: null }, 0],
  ['operator join mismatch', { operator_matches: false }, 0],
  ['network membership missing', { network_member: false }, 0],
] as const;

test('production scooter catalog joins accept only healthy inventory on PostgreSQL', { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
  const client = await pool.connect();
  const tables = ['mobility_providers', 'mobility_operators', 'mobility_networks'];
  try {
    await client.query('BEGIN');
    const counts = async () => {
      const result: number[] = [];
      for (const table of tables) {
        result.push((await client.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count);
      }
      return result;
    };
    const before = await counts();
    await client.query(`CREATE TEMP TABLE mobility_providers (
      provider_type text, source_type text, status text, health text, commercial_use boolean,
      license text, operator_id text, city text, last_report jsonb
    ) ON COMMIT DROP;
    CREATE TEMP TABLE mobility_operators (provider_id text, provider_name text) ON COMMIT DROP;
    CREATE TEMP TABLE mobility_networks (provider_ids text[], compatibility_status text, return_rule text) ON COMMIT DROP;`);

    for (const [name, overrides, expected] of cases) {
      const value = { ...base, ...overrides };
      await client.query('TRUNCATE mobility_providers, mobility_operators, mobility_networks');
      await client.query("INSERT INTO mobility_operators VALUES ('operator-1','TEST ONLY')");
      await client.query('INSERT INTO mobility_networks VALUES ($1::text[],$2,$3)', [
        value.network_member ? ['operator-1'] : ['other-operator'], value.compatibility_status, value.return_rule,
      ]);
      await client.query('INSERT INTO mobility_providers VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)', [
        value.provider_type, value.source_type, value.status, value.health, value.commercial_use, value.license,
        value.operator_matches ? 'operator-1' : 'other-operator', 'Київ', JSON.stringify({ bbox: [30.28, 50.22, 30.77, 50.57] }),
      ]);
      assert.equal((await client.query(query)).rowCount, expected, name);
    }
    await client.query('ROLLBACK');
    assert.deepEqual(await counts(), before, 'shared tables remain unchanged after rollback');
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});

import knex, { type Knex } from "knex";

export type Db = Knex | Knex.Transaction;

export function createDb(url: string): Knex {
  return knex({ client: "pg", connection: url, pool: { min: 0, max: 10 } });
}

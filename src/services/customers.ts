import { withTransaction, type Pool } from "../db/pool.js";
import { customerAddress } from "../stellar/addresses.js";
import { conflict, notFound } from "./errors.js";

export interface Customer {
  subId: string;
  label: string | null;
  externalRef: string | null;
  depositAddress: string;
  createdAt: string;
}

export interface Balance {
  token: string;
  balance: string;
}

interface CustomerRow {
  sub_id: string;
  label: string | null;
  external_ref: string | null;
  created_at: Date;
}

export class Customers {
  constructor(
    private readonly pool: Pool,
    private readonly omnibus: string,
  ) {}

  /**
   * Registers a customer and assigns the next free sub-account id.
   *
   * Ids are sequential so deposit addresses are easy to trace, but an id that
   * already received funds before anyone registered it is skipped: a new
   * customer must start with an empty sub-account.
   */
  async create(input: { label?: string | null; externalRef?: string | null }): Promise<Customer> {
    return withTransaction(this.pool, async (client) => {
      if (input.externalRef) {
        const existing = await client.query("select 1 from customers where external_ref = $1", [input.externalRef]);
        if (existing.rowCount) throw conflict("duplicate_external_ref", "a customer with this externalRef exists");
      }
      for (;;) {
        const next = await client.query<{ id: string }>("select nextval('customer_sub_id_seq')::text as id");
        const subId = next.rows[0]!.id;
        const used = await client.query("select 1 from postings where account = $1 limit 1", [`sub:${subId}`]);
        if (used.rowCount) continue;
        const row = await client.query<CustomerRow>(
          "insert into customers (sub_id, label, external_ref) values ($1, $2, $3) returning *",
          [subId, input.label ?? null, input.externalRef ?? null],
        );
        return this.toCustomer(row.rows[0]!);
      }
    });
  }

  async get(subId: bigint): Promise<Customer> {
    const row = await this.pool.query<CustomerRow>("select * from customers where sub_id = $1", [subId.toString()]);
    if (!row.rows[0]) throw notFound(`customer ${subId}`);
    return this.toCustomer(row.rows[0]);
  }

  async find(subId: bigint): Promise<Customer | null> {
    const row = await this.pool.query<CustomerRow>("select * from customers where sub_id = $1", [subId.toString()]);
    return row.rows[0] ? this.toCustomer(row.rows[0]) : null;
  }

  async list(limit: number, offset: number, search?: string): Promise<{ customers: (Customer & { balances: Balance[] })[]; total: number }> {
    const where = search ? "where label ilike $3 or external_ref ilike $3 or sub_id::text = $4" : "";
    const params: unknown[] = [limit, offset];
    if (search) params.push(`%${search}%`, search);
    const rows = await this.pool.query<CustomerRow>(
      `select * from customers ${where} order by sub_id desc limit $1 offset $2`,
      params,
    );
    const count = await this.pool.query<{ n: string }>(
      `select count(*)::text as n from customers ${search ? "where label ilike $1 or external_ref ilike $1 or sub_id::text = $2" : ""}`,
      search ? [`%${search}%`, search] : [],
    );
    const ids = rows.rows.map((r) => r.sub_id);
    const balances = await this.balancesFor(ids);
    return {
      customers: rows.rows.map((r) => ({ ...this.toCustomer(r), balances: balances.get(r.sub_id) ?? [] })),
      total: Number(count.rows[0]!.n),
    };
  }

  /** Ledger balances per token for each of `subIds`. */
  async balancesFor(subIds: string[]): Promise<Map<string, Balance[]>> {
    const out = new Map<string, Balance[]>();
    if (subIds.length === 0) return out;
    const rows = await this.pool.query<{ account: string; token: string; balance: string }>(
      `select account, token, (-sum(amount))::text as balance
         from postings
        where account = any($1)
        group by account, token
        order by token`,
      [subIds.map((id) => `sub:${id}`)],
    );
    for (const row of rows.rows) {
      const id = row.account.slice(4);
      const list = out.get(id) ?? [];
      list.push({ token: row.token, balance: row.balance });
      out.set(id, list);
    }
    return out;
  }

  /**
   * Sub-accounts that hold funds but belong to no registered customer:
   * deposits to a `W…` address with an id that was never handed out. They
   * need attention (refund, or a book transfer to the right customer).
   */
  async unregistered(): Promise<{ subId: string; depositAddress: string; balances: Balance[] }[]> {
    const rows = await this.pool.query<{ account: string; token: string; balance: string }>(
      `select p.account, p.token, (-sum(p.amount))::text as balance
         from postings p
        where p.account like 'sub:%'
          and p.account <> 'sub:0'
          and not exists (select 1 from customers c where 'sub:' || c.sub_id::text = p.account)
        group by p.account, p.token
       having sum(p.amount) <> 0
        order by p.account`,
    );
    const bySub = new Map<string, Balance[]>();
    for (const row of rows.rows) {
      const id = row.account.slice(4);
      const list = bySub.get(id) ?? [];
      list.push({ token: row.token, balance: row.balance });
      bySub.set(id, list);
    }
    return [...bySub.entries()].map(([subId, balances]) => ({
      subId,
      depositAddress: customerAddress(this.omnibus, BigInt(subId)),
      balances,
    }));
  }

  async count(): Promise<number> {
    const result = await this.pool.query<{ n: string }>("select count(*)::text as n from customers");
    return Number(result.rows[0]!.n);
  }

  private toCustomer(row: CustomerRow): Customer {
    return {
      subId: row.sub_id,
      label: row.label,
      externalRef: row.external_ref,
      depositAddress: customerAddress(this.omnibus, BigInt(row.sub_id)),
      createdAt: row.created_at.toISOString(),
    };
  }
}

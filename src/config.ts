import { Networks } from "@stellar/stellar-sdk";
import { z } from "zod";

const contractId = z.string().regex(/^C[A-Z2-7]{55}$/, "must be a C… contract address");
const secretKey = z.string().regex(/^S[A-Z2-7]{55}$/, "must be an S… secret key");

const commaList = (item: z.ZodString) =>
  z
    .string()
    .transform((s) => s.split(",").map((part) => part.trim()).filter(Boolean))
    .pipe(z.array(item));

const baseSchema = z.object({
  DATABASE_URL: z.string().min(1),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().positive().default(4000),
  API_KEY: z.string().min(16, "use at least 16 characters"),

  STELLAR_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  STELLAR_RPC_URL: z.string().url(),
  OMNIBUS_CONTRACT_ID: contractId,
  /** Token contracts whose deposits to the omnibus account are indexed (1–5). */
  WATCH_TOKENS: commaList(contractId).pipe(z.array(contractId).min(1).max(5)),
  /** First ledger to index: the omnibus account's deployment ledger. */
  START_LEDGER: z.coerce.number().int().positive(),

  /** Pays transaction fees. Holds no customer funds. */
  FEE_PAYER_SECRET: secretKey,
  /** Operator keys that sign payouts (as many as the operator threshold). */
  OPERATOR_SECRETS: commaList(secretKey).pipe(z.array(secretKey).min(1)),
  /** Admin keys, used only by the admin CLI. */
  ADMIN_SECRETS: commaList(secretKey).optional(),

  WEBHOOK_URL: z
    .string()
    .url()
    .refine((u) => /^https?:\/\//.test(u), "must be an http(s) URL")
    .optional(),
  WEBHOOK_SECRET: z.string().min(16).optional(),

  INDEXER_POLL_MS: z.coerce.number().int().positive().default(4000),
  RECONCILE_EVERY_MS: z.coerce.number().int().positive().default(60000),
  WEBHOOK_POLL_MS: z.coerce.number().int().positive().default(3000),
});

/**
 * Rules that involve more than one variable. A half-configured webhook would
 * otherwise turn notifications off without saying so, and a mainnet webhook
 * over plain http would send customer events in the clear.
 */
const schema = baseSchema.superRefine((env, ctx) => {
  if (Boolean(env.WEBHOOK_URL) !== Boolean(env.WEBHOOK_SECRET)) {
    ctx.addIssue({
      code: "custom",
      path: [env.WEBHOOK_URL ? "WEBHOOK_SECRET" : "WEBHOOK_URL"],
      message: "set WEBHOOK_URL and WEBHOOK_SECRET together, or neither",
    });
  }
  if (env.STELLAR_NETWORK === "mainnet" && env.WEBHOOK_URL && !env.WEBHOOK_URL.startsWith("https://")) {
    ctx.addIssue({ code: "custom", path: ["WEBHOOK_URL"], message: "must use https on mainnet" });
  }
});

export type Config = z.infer<typeof schema> & { networkPassphrase: string };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  const config = parsed.data;
  return {
    ...config,
    networkPassphrase:
      config.STELLAR_NETWORK === "mainnet" ? Networks.PUBLIC : Networks.TESTNET,
  };
}

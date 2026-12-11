/**
 * A tiny webhook receiver for trying the notifications locally. It verifies
 * each request's signature and prints what it got.
 *
 *   WEBHOOK_SECRET=<same secret as the backend> npm run demo:webhook
 *
 * Then set WEBHOOK_URL=http://localhost:9000/ in the backend's .env.
 */
import { createServer } from "node:http";

import { verifySignature } from "../src/webhooks/verify.js";

const secret = process.env.WEBHOOK_SECRET;
if (!secret) {
  console.error("Set WEBHOOK_SECRET to the same value the backend uses.");
  process.exit(1);
}
const port = Number(process.env.RECEIVER_PORT ?? 9000);

createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const header = request.headers["muxbook-signature"];
    const check = verifySignature(secret, body, Array.isArray(header) ? header[0] : header);
    if (check !== "ok") {
      console.log(`rejected (${check})`);
      response.writeHead(401).end();
      return;
    }
    const { id, type, data } = JSON.parse(body) as { id: string; type: string; data: unknown };
    console.log(`#${id} ${type}`, JSON.stringify(data));
    response.writeHead(204).end();
  });
}).listen(port, "127.0.0.1", () => console.log(`webhook receiver on http://127.0.0.1:${port}/`));

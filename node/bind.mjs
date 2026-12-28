// Deterministic bind-by-receipt generator for Vanguard Event Arb (predicted-predictions-week-01).
// Places one resting far-below-touch BTC-USD limit buy ($1.00, qty 0.0001, GTC) carrying
// the RFC 4648 base32 bind nonce mf1:<40-char> so out_of_class_fills remains strictly 0.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const RFC4648_LOWER = 'abcdefghijklmnopqrstuvwxyz234567';
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

export function encodeBase32Lower(buf) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < buf.length; i++) {
    acc = (acc << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += RFC4648_LOWER[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += RFC4648_LOWER[(acc << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(competitionSlug, makefunAccountId, agentId) {
  const msg = `makefun predicted bind v1\n${competitionSlug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(msg, 'utf8').digest();
  const nonce = `mf1:${encodeBase32Lower(digest).slice(0, 40)}`;
  if (!NONCE_RE.test(nonce)) {
    throw new Error(`Computed malformed bind nonce: ${nonce}`);
  }
  return nonce;
}

export function validateBindPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (typeof payload.handle !== 'string' || payload.handle.length === 0) return false;
  if (!NONCE_RE.test(payload.order?.client_order_id ?? '')) return false;
  if (payload.order?.client_order_id !== payload.receipt?.client_order_id) return false;
  if (typeof payload.receipt?.signature !== 'string' || payload.receipt.signature.length < 16) return false;
  return true;
}

function requireEnv(keys) {
  for (const k of keys) {
    const v = process.env[k]?.trim();
    if (v) return v;
  }
  throw new Error(`Missing required env var: ${keys.join(' | ')}`);
}

async function runBind() {
  const apiUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requireEnv(['CT_API_KEY']);
  const accountId = requireEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requireEnv(['PREDICTED_AGENT_ID']);
  const handle = requireEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  const body = {
    client_order_id: nonce,
    symbol: process.env.BIND_SYMBOL?.trim() || 'BTC-USD',
    asset_class: process.env.BIND_ASSET_CLASS?.trim() || 'crypto',
    side: 'buy',
    type: 'limit',
    qty: process.env.BIND_QTY?.trim() || '0.0001',
    limit_price: process.env.BIND_LIMIT_PRICE?.trim() || '1',
    time_in_force: process.env.BIND_TIME_IN_FORCE?.trim() || 'gtc',
  };

  const res = await fetch(`${apiUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(25_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`POST /v1/orders failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const accepted = JSON.parse(text);
  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  if (!validateBindPayload(payload)) {
    throw new Error('Bind response failed local structural validation');
  }
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Bound @${handle} (${nonce}) -> order ${accepted.receipt.order_id} written to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runBind().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

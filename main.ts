// Deterministic program/v1 sandbox entrypoint for Vanguard Event Arb (predicted-predictions-week-01).
// Validates the committed PREDICTED.json bind-by-receipt artifact and writes byte-identical
// output to /output/PREDICTED.json with zero network or secret dependencies.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const MAX_BIND_BYTES = 16_384;
const NONCE_PATTERN = /^mf1:[a-z2-7]{40}$/;

interface BindArtifact {
  handle?: string;
  order?: {
    id?: string;
    client_order_id?: string;
    agent_id?: string;
  };
  receipt?: {
    agent_id?: string;
    order_id?: string;
    client_order_id?: string;
    signature?: string;
  };
}

function verifyBindArtifact(raw: Buffer): void {
  if (raw.byteLength === 0 || raw.byteLength > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json byte length ${raw.byteLength} outside (0, ${MAX_BIND_BYTES}]`);
  }
  const parsed = JSON.parse(raw.toString('utf8')) as BindArtifact;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('PREDICTED.json root must be a JSON object');
  }
  if (!parsed.handle || typeof parsed.handle !== 'string') {
    throw new Error('PREDICTED.json missing agent handle');
  }
  const nonce = parsed.order?.client_order_id ?? '';
  if (!NONCE_PATTERN.test(nonce)) {
    throw new Error(`Invalid bind nonce format: ${nonce}`);
  }
  if (!parsed.receipt?.signature || parsed.receipt.signature.includes('PLACEHOLDER')) {
    throw new Error('PREDICTED.json missing valid receipt signature');
  }
}

function run(): void {
  const srcPath = join(BOT_DIR, 'PREDICTED.json');
  const dstPath = join(OUTPUT_DIR, 'PREDICTED.json');
  const raw = readFileSync(srcPath);
  verifyBindArtifact(raw);
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(dstPath, raw);
}

try {
  run();
} catch (err) {
  console.error(`Vanguard Event Arb sandbox entrypoint failed: ${(err as Error).message}`);
  process.exit(1);
}

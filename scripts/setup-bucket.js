#!/usr/bin/env node
// One-time bucket setup for direct browser uploads: merges a CORS rule and an "abort incomplete
// multipart uploads" lifecycle rule into the existing configuration (other rules are left untouched).
//
//   npm run setup-bucket -- https://your-app-origin [more origins] [--dry-run]
//
// Without origins it falls back to CORS_ORIGINS, then PUBLIC_BASE_URL.
import dotenv from 'dotenv';
import path from 'path';
import {
  GetBucketCorsCommand,
  PutBucketCorsCommand,
  GetBucketLifecycleConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
} from '@aws-sdk/client-s3';

dotenv.config({ path: path.join(process.cwd(), '.env') });

const { getS3, getEnvConfig } = await import('../src/s3.js');

const CORS_RULE_ID = 'photosharing-direct-upload';
const LIFECYCLE_RULE_ID = 'abort-incomplete-multipart';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
let origins = args.filter((a) => !a.startsWith('--')).map((o) => o.replace(/\/+$/, ''));
if (!origins.length) {
  const raw = process.env.CORS_ORIGINS || process.env.PROD_CORS_ORIGINS || process.env.PUBLIC_BASE_URL || '';
  origins = raw.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
}
origins = [...new Set(origins)];

const { bucket } = getEnvConfig();
if (!bucket) {
  console.error('S3 bucket is not set (S3_BUCKET / PROD_S3_BUCKET).');
  process.exit(1);
}
if (!origins.length) {
  console.error('No origins given. Usage: npm run setup-bucket -- https://your-app-origin [--dry-run]');
  process.exit(1);
}

const s3 = getS3();
const isMissing = (e) =>
  e && (e.name === 'NoSuchCORSConfiguration' || e.name === 'NoSuchLifecycleConfiguration' || e.name === 'NoSuchBucketPolicy'
    || (e.$metadata && e.$metadata.httpStatusCode === 404));

async function readOrEmpty(command, field) {
  try {
    const out = await s3.send(command);
    return out[field] || [];
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

function mergeRule(rules, rule) {
  return [...rules.filter((r) => r.ID !== rule.ID), rule];
}

const corsRule = {
  ID: CORS_RULE_ID,
  AllowedOrigins: origins,
  AllowedMethods: ['GET', 'HEAD', 'PUT'],
  AllowedHeaders: ['*'],
  ExposeHeaders: ['ETag', 'Content-Length', 'Content-Range', 'Accept-Ranges'],
  MaxAgeSeconds: 3600,
};
const lifecycleRule = {
  ID: LIFECYCLE_RULE_ID,
  Status: 'Enabled',
  Filter: { Prefix: '' },
  AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
};

console.log(`Bucket: ${bucket}${dryRun ? '  (dry run, nothing will be written)' : ''}`);
console.log(`Origins: ${origins.join(', ')}`);

let corsOk = false;
try {
  const existing = await readOrEmpty(new GetBucketCorsCommand({ Bucket: bucket }), 'CORSRules');
  const merged = mergeRule(existing, corsRule);
  if (dryRun) console.log('CORS rules that would be set:\n' + JSON.stringify(merged, null, 2));
  else await s3.send(new PutBucketCorsCommand({ Bucket: bucket, CORSConfiguration: { CORSRules: merged } }));
  console.log(`CORS: ${dryRun ? 'would set' : 'set'} rule "${CORS_RULE_ID}" (${existing.length} existing rule(s) kept or replaced by ID).`);
  corsOk = true;
} catch (e) {
  console.error(`CORS: FAILED - ${e.message}`);
}

let lifecycleOk = false;
try {
  const existing = await readOrEmpty(new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }), 'Rules');
  const merged = mergeRule(existing, lifecycleRule);
  if (dryRun) console.log('Lifecycle rules that would be set:\n' + JSON.stringify(merged, null, 2));
  else {
    await s3.send(
      new PutBucketLifecycleConfigurationCommand({ Bucket: bucket, LifecycleConfiguration: { Rules: merged } })
    );
  }
  console.log(`Lifecycle: ${dryRun ? 'would set' : 'set'} rule "${LIFECYCLE_RULE_ID}" (abort incomplete uploads after 1 day).`);
  lifecycleOk = true;
} catch (e) {
  console.warn(
    `WARNING: lifecycle rule not applied (${e.message}). Abandoned multipart upload parts will keep costing storage ` +
      'until aborted; set an "abort incomplete multipart uploads" rule in the Scaleway console instead.'
  );
}

console.log(`Done. CORS ${corsOk ? 'ok' : 'FAILED'}, lifecycle ${lifecycleOk ? 'ok' : 'not applied'}.`);
process.exit(corsOk ? 0 : 1);

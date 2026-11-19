import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROD_S3_BUCKET = 'test-photos';
process.env.PROD_S3_ACCESS_KEY_ID = 'test-key';
process.env.PROD_S3_SECRET_ACCESS_KEY = 'test-secret';

const { signPutUrl, signUploadPartUrl } = await import('../src/s3.js');

// AWS SDK >= 3.729 would otherwise bake the CRC32 of an EMPTY body into presigned URLs
// (x-amz-checksum-crc32=AAAAAA==), so every real browser upload would be rejected by the bucket.
test('presigned upload URLs carry no default checksum', async () => {
  const put = await signPutUrl('album/clip.mov', 'video/quicktime');
  const part = await signUploadPartUrl('album/clip.mov', 'upload-id', 2);
  for (const url of [put, part]) {
    assert.doesNotMatch(url, /x-amz-checksum/i);
    assert.doesNotMatch(url, /x-amz-sdk-checksum-algorithm/i);
  }
});

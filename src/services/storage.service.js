/**
 * Storage abstraction for file uploads.
 *
 * All S3 settings come from .env — swap bucket/account without code changes.
 *
 * Required:
 *   AWS_S3_BUCKET, AWS_S3_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
 * Optional:
 *   AWS_S3_ENDPOINT   — MinIO / Spaces / custom endpoint
 *   AWS_S3_CDN_URL    — CloudFront (or other CDN) base URL
 *   AWS_S3_PUBLIC_READ — "true" if objects are publicly readable (skip signing)
 *   AWS_S3_SIGNED_URL_EXPIRES — seconds for signed GET URLs (default 604800 = 7d)
 */

const path = require('path');
const crypto = require('crypto');
const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  GetBucketLocationCommand,
  HeadBucketCommand,
} = require('@aws-sdk/client-s3');
const {getSignedUrl} = require('@aws-sdk/s3-request-presigner');
const {config} = require('../config');

let s3Client = null;
// Set when AWS reports the bucket lives in a different region than AWS_S3_REGION.
let detectedRegion = null;

function getS3Client() {
  if (s3Client) return s3Client;

  const clientConfig = {
    region: detectedRegion || config.s3Region,
  };

  if (config.s3AccessKeyId && config.s3SecretAccessKey) {
    clientConfig.credentials = {
      accessKeyId: config.s3AccessKeyId,
      secretAccessKey: config.s3SecretAccessKey,
    };
  }

  if (config.s3Endpoint) {
    clientConfig.endpoint = config.s3Endpoint;
    clientConfig.forcePathStyle = true;
  }

  s3Client = new S3Client(clientConfig);
  return s3Client;
}

function isWrongEndpointError(err) {
  const msg = String(err?.message || '');
  return (
    err?.name === 'PermanentRedirect' ||
    err?.$metadata?.httpStatusCode === 301 ||
    /must be addressed using the specified endpoint/i.test(msg)
  );
}

/**
 * Finds the bucket's region. HeadBucket answers with the real region in the
 * x-amz-bucket-region header, even when the request went to the wrong region,
 * and needs only s3:ListBucket-level access.
 */
async function lookupBucketRegion() {
  const locator = new S3Client({
    region: 'us-east-1',
    credentials: config.s3AccessKeyId && config.s3SecretAccessKey
      ? {accessKeyId: config.s3AccessKeyId, secretAccessKey: config.s3SecretAccessKey}
      : undefined,
  });
  try {
    await locator.send(new HeadBucketCommand({Bucket: config.s3Bucket}));
    return 'us-east-1';
  } catch (e) {
    const header = e?.$response?.headers?.['x-amz-bucket-region'];
    if (header) return header;
    try {
      const loc = await locator.send(new GetBucketLocationCommand({Bucket: config.s3Bucket}));
      return loc.LocationConstraint || 'us-east-1';
    } catch {
      return null;
    }
  }
}

/**
 * Sends a command. If AWS says the bucket must be reached through another
 * endpoint (wrong AWS_S3_REGION), looks up the bucket's real region, switches
 * the client to it and retries once.
 */
async function sendS3(makeCommand) {
  try {
    return await getS3Client().send(makeCommand());
  } catch (err) {
    if (!isWrongEndpointError(err)) throw err;
    const current = detectedRegion || config.s3Region;
    const region = await lookupBucketRegion();
    if (!region || region === current) throw err;
    console.warn(
      `[storage] bucket "${config.s3Bucket}" is in ${region}, not ${current}. ` +
        `Set AWS_S3_REGION=${region} in the server env.`,
    );
    detectedRegion = region;
    s3Client = null;
    return getS3Client().send(makeCommand());
  }
}

function generateKey(folder, originalName) {
  const ext = path.extname(originalName || '').toLowerCase() || '.jpg';
  const hash = crypto.randomBytes(12).toString('hex');
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '/');
  return `${folder}/${date}/${hash}${ext}`;
}

/** Stable (unsigned) object URL — stored in DB, not for browser fetch on private buckets. */
function publicUrl(key) {
  if (config.s3CdnUrl) {
    return `${config.s3CdnUrl.replace(/\/$/, '')}/${key}`;
  }
  if (config.s3Endpoint) {
    return `${config.s3Endpoint.replace(/\/$/, '')}/${config.s3Bucket}/${key}`;
  }
  return `https://${config.s3Bucket}.s3.${config.s3Region}.amazonaws.com/${key}`;
}

/**
 * Extract S3 object key from a key, permanent URL, or signed URL.
 */
function extractKey(urlOrKey) {
  if (!urlOrKey || typeof urlOrKey !== 'string') return null;
  const value = urlOrKey.trim();
  if (!value) return null;

  if (!/^https?:\/\//i.test(value)) {
    return value.replace(/^\//, '');
  }

  try {
    const parsed = new URL(value);
    let key = decodeURIComponent(parsed.pathname.replace(/^\//, ''));

    // Path-style: /bucket/key...
    if (config.s3Bucket && key.startsWith(`${config.s3Bucket}/`)) {
      key = key.slice(config.s3Bucket.length + 1);
    }

    return key || null;
  } catch {
    return null;
  }
}

/** Normalize any uploaded/signed URL into a stable storage URL for MongoDB. */
function toStorageUrl(urlOrKey) {
  const key = extractKey(urlOrKey);
  if (!key) return urlOrKey;
  return publicUrl(key);
}

/**
 * Browser-usable URL. Uses CDN as-is, or public URL if AWS_S3_PUBLIC_READ=true,
 * otherwise a pre-signed GET URL (private buckets).
 */
async function toAccessUrl(urlOrKey, expiresInSeconds = config.s3SignedUrlExpires) {
  if (!urlOrKey) return urlOrKey;

  if (config.s3CdnUrl && String(urlOrKey).startsWith(config.s3CdnUrl)) {
    return urlOrKey;
  }

  const key = extractKey(urlOrKey);
  if (!key) return urlOrKey;

  if (config.s3PublicRead) {
    return publicUrl(key);
  }

  if (!config.s3Bucket) return publicUrl(key);

  // Never hit the default AWS credential chain — it can hang for ~minutes on
  // EC2/IMDS lookups when keys are missing on the live host.
  if (!config.s3AccessKeyId || !config.s3SecretAccessKey) {
    return publicUrl(key);
  }

  try {
    return await Promise.race([
      getSignedDownloadUrl(key, expiresInSeconds),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('sign_timeout')), 2500),
      ),
    ]);
  } catch {
    return publicUrl(key);
  }
}

async function mapAccessUrls(urls) {
  if (!Array.isArray(urls)) return [];
  const settled = await Promise.allSettled(urls.map(url => toAccessUrl(url)));
  return settled.map((result, index) =>
    result.status === 'fulfilled' ? result.value : urls[index] || '',
  );
}

/**
 * Upload a file buffer to S3.
 * Returns a signed `url` safe for immediate <img> display on private buckets.
 */
async function uploadFile({buffer, originalName, mimeType, folder}) {
  if (!config.s3Bucket) {
    throw new Error('AWS_S3_BUCKET is not configured. Set it in .env');
  }

  const key = generateKey(folder, originalName);

  const putInput = {
    Bucket: config.s3Bucket,
    Key: key,
    Body: buffer,
    ContentType: mimeType,
    CacheControl: 'max-age=31536000',
  };

  // Only works if the bucket allows ACLs (often blocked). Prefer signed URLs.
  if (config.s3PublicRead) {
    putInput.ACL = 'public-read';
  }

  await sendS3(() => new PutObjectCommand(putInput));

  const storageUrl = publicUrl(key);
  const accessUrl = await toAccessUrl(key);

  return {
    key,
    url: accessUrl,
    storageUrl,
    size: buffer.length,
  };
}

async function deleteFile(key) {
  if (!key || !config.s3Bucket) return;
  await sendS3(() => new DeleteObjectCommand({
    Bucket: config.s3Bucket,
    Key: key,
  }));
}

/** Read object bytes from S3 (for Rekognition, etc.). */
async function getObjectBuffer(urlOrKey) {
  const key = extractKey(urlOrKey);
  if (!key || !config.s3Bucket) {
    throw new Error('Invalid storage key for download.');
  }
  const response = await sendS3(() => new GetObjectCommand({
    Bucket: config.s3Bucket,
    Key: key,
  }));
  const bytes = await response.Body.transformToByteArray();
  return Buffer.from(bytes);
}

async function getSignedDownloadUrl(key, expiresInSeconds = config.s3SignedUrlExpires) {
  const client = getS3Client();
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: config.s3Bucket,
      Key: key,
    }),
    {expiresIn: expiresInSeconds},
  );
}

function isStorageConfigured() {
  return Boolean(config.s3Bucket && config.s3Region);
}

module.exports = {
  uploadFile,
  deleteFile,
  getObjectBuffer,
  getSignedDownloadUrl,
  publicUrl,
  extractKey,
  toStorageUrl,
  toAccessUrl,
  mapAccessUrls,
  isStorageConfigured,
};

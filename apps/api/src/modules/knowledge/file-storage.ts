import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

/**
 * Where uploaded files are kept. Production: S3 (FILES_BUCKET, AWS_REGION; server-side encryption,
 * with FILES_KMS_KEY_ID for a customer-managed KMS key, otherwise S3-managed keys). Local development
 * only: a folder (FILES_LOCAL_DIR), refused when NODE_ENV is production. Replaced in tests.
 */
export type FileStore = {
  put: (key: string, bytes: Buffer, contentType: string) => Promise<void>;
  get: (key: string) => Promise<Buffer>;
  remove: (key: string) => Promise<void>;
};

export class FileStoreUnavailable extends Error {}

function s3Store(bucket: string): FileStore {
  const client = new S3Client({ region: process.env.AWS_REGION ?? "ap-south-1" });
  const kms = process.env.FILES_KMS_KEY_ID;
  return {
    async put(key, bytes, contentType) {
      await client.send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: bytes, ContentType: contentType, ContentLength: bytes.length,
        ...(kms ? { ServerSideEncryption: "aws:kms", SSEKMSKeyId: kms } : { ServerSideEncryption: "AES256" }),
      }));
    },
    async get(key) {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!out.Body) throw new Error("Empty object");
      return Buffer.from(await out.Body.transformToByteArray());
    },
    async remove(key) { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })); },
  };
}

function diskStore(root: string): FileStore {
  const base = resolve(root);
  const path = (key: string) => {
    const full = resolve(join(base, key));
    if (!full.startsWith(base + sep)) throw new Error("Bad storage key");
    return full;
  };
  return {
    async put(key, bytes) { const p = path(key); await mkdir(dirname(p), { recursive: true }); await writeFile(p, bytes); },
    async get(key) { return readFile(path(key)); },
    async remove(key) { await rm(path(key), { force: true }); },
  };
}

let override: FileStore | null = null;
let configured: FileStore | null = null;
export function useFileStore(store: FileStore | null) { override = store; }

/** The store in use, or FileStoreUnavailable when none is set up on this server. */
export function fileStore(): FileStore {
  if (override) return override;
  if (configured) return configured;
  if (process.env.FILES_BUCKET) return (configured = s3Store(process.env.FILES_BUCKET));
  if (process.env.FILES_LOCAL_DIR && process.env.NODE_ENV !== "production") return (configured = diskStore(process.env.FILES_LOCAL_DIR));
  throw new FileStoreUnavailable("File storage isn't set up on this server");
}

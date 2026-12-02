import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import mongoose from 'mongoose';

const APK_MIME = 'application/vnd.android.package-archive';

/**
 * Wait briefly for an in-flight Mongoose connection during Cloud Run cold starts
 * and return the shared GridFSBucket used to persist APK binaries across instances.
 */
export async function getApksGridFSBucket(): Promise<mongoose.mongo.GridFSBucket | null> {
  if (mongoose.connection.readyState === 2) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10000);
      mongoose.connection.once('connected', () => {
        clearTimeout(timer);
        resolve();
      });
      mongoose.connection.once('error', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return null;
  }

  return new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'apks' });
}

/**
 * Persist a verified local APK binary into MongoDB GridFS and confirm the stored
 * byte length matches before any temporary GitHub build asset is deleted.
 */
export async function saveApkToGridFS(
  filename: string,
  localFilePath: string,
  expectedSizeBytes: number
): Promise<{ storedInGridFS: boolean; gridFsId?: string }> {
  const bucket = await getApksGridFSBucket();
  if (!bucket) {
    console.warn('[StorageEngine] MongoDB GridFS unavailable; relying on local apks/ disk only.');
    return { storedInGridFS: false };
  }

  // Remove any prior GridFS entries with the same filename to avoid duplicates
  const existing = await bucket.find({ filename }).toArray();
  for (const doc of existing) {
    await bucket.delete(doc._id).catch(() => {});
  }

  const uploadStream = bucket.openUploadStream(filename, {
    metadata: {
      contentType: APK_MIME,
      sizeBytes: expectedSizeBytes,
      uploadedAt: new Date().toISOString()
    }
  });

  await new Promise<void>((resolve, reject) => {
    const readStream = fs.createReadStream(localFilePath);
    readStream.on('error', reject);
    uploadStream.on('error', reject);
    uploadStream.on('finish', () => resolve());
    readStream.pipe(uploadStream);
  });

  // Strict verification readback from GridFS metadata
  const verifiedDocs = await bucket.find({ _id: uploadStream.id }).toArray();
  const doc = verifiedDocs[0];
  if (!doc || doc.length !== expectedSizeBytes) {
    await bucket.delete(uploadStream.id).catch(() => {});
    throw new Error(
      `GridFS verification mismatch for ${filename}: expected ${expectedSizeBytes} bytes, got ${doc?.length ?? 0}`
    );
  }

  console.log(
    `[StorageEngine] ☁️ Verified persistent APK in MongoDB GridFS: ${filename} (${(doc.length / 1024 / 1024).toFixed(2)} MB)`
  );
  return { storedInGridFS: true, gridFsId: String(uploadStream.id) };
}

/**
 * Stream an APK binary directly from MongoDB GridFS to an Express response
 * and warm the local instance disk cache asynchronously when possible.
 */
export async function streamApkFromGridFS(
  filename: string,
  res: any,
  cleanDownloadName: string,
  cacheLocalPath?: string
): Promise<boolean> {
  const bucket = await getApksGridFSBucket();
  if (!bucket) return false;

  const docs = await bucket.find({ filename }).sort({ uploadDate: -1 }).limit(1).toArray();
  const doc = docs[0];
  if (!doc) return false;

  res.setHeader('Content-Type', APK_MIME);
  res.setHeader('Content-Disposition', `attachment; filename="${cleanDownloadName}"`);
  if (typeof doc.length === 'number' && doc.length > 0) {
    res.setHeader('Content-Length', String(doc.length));
  }

  await new Promise<void>((resolve, reject) => {
    const downloadStream = bucket.openDownloadStream(doc._id);
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };

    downloadStream.on('data', (chunk: Buffer) => {
      if (cacheLocalPath) chunks.push(chunk);
    });
    downloadStream.on('error', (err) => finish(err));
    res.on('close', () => finish());
    downloadStream.on('end', () => {
      if (cacheLocalPath && chunks.length > 0) {
        const tmp = `${cacheLocalPath}.cache_${Date.now()}`;
        fsp.mkdir(path.dirname(cacheLocalPath), { recursive: true })
          .then(() => fsp.writeFile(tmp, Buffer.concat(chunks)))
          .then(() => fsp.rename(tmp, cacheLocalPath))
          .catch(() => {});
      }
      finish();
    });

    downloadStream.pipe(res);
  });

  return true;
}

/**
 * Permanently remove an APK binary from MongoDB GridFS by filename.
 */
export async function deleteApkFromGridFS(filename: string): Promise<number> {
  const bucket = await getApksGridFSBucket();
  if (!bucket || !filename) return 0;

  const docs = await bucket.find({ filename }).toArray();
  let deleted = 0;
  for (const doc of docs) {
    await bucket.delete(doc._id).catch(() => {});
    deleted++;
  }
  if (deleted > 0) {
    console.log(`[StorageEngine] 🗑️ Removed ${deleted} GridFS APK object(s) for "${filename}"`);
  }
  return deleted;
}

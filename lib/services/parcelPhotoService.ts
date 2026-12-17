import { supabaseAdmin } from "../supabaseServer";
import { DOCUMENTS_BUCKET } from "../documents";
import {
  PARCEL_PHOTO_MAX,
  PARCEL_PHOTO_MAX_BYTES,
  PARCEL_PHOTO_MIME,
  PARCEL_PHOTO_MIN,
} from "../parcelPhotos";

/** Shape of each entry in the p_photos argument of the *_with_photos_atomic RPCs. */
export interface ParcelPhotoRecord {
  storage_path: string;
  file_name: string;
  file_size: number;
  mime_type: string;
}

export type PhotoSubmission =
  { ok: true; payload: Record<string, unknown>; photos: File[] } | { ok: false; error: string };

const REQUIRED_MESSAGE = `At least ${PARCEL_PHOTO_MIN} parcel photo is required`;

async function isJpeg(file: File): Promise<boolean> {
  const header = new Uint8Array(await file.slice(0, 3).arrayBuffer());
  return header.length === 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
}

/**
 * Reads a multipart submission made of a JSON `payload` field and `photos`
 * files, and validates the photos. Anything else is rejected, so a submission
 * can never be processed without its parcel photos.
 */
export async function readPhotoSubmission(req: Request): Promise<PhotoSubmission> {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("multipart/form-data")) {
    return { ok: false, error: REQUIRED_MESSAGE };
  }

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return { ok: false, error: "Invalid form data" };
  }

  const rawPayload = formData.get("payload");
  if (typeof rawPayload !== "string") {
    return { ok: false, error: "payload is required" };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawPayload);
  } catch {
    return { ok: false, error: "payload must be valid JSON" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "payload must be a JSON object" };
  }

  const photos = formData.getAll("photos").filter((v): v is File => typeof v !== "string");
  if (photos.length < PARCEL_PHOTO_MIN) {
    return { ok: false, error: REQUIRED_MESSAGE };
  }
  if (photos.length > PARCEL_PHOTO_MAX) {
    return { ok: false, error: `No more than ${PARCEL_PHOTO_MAX} parcel photos are allowed` };
  }

  for (const photo of photos) {
    if (photo.type !== PARCEL_PHOTO_MIME || !(await isJpeg(photo))) {
      return { ok: false, error: "Parcel photos must be JPEG images taken with the camera" };
    }
    if (photo.size > PARCEL_PHOTO_MAX_BYTES) {
      return {
        ok: false,
        error: `Each parcel photo must be ${PARCEL_PHOTO_MAX_BYTES / (1024 * 1024)} MB or smaller`,
      };
    }
  }

  return { ok: true, payload: payload as Record<string, unknown>, photos };
}

/** Best-effort removal of uploaded photos whose submission did not complete. */
export async function removeParcelPhotos(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const { error } = await supabaseAdmin.storage.from(DOCUMENTS_BUCKET).remove(paths);
  if (error) {
    console.error("Parcel photo cleanup error (orphaned files may remain):", error, paths);
  }
}

/**
 * Removes uploaded photos after the RPC reported an error, but only when the
 * database definitely rejected the submission (a 4xx response or a Postgres /
 * PostgREST error code, both of which mean the transaction rolled back).
 * With no response or a gateway error the transaction may have committed, so
 * the photos are kept: an orphaned file is harmless, missing evidence is not.
 */
export async function discardRejectedParcelPhotos(
  photos: ParcelPhotoRecord[],
  rpcError: { code?: string | null },
  status?: number,
): Promise<void> {
  const paths = photos.map((p) => p.storage_path);
  const rejected =
    (status !== undefined && status >= 400 && status < 500) ||
    /^([0-9A-Z]{5}|PGRST\d+)$/.test(rpcError.code ?? "");

  if (rejected) {
    await removeParcelPhotos(paths);
  } else {
    console.error("Submission outcome unknown; keeping uploaded parcel photos:", paths);
  }
}

/**
 * Uploads the photos and returns the metadata to pass to the RPC. If any upload
 * fails, the ones already stored are removed and the error is thrown.
 */
export async function uploadParcelPhotos(
  transactionType: "grn" | "return_request",
  photos: File[],
): Promise<ParcelPhotoRecord[]> {
  const uploaded: ParcelPhotoRecord[] = [];

  for (const [index, photo] of photos.entries()) {
    const storagePath = `${transactionType}/parcel-photos/${crypto.randomUUID()}.jpg`;
    const { error } = await supabaseAdmin.storage
      .from(DOCUMENTS_BUCKET)
      .upload(storagePath, Buffer.from(await photo.arrayBuffer()), {
        contentType: PARCEL_PHOTO_MIME,
        upsert: false,
      });

    if (error) {
      console.error("Parcel photo upload error:", error);
      await removeParcelPhotos(uploaded.map((p) => p.storage_path));
      throw new Error("Parcel photo upload failed");
    }

    uploaded.push({
      storage_path: storagePath,
      file_name: `parcel-photo-${index + 1}.jpg`,
      file_size: photo.size,
      mime_type: PARCEL_PHOTO_MIME,
    });
  }

  return uploaded;
}

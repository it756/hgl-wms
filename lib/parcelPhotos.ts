// Limits for the camera-captured parcel photos Unit Staff must attach to a GRN
// or return request. Migration 026 enforces the same count and MIME type.
export const PARCEL_PHOTO_MIN = 1;
export const PARCEL_PHOTO_MAX = 2;
export const PARCEL_PHOTO_MAX_BYTES = 2 * 1024 * 1024;
export const PARCEL_PHOTO_MIME = "image/jpeg";
export const PARCEL_PHOTO_LABEL = "Parcel photo";

export function isParcelPhotoLabel(label: string | null | undefined): boolean {
  return (label ?? "").trim().toLowerCase() === PARCEL_PHOTO_LABEL.toLowerCase();
}

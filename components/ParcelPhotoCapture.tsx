"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Camera, X } from "lucide-react";
import {
  PARCEL_PHOTO_MAX,
  PARCEL_PHOTO_MAX_BYTES,
  PARCEL_PHOTO_MIME,
  PARCEL_PHOTO_MIN,
} from "@/lib/parcelPhotos";

export interface CapturedParcelPhoto {
  file: File;
  previewUrl: string;
}

interface ParcelPhotoCaptureProps {
  photos: CapturedParcelPhoto[];
  onChange: (photos: CapturedParcelPhoto[]) => void;
  disabled?: boolean;
}

const MAX_EDGE_PX = 1600;
const JPEG_QUALITIES = [0.8, 0.6, 0.4];

function cameraErrorMessage(err: unknown): string {
  switch ((err as { name?: string } | null)?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Camera permission was denied. Allow camera access for this site in your browser settings, then try again.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No camera was found on this device. Parcel photos must be taken with a camera, so use a phone or another device that has one.";
    case "NotReadableError":
    case "AbortError":
      return "The camera is in use by another app or could not be started. Close other apps using the camera, then try again.";
    default:
      return "The camera could not be started. Try again.";
  }
}

// Draws the current frame scaled to MAX_EDGE_PX and encodes it as a JPEG under the size limit.
async function encodeFrame(video: HTMLVideoElement): Promise<Blob | null> {
  const scale = Math.min(1, MAX_EDGE_PX / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);

  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

  for (const quality of JPEG_QUALITIES) {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, PARCEL_PHOTO_MIME, quality),
    );
    if (blob && blob.type === PARCEL_PHOTO_MIME && blob.size <= PARCEL_PHOTO_MAX_BYTES) {
      return blob;
    }
  }
  return null;
}

/**
 * Captures parcel photos from the device camera. There is deliberately no file
 * input: photos can only come from the live camera stream.
 */
export default function ParcelPhotoCapture({
  photos,
  onChange,
  disabled = false,
}: ParcelPhotoCaptureProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const mountedRef = useRef(true);
  const createdUrlsRef = useRef<Set<string>>(new Set());

  const [cameraOn, setCameraOn] = useState(false);
  const [videoReady, setVideoReady] = useState(false);
  const [starting, setStarting] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setCameraOn(false);
    setVideoReady(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const createdUrls = createdUrlsRef.current;
    return () => {
      mountedRef.current = false;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      createdUrls.forEach((url) => URL.revokeObjectURL(url));
      createdUrls.clear();
    };
  }, []);

  // Release previews the parent has dropped (removed photo or reset after submit)
  useEffect(() => {
    const live = new Set(photos.map((p) => p.previewUrl));
    createdUrlsRef.current.forEach((url) => {
      if (!live.has(url)) {
        URL.revokeObjectURL(url);
        createdUrlsRef.current.delete(url);
      }
    });
  }, [photos]);

  useEffect(() => {
    const video = videoRef.current;
    if (!cameraOn || !video || !streamRef.current) return;
    video.srcObject = streamRef.current;
    video.play()?.catch(() => {});
  }, [cameraOn]);

  async function startCamera() {
    setError(null);

    // mediaDevices is undefined on insecure (non-HTTPS) origins
    if (!navigator.mediaDevices?.getUserMedia) {
      setError(
        "The camera is not available in this browser. Open the app over HTTPS in an up-to-date browser on a device with a camera.",
      );
      return;
    }

    setStarting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });

      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      stream.getVideoTracks().forEach((track) =>
        track.addEventListener("ended", () => {
          if (!mountedRef.current || streamRef.current !== stream) return;
          stopCamera();
          setError("The camera stopped. Open it again to continue.");
        }),
      );

      streamRef.current = stream;
      setCameraOn(true);
    } catch (err) {
      if (mountedRef.current) setError(cameraErrorMessage(err));
    } finally {
      if (mountedRef.current) setStarting(false);
    }
  }

  async function capturePhoto() {
    const video = videoRef.current;
    if (!video || !video.videoWidth || photos.length >= PARCEL_PHOTO_MAX) return;

    setCapturing(true);
    setError(null);
    try {
      const blob = await encodeFrame(video);
      if (!mountedRef.current) return;
      if (!blob) {
        setError("The photo could not be captured. Try again.");
        return;
      }

      const previewUrl = URL.createObjectURL(blob);
      createdUrlsRef.current.add(previewUrl);
      const file = new File([blob], `parcel-photo-${Date.now()}.jpg`, { type: PARCEL_PHOTO_MIME });

      const next = [...photos, { file, previewUrl }];
      onChange(next);
      if (next.length >= PARCEL_PHOTO_MAX) stopCamera();
    } finally {
      if (mountedRef.current) setCapturing(false);
    }
  }

  function removePhoto(previewUrl: string) {
    onChange(photos.filter((p) => p.previewUrl !== previewUrl));
  }

  const atMax = photos.length >= PARCEL_PHOTO_MAX;
  const hasEnough = photos.length >= PARCEL_PHOTO_MIN;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <p className="text-xs text-slate-500 font-semibold leading-normal">
          Take at least {PARCEL_PHOTO_MIN} photo of the parcel (up to {PARCEL_PHOTO_MAX}) with this
          device&apos;s camera. Photos cannot be uploaded from files or the gallery.
        </p>
        <span
          className={`shrink-0 text-[10px] font-bold px-2 py-0.5 rounded border uppercase tracking-widest leading-none ${
            hasEnough
              ? "bg-emerald-50 border-emerald-200 text-emerald-700"
              : "bg-amber-50 border-amber-200 text-amber-700"
          }`}
        >
          {photos.length} / {PARCEL_PHOTO_MAX}
        </span>
      </div>

      {photos.length > 0 && (
        <ul className="grid grid-cols-2 gap-3">
          {photos.map((photo, index) => (
            <li
              key={photo.previewUrl}
              className="relative rounded-lg overflow-hidden border border-slate-200 bg-slate-50"
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- local blob preview */}
              <img
                src={photo.previewUrl}
                alt={`Parcel photo ${index + 1}`}
                className="w-full h-32 object-cover"
              />
              <button
                type="button"
                onClick={() => removePhoto(photo.previewUrl)}
                disabled={disabled}
                aria-label={`Remove parcel photo ${index + 1}`}
                className="absolute top-1.5 right-1.5 p-1 rounded-full bg-white/90 border border-slate-200 text-slate-600 hover:text-rose-600 disabled:opacity-50 transition cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {cameraOn && (
        <div className="space-y-3">
          <div className="rounded-lg overflow-hidden bg-slate-900">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              onLoadedMetadata={() => setVideoReady(true)}
              className="w-full max-h-80 object-contain"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={capturePhoto}
              disabled={disabled || capturing || !videoReady}
              className="py-2 px-4 bg-primary hover:bg-primary/90 disabled:opacity-50 text-white text-xs font-black rounded-lg transition uppercase tracking-wider flex items-center gap-1.5 cursor-pointer"
            >
              <Camera className="w-4 h-4" />
              {capturing ? "Capturing…" : "Take photo"}
            </button>
            <button
              type="button"
              onClick={stopCamera}
              className="py-2 px-4 bg-white border border-slate-200 text-slate-600 hover:bg-slate-50 text-xs font-bold rounded-lg transition uppercase tracking-wider cursor-pointer"
            >
              Close camera
            </button>
          </div>
        </div>
      )}

      {!cameraOn && !atMax && (
        <button
          type="button"
          onClick={startCamera}
          disabled={disabled || starting}
          className="py-2 px-4 bg-primary hover:bg-primary/90 disabled:opacity-50 text-white text-xs font-black rounded-lg transition uppercase tracking-wider flex items-center gap-1.5 cursor-pointer"
        >
          <Camera className="w-4 h-4" />
          {starting
            ? "Starting camera…"
            : photos.length === 0
              ? "Open camera"
              : "Take another photo"}
        </button>
      )}

      {error && (
        <div
          role="alert"
          className="bg-rose-50 border border-rose-200 text-rose-800 rounded-lg px-3 py-2.5 text-xs font-medium flex items-start gap-2"
        >
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}

-- Migration: 049_required_parcel_photos.sql
-- Purpose: Unit Staff must attach camera-captured parcel photos when they
-- submit a GRN or raise a return request.
--
-- The API uploads the photos to the hgl-wms bucket first, then calls one of the
-- wrappers below with the photo metadata. Each wrapper validates the photos,
-- runs the existing atomic workflow, and records the photos as transaction
-- documents in the same transaction, so a GRN or return request can never be
-- created without them. The bodies of the existing *_atomic functions are
-- unchanged; only their EXECUTE grants are tightened (see the end of this file).

BEGIN;

-- Raises unless p_photos is an array of 1-2 JPEG entries with a path and name.
CREATE OR REPLACE FUNCTION public.assert_parcel_photos(p_photos jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_photo RECORD;
BEGIN
  IF p_photos IS NULL
     OR jsonb_typeof(p_photos) <> 'array'
     OR jsonb_array_length(p_photos) < 1
     OR jsonb_array_length(p_photos) > 2 THEN
    RAISE EXCEPTION 'parcel photos: between 1 and 2 parcel photos are required';
  END IF;

  FOR v_photo IN
    SELECT * FROM jsonb_to_recordset(p_photos)
      AS x(storage_path text, file_name text, file_size integer, mime_type text)
  LOOP
    IF COALESCE(btrim(v_photo.storage_path), '') = ''
       OR COALESCE(btrim(v_photo.file_name), '') = '' THEN
      RAISE EXCEPTION 'parcel photos: storage_path and file_name are required for each photo';
    END IF;

    IF v_photo.mime_type IS DISTINCT FROM 'image/jpeg' THEN
      RAISE EXCEPTION 'parcel photos: image/jpeg is required for each photo';
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_parcel_photos(
  p_actor_id          uuid,
  p_transaction_type  text,
  p_transaction_id    uuid,
  p_photos            jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.assert_parcel_photos(p_photos);

  IF p_transaction_id IS NULL THEN
    RAISE EXCEPTION 'parcel photos: transaction id is required';
  END IF;

  INSERT INTO public.transaction_documents (
    transaction_type,
    transaction_id,
    storage_path,
    file_name,
    file_size,
    mime_type,
    document_label,
    uploaded_by
  )
  SELECT
    p_transaction_type,
    p_transaction_id,
    btrim(x.storage_path),
    btrim(x.file_name),
    x.file_size,
    x.mime_type,
    'Parcel photo',
    p_actor_id
  FROM jsonb_to_recordset(p_photos)
    AS x(storage_path text, file_name text, file_size integer, mime_type text);
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- SBU GRN submit with mandatory parcel photos.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.submit_grn_with_photos_atomic(
  p_actor_id             uuid,
  p_transfer_request_id  uuid,
  p_date_received        date,
  p_condition_notes      text,
  p_items                jsonb,
  p_photos               jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM public.assert_parcel_photos(p_photos);

  v_result := public.submit_grn_atomic(
    p_actor_id,
    p_transfer_request_id,
    p_date_received,
    p_condition_notes,
    p_items
  );

  PERFORM public.record_parcel_photos(
    p_actor_id,
    'grn',
    (v_result->>'grn_id')::uuid,
    p_photos
  );

  RETURN v_result;
END;
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Return request create with mandatory parcel photos.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.create_return_request_with_photos_atomic(
  p_actor_id                      uuid,
  p_reference_number              text,
  p_original_transfer_request_id  uuid,
  p_reason                        text,
  p_notes                         text,
  p_items                         jsonb,
  p_photos                        jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM public.assert_parcel_photos(p_photos);

  v_result := public.create_return_request_atomic(
    p_actor_id,
    p_reference_number,
    p_original_transfer_request_id,
    p_reason,
    p_notes,
    p_items
  );

  PERFORM public.record_parcel_photos(
    p_actor_id,
    'return_request',
    (v_result->>'id')::uuid,
    p_photos
  );

  RETURN v_result;
END;
$$;

-- Server-only: these take the acting user as a parameter, so they must not be
-- callable with a browser session.
REVOKE ALL ON FUNCTION public.assert_parcel_photos(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_parcel_photos(uuid, text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_grn_with_photos_atomic(uuid, uuid, date, text, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_return_request_with_photos_atomic(uuid, text, uuid, text, text, jsonb, jsonb) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.assert_parcel_photos(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_parcel_photos(uuid, text, uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.submit_grn_with_photos_atomic(uuid, uuid, date, text, jsonb, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_return_request_with_photos_atomic(uuid, text, uuid, text, text, jsonb, jsonb) TO service_role;

-- The wrapped functions must not be callable with a browser session either, or
-- the photo requirement could be bypassed by calling them directly. Migration
-- 047 revoked browser roles as well; repeat the revocation here so the photo
-- requirement cannot be bypassed if privileges were changed.
REVOKE ALL ON FUNCTION public.submit_grn_atomic(uuid, uuid, date, text, jsonb) FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.create_return_request_atomic(uuid, text, uuid, text, text, jsonb) FROM anon, authenticated;

COMMIT;

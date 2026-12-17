-- Migration: 050_documents_storage_read_policy.sql
-- Purpose: Stop signed-in users reading every object in the hgl-wms bucket.
--
-- Migration 008 let any authenticated user read any object in the bucket with
-- their own session, regardless of SBU. Reads are now limited to objects whose
-- transaction_documents row the user is allowed to see: their own uploads, or
-- documents on a transaction they have access to (has_transaction_access).
--
-- The API reads and signs URLs with the service role, which is not affected.

BEGIN;

DROP POLICY IF EXISTS "Authenticated users can read hgl-wms" ON storage.objects;

CREATE POLICY "Authenticated users can read hgl-wms"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'hgl-wms'
    AND EXISTS (
      SELECT 1
        FROM public.transaction_documents d
       WHERE d.storage_path = storage.objects.name
         AND (
           d.uploaded_by = auth.uid()
           OR public.has_transaction_access(auth.uid(), d.transaction_type, d.transaction_id)
         )
    )
  );

COMMIT;
